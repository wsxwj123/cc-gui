import { Router } from 'express';
import { join, resolve as resolvePath, sep } from 'path';
import { stat, readFile, rm, readdir } from 'fs/promises';
import { homedir } from 'os';
import { CHECKPOINTS_ROOT, CHECKPOINT_SESSION_RE } from '../utils/checkpoint-paths.js';
import { findSessionFile, readSessionTitles, isSessionIdShape } from '../services/session-reader.js';
import { listOrphanNativeBackups, removeNativeBackupDir } from '../services/file-history-restore.js';
import { readJsonlEdges } from '../utils/jsonl-parser.js';

const router = Router();

// r228(方案 1.8、接口 3.2.6):影子快照已停用。它是 ~/.claude/gui/checkpoints/<会话编号>/ 下的影子 git 仓,发消息前拍整目录;
// 文件还原改用命令行自己的备份(routes/file-rewind.js)。这里只留清理旧数据所需:设置「回滚点占用」的占用统计与按会话删除
// (删会话连带清理在 sessions.js,经 utils/checkpoint-paths.js 的 dropSessionCheckpoints)。两项都不调用 git:没装 git 的电脑上
// 旧快照照样列得出、删得掉。不再拍快照,也不再启动清扫、按条数 / 天数 / 体积自动回收:旧快照只在用户点删除时删。

/** 会话的旧快照目录;会话编号走白名单正则 + 拼好后仍在 CHECKPOINTS_ROOT 之下,双重保险(rm 不许越界)。 */
function sessionDir(sessionId) {
  if (!CHECKPOINT_SESSION_RE.test(String(sessionId || ''))) throw new Error('invalid sessionId');
  const root = resolvePath(CHECKPOINTS_ROOT);
  const dir = resolvePath(root, String(sessionId));
  if (!dir.startsWith(root + sep)) throw new Error('checkpoint path escapes root');
  return dir;
}
async function pathExists(p) {
  try { await stat(p); return true; } catch { return false; }
}

function envNum(keys, dflt) {
  for (const k of keys) {
    const raw = process.env[k];
    if (raw == null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return dflt;
}

/** 目录实际占用:只 stat,不读内容,不跟随链接;条目数有上限(防呆本身不许变成卡顿)。 */
async function dirBytes(root) {
  let total = 0;
  let entries = 0;
  const maxEntries = envNum(['CGUI_CHECKPOINT_STATS_MAX_ENTRIES'], 200_000);
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = await readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (entries >= maxEntries) return total;
      entries += 1;
      const p = join(d, e.name);
      try {
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) total += (await stat(p)).size;
      } catch { /* 竞态忽略 */ }
    }
  }
  return total;
}

/** meta.json 的条目数;没有这个文件、读不出或不是 { entries:[…] } 形态时为 null(接口 3.2.6)。开头的 BOM 去掉再解析(Windows 记事本存过的)。 */
async function metaEntryCount(dir) {
  try {
    const raw = await readFile(join(dir, 'meta.json'), 'utf8');
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    return Array.isArray(parsed?.entries) ? parsed.entries.length : null;
  } catch {
    return null;
  }
}

// 会话标题:光给编号用户认不出是哪个会话。优先 custom / ai title(改名落盘),没有就取首条用户消息的前 80 字(大多数会话没改名);
// 找不到会话记录就只显示编号。
async function sessionTitle(sessionId) {
  let title = '';
  try {
    const f = await findSessionFile(sessionId);
    if (f) {
      const t = await readSessionTitles(f);
      title = (t.customTitle || t.aiTitle || '').trim();
      if (!title) {
        await readJsonlEdges(f, 0, (raw) => {
          if (title || !raw.includes('"user"')) return;
          try {
            const r = JSON.parse(raw);
            if (r?.type !== 'user' || r?.isSidechain) return;
            const c = r?.message?.content;
            const text = typeof c === 'string' ? c : (Array.isArray(c) ? c.find((b) => b?.type === 'text')?.text : '');
            if (!text || /^<(command-name|local-command)/.test(String(text).trim())) return;
            title = String(text).replace(/\s+/g, ' ').trim().slice(0, 80);
          } catch { /* 坏行跳过 */ }
        });
      }
    }
  } catch { /* 找不到就只显示编号 */ }
  return title;
}

/** GET /api/checkpoints-stats —— 旧快照的总占用 + 每会话明细(形态不变;只要目录有占用就列出,没有 meta.json 的也列,count 为 null) */
router.get('/checkpoints-stats', async (req, res) => {
  try {
    let dirs = [];
    try { dirs = await readdir(CHECKPOINTS_ROOT, { withFileTypes: true }); }
    catch { return res.json({ totalBytes: 0, sessions: [] }); }        // 目录还不存在 = 空
    const sessions = [];
    let totalBytes = 0;
    for (const ent of dirs) {
      if (!ent.isDirectory() || !CHECKPOINT_SESSION_RE.test(ent.name)) continue;   // 链接与白名单外的目录名不列
      const dir = join(CHECKPOINTS_ROOT, ent.name);
      const bytes = await dirBytes(dir);
      if (bytes === 0) continue;                   // 空目录不占空间,不列
      sessions.push({ sessionId: ent.name, count: await metaEntryCount(dir), bytes, title: await sessionTitle(ent.name) });
      totalBytes += bytes;
    }
    sessions.sort((a, b) => b.bytes - a.bytes);
    res.json({ totalBytes, sessions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** DELETE /api/checkpoints/:sessionId —— 删掉该会话的全部旧快照(形态不变) */
router.delete('/checkpoints/:sessionId', async (req, res) => {
  try {
    const dir = sessionDir(req.params.sessionId);
    if (!(await pathExists(dir))) {
      return res.status(404).json({ error: 'checkpoint session not found', code: 'CHECKPOINT_NOT_FOUND' });
    }
    await rm(dir, { recursive: true, force: true });
    res.json({ ok: true, deleted: true });
  } catch (err) {
    res.status(400).json({ error: err.message, code: 'CHECKPOINT_NOT_FOUND' });
  }
});

/** GET /api/native-file-backups/stats —— 已删会话遗留的命令行原生备份统计（r268 R228-5） */
router.get('/native-file-backups/stats', async (req, res) => {
  try {
    const out = await listOrphanNativeBackups({ configDir: join(homedir(), '.claude') });
    res.json(out);
  } catch {
    res.status(500).json({ error: '读取原生备份占用失败' });
  }
});

/** DELETE /api/native-file-backups/:sessionId —— 清理单条遗留原生备份目录，复用三条件校验（r268 R228-5） */
router.delete('/native-file-backups/:sessionId', async (req, res) => {
  try {
    const raw = req.params.sessionId;
    const sid = typeof raw === 'string' ? raw.toLowerCase() : '';
    if (!isSessionIdShape(sid)) {
      return res.status(400).json({ ok: false, code: 'INVALID_SESSION_ID', error: 'sessionId 必须是会话编号' });
    }
    const out = await removeNativeBackupDir(sid, { configDir: join(homedir(), '.claude') });
    if (out.reason === 'removed') return res.json({ ok: true, deleted: true });
    if (out.reason === 'absent') {
      return res.status(404).json({ ok: false, code: 'NATIVE_BACKUP_NOT_FOUND', error: '原生备份目录不存在' });
    }
    if (out.reason === 'transcript-elsewhere' || out.reason === 'in-use' || out.reason === 'not-a-directory') {
      return res.status(409).json({ ok: false, code: 'NATIVE_BACKUP_BUSY', reason: out.reason, error: '该原生备份目录当前不可清理' });
    }
    return res.status(500).json({ ok: false, code: 'NATIVE_BACKUP_DELETE_FAILED', reason: out.reason, error: '清理原生备份目录失败' });
  } catch {
    return res.status(500).json({ ok: false, code: 'NATIVE_BACKUP_DELETE_FAILED', error: '清理原生备份目录失败' });
  }
});

// 停用的旧接口(接口 3.2.6):/api/checkpoints 本身及其下除上面 DELETE 以外的任何路径与方法统一回 410,不读写旧快照目录。
// 必须注册在保留的 DELETE 之后;router.use 按路径段做前缀匹配,/checkpoints-stats 不归它管(Express 5 实测)。
const CHECKPOINT_RETIRED = Object.freeze({ ok: false, code: 'CHECKPOINT_RETIRED', error: '文件快照已改用命令行自己的备份，这个接口已停用' });
router.use('/checkpoints', (req, res) => {
  res.status(410).json(CHECKPOINT_RETIRED);
});

export default router;
