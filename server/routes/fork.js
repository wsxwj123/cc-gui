import { Router } from 'express';
import { homedir } from 'os';
import { join, sep } from 'path';
import { realpathSync } from 'fs';
import { realpath, stat } from 'fs/promises';
import { liveRewindPointOf } from '../services/session-reader.js';
import { REWIND_PENDING_CODE, REWIND_PENDING_ERROR } from '../services/rewind-points.js';
import { SESSION_UUID_RE } from '../utils/safe-path.js';
import { isRealUserQuestion, runFork } from '../services/fork-native.js';
import { copyTurnMetrics } from '../services/turn-metrics-store.js';

const router = Router();

// 与下方包含校验的 realpath(dir) 同基准:HOME 在软链路径(macOS /var→/private/var)时,
// 不归一会让 startsWith 恒假 → fork 恒 400。目录不存在则保持原值(后续 realpath(dir) 同样失败,行为不变)。
let PROJECTS_DIR = join(homedir(), '.claude', 'projects');
try { PROJECTS_DIR = realpathSync(PROJECTS_DIR); } catch {}
// projectHash 是 Claude Code 把路径里的 '/' 换成 '-' 形成的目录名，只允许这些字符。
const PROJECT_HASH_RE = /^-?[A-Za-z0-9._-]{1,300}$/;

// r222:分叉失败的回复形状 { ok:false, code, error },error 按 code 固定;开发包原文与路径只写 server.log。
const FORK_FAILURES = {
  SESSION_EMPTY: [409, '会话里还没有可分叉的消息'],
  FORK_ANCHOR_OFF_BRANCH: [409, '这条消息已被回退或改写，请刷新会话后重试'],
  FORK_READ_FAILED: [500, '读取会话记录时出错'],
  FORK_SDK_ERROR: [500, '生成分叉记录时出错，详情见服务端日志'],
  FORK_SDK_CONTRACT: [500, '分叉接口与预期不符，未写入任何文件'],
  FORK_WRITE_FAILED: [500, '写入分叉记录时出错'],
  FORK_CHILD_EXIT: [500, '分叉进程意外退出，会话过大时可能是内存不足'],
  FORK_TIMEOUT: [500, '分叉超过 120 秒未完成，已中止'],
};

function sendForkFailure(res, sessionId, failure) {
  const code = Object.hasOwn(FORK_FAILURES, failure?.code) ? failure.code : 'FORK_SDK_ERROR';
  const [status, error] = FORK_FAILURES[code];
  const detail = String(failure?.detail || '').replace(/\s+/g, ' ').slice(0, 800);
  console.warn(`[fork] failed sid=${sessionId} code=${failure?.code}${failure?.oom ? ' oom' : ''} detail=${detail}`);
  const body = { ok: false, code, error };
  if (code === 'FORK_CHILD_EXIT' && failure?.oom) body.oom = true;
  return res.status(status).json(body);
}

/**
 * Fork a session(r222 起由开发包 forkSession 完成):新会话每条记录换新编号、按原链路重连 parentUuid、
 * 带 forkedFrom,末尾一行 custom-title(请求里的 title;没给时开发包写「<源标题> (fork)」)。
 * 有 upToUuid 时只保留到锚点所在那一轮结束。新文件写在源会话所在的同一个项目目录。
 * 读源文件、调开发包、写临时文件都在子进程里做(见 services/fork-native.js);这里只做校验、定位与状态码映射。
 */
router.post('/fork', async (req, res) => {
  const { sessionId, projectHash, upToUuid, title } = req.body || {};
  if (!sessionId || !projectHash) {
    return res.status(400).json({ error: 'sessionId and projectHash required' });
  }
  if (!SESSION_UUID_RE.test(String(sessionId))) {
    return res.status(400).json({ error: 'invalid sessionId' });
  }
  if (upToUuid != null && !SESSION_UUID_RE.test(String(upToUuid))) {
    return res.status(400).json({ error: 'invalid upToUuid' });
  }
  if (!PROJECT_HASH_RE.test(String(projectHash))) {
    return res.status(400).json({ error: 'invalid projectHash' });
  }

  const dir = join(PROJECTS_DIR, String(projectHash));
  // Containment check — block '..' traversal escaping the projects dir.
  const realDir = await realpath(dir).catch(() => null);
  if (!realDir || !(realDir === PROJECTS_DIR || realDir.startsWith(PROJECTS_DIR + sep))) {
    return res.status(400).json({ error: 'invalid projectHash' });
  }
  // 标题同改名接口:字符串或 null;只去首尾空白,不设长度上限,中间换行原样。
  if (title != null && typeof title !== 'string') {
    return res.status(400).json({ error: 'invalid title' });
  }

  const sid = String(sessionId);
  const src = join(realDir, `${sid}.jsonl`);
  let srcStat;
  try {
    srcStat = await stat(src);
  } catch (e) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return res.status(404).json({ error: 'session file not found' });
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: e?.message });
  }
  if (!srcStat.isFile()) return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: 'source is not a regular file' });
  // 0 字节不起子进程:没有可分叉的消息(同一编号在别处另有一份时也绝不去分叉那一份)。
  if (srcStat.size === 0) return sendForkFailure(res, sid, { code: 'SESSION_EMPTY', detail: 'source file is empty' });

  // r217(接口 3.6):会话有有效的待生效回退点时不分叉 —— 分叉出的会话不带回退点,会把已回退的内容带过去。
  // 在参数校验之后、写文件之前查;没有回退点文件时不读记录、不调开发包。
  let rewindPending;
  try {
    rewindPending = await liveRewindPointOf(sid, src);
  } catch (e) {
    return sendForkFailure(res, sid, { code: 'FORK_READ_FAILED', detail: e?.message });
  }
  if (rewindPending) {
    return res.status(409).json({ ok: false, code: REWIND_PENDING_CODE, error: REWIND_PENDING_ERROR });
  }

  const forkTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined;
  let result;
  try {
    result = await runFork({ projectDir: realDir, srcFile: src, sessionId: sid, upToUuid: upToUuid ? String(upToUuid) : null, title: forkTitle });
  } catch (e) {
    result = { ok: false, code: 'FORK_SDK_ERROR', detail: e?.stack || e?.message || String(e) };
  }
  if (result?.ok) {
    try { await copyTurnMetrics(sid, result.newSessionId); } catch (e) {
      console.warn(`[turn-metrics] 分叉拷贝测速旁路失败 code=${String(e?.code || e?.name || 'Error').replace(/[^A-Za-z0-9_-]/g, '?')}`);
    }
    return res.json({ newSessionId: result.newSessionId });
  }
  if (result?.code === 'ANCHOR_NOT_FOUND') return res.status(404).json({ error: 'upToUuid not found in session' });
  return sendForkFailure(res, sid, result);
});

export default router;
export { isRealUserQuestion }; // sessions.js 的回滚锚点校验在用
