// r222:会话分叉改用开发包 forkSession(欠账 NAT-5)。
// 分工:CC-GUI 负责定位、读源文件、写新文件;开发包负责改写记录(换编号、截断、修剪压缩边界、写标题行)。
// 开发包只经试验接口 sessionStore 读写:load 只交出这一份源文件的记录,append 只收存,由这里写进源文件所在目录。
// 这样同一编号在别的项目目录 / 工作树另有一份时,开发包碰不到那一份(不传 sessionStore 时它会按 dir 自己找,
// 本目录那份为空或缺失就去分叉工作树里那份并写过去)。
// 分叉在子进程里跑(堆上限 4096MB、限时 120 秒、同一时间只跑一个):大会话分叉的内存峰值约为文件大小的 2.5 倍,
// 放在后端主进程里,内存不足会让后端整个退出、所有会话中断。
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as defaultSdk from '@anthropic-ai/claude-agent-sdk';
import { parseJsonl } from '../utils/jsonl-parser.js';
import { SESSION_UUID_RE } from '../utils/safe-path.js';

export const FORK_TIMEOUT_MS = 120_000;
export const FORK_MAX_OLD_SPACE_MB = 4096;
export const FORK_TMP_SUFFIX = '.jsonl.forking';
const STALE_TMP_MS = 10 * 60 * 1000;
const CHILD_ENTRY = fileURLToPath(new URL('./fork-child.js', import.meta.url));

// 是否"真·用户提问"(=回合边界)。tool_result 载体也是 type:'user',但内容是 tool_result
// 块;isMeta/isCompactSummary 是 CLI 记账。只有带文本、非纯 tool_result 的 user 记录才是
// 新提问 → 分叉截断点应停在【锚点之后的下一个真·提问】之前,以纳入锚点回合的全部
// tool_result + 末条 assistant,避免留悬空 tool_use 让 --resume 报错。
// (r222 自 routes/fork.js 原样移来,那里照旧导出给 sessions.js;放这里是为了子进程不必加载路由模块。)
export function isRealUserQuestion(obj) {
  if (!obj || obj.type !== 'user' || obj.isMeta || obj.isCompactSummary) return false;
  const content = obj.message?.content;
  if (typeof content === 'string') return content.trim().length > 0;
  if (Array.isArray(content)) {
    const hasToolResult = content.some((c) => c && c.type === 'tool_result');
    const hasText = content.some((c) => c && (c.type === 'text' || typeof c === 'string'));
    return hasText && !hasToolResult;
  }
  return false;
}

const FORKABLE_TYPES = new Set(['user', 'assistant', 'attachment', 'system', 'progress']);
const isForkable = (r) => !!r && FORKABLE_TYPES.has(r.type) && typeof r.uuid === 'string' && r.uuid && r.isSidechain !== true;
const isConv = (r) => !!r && (r.type === 'user' || r.type === 'assistant') && r.isMeta !== true && r.isSidechain !== true && !r.teamName;

/**
 * 锚点 → 交给开发包 forkSession 的 upToMessageId(开发包按截断点在文件里第一次出现的位置截断,保留它及排在它前面的全部记录)。
 * records:源会话记录逐行解析;branch:开发包 getSessionMessages(includeSystemMessages)从同一份 records 读出的当前分支。
 * 返回 { cutoff }(undefined = 不传 upToMessageId,整份)或 { notFound: true };via 说明走了哪条路('absent' = 文件里没有)。
 * - 锚点在最后一次压缩边界之后:在当前分支上定位(附件、progress 等不在分支上的记录沿 parentUuid 找分支上的祖先),
 *   截断点取其后下一条真提问的父记录(即锚点那一轮的最后一条);锚点在最后一轮 = 整份。
 * - 锚点在最后一次压缩边界之前:开发包只给最后一段的当前分支,按文件顺序取到下一条真提问之前(与改动前相同)。
 * - 锚点在文件里、不在当前分支上 → notFound(旧分支)。
 */
export function forkCutoff(records, branch, anchor) {
  if (!anchor) return { cutoff: undefined, via: 'whole' };
  const firstPos = new Map();
  let segStart = 0;
  records.forEach((r, i) => {
    if (r && r.type === 'system' && r.subtype === 'compact_boundary') segStart = i;
    if (r && typeof r.uuid === 'string' && r.uuid && !firstPos.has(r.uuid)) firstPos.set(r.uuid, i);
  });
  const recOf = (u) => (firstPos.has(u) ? records[firstPos.get(u)] : undefined);
  const onBranch = new Map();
  branch.forEach((m, i) => { if (m && typeof m.uuid === 'string' && !onBranch.has(m.uuid)) onBranch.set(m.uuid, i); });
  const anchorRec = recOf(anchor);
  if (!anchorRec) return { notFound: true, via: 'absent' };
  let k = onBranch.get(anchor);
  let via = 'branch';
  if (k === undefined && !isConv(anchorRec) && firstPos.get(anchor) >= segStart) {
    // 附件、progress、isMeta 等页面可能带上来、开发包分支里没有的记录:沿 parentUuid 往上找分支上的祖先
    const seen = new Set();
    for (let u = anchorRec.parentUuid; k === undefined && typeof u === 'string' && u && !seen.has(u); u = recOf(u)?.parentUuid) {
      seen.add(u);
      k = onBranch.get(u);
    }
    via = 'branch-ancestor';
  }
  if (k !== undefined) {
    for (let j = k + 1; j < branch.length; j++) {
      const q = recOf(branch[j]?.uuid);
      if (!isRealUserQuestion(q)) continue;
      const parent = recOf(q.parentUuid);
      if (isForkable(parent)) return { cutoff: parent.uuid, via };
      return { cutoff: branch[j - 1].uuid, via: via + '-prev' };
    }
    return { cutoff: undefined, via: via + '-last-turn' };
  }
  const pos = firstPos.get(anchor);
  if (pos >= segStart) return { notFound: true, via: isConv(anchorRec) ? 'off-branch' : 'off-branch-nonconv' };
  let last = isForkable(anchorRec) ? anchorRec.uuid : undefined;
  for (let i = pos + 1; i < records.length; i++) {
    if (isRealUserQuestion(records[i])) return last ? { cutoff: last, via: 'pre-compact-file-order' } : { notFound: true, via: 'pre-compact-nonforkable' };
    if (isForkable(records[i])) last = records[i].uuid;
  }
  return { cutoff: undefined, via: 'pre-compact-last-turn' };
}

function forkError(code, cause) {
  const detail = cause instanceof Error ? cause.message : String(cause ?? '');
  return Object.assign(new Error(code), { forkCode: code, detail });
}

function* jsonlLines(entries) {
  for (const entry of entries) yield JSON.stringify(entry) + '\n';
}

const CONVERSATION_ENTRY_TYPES = new Set(['user', 'assistant', 'attachment', 'system']);

/**
 * r373: 跨 Worktree 分叉时改写 SDK 生成的会话记录：
 * 1. 移除全部 `type === 'relocated'` 记录（已实证无 UUID 链引用）；
 * 2. 剩余记录凡含 `typeof entry.cwd === 'string'` 覆写为 `targetCwd`，凡含 `typeof entry.gitBranch === 'string'` 且 `targetGitBranch` 非空覆写为 `targetGitBranch`；
 * 3. 若移除 `relocated` 后剩余记录全部缺失有效 `cwd`（历史纯 `relocated` 迁徙会话），为首条会话记录补写 `cwd`（及可选 `gitBranch`）。
 */
export function rewriteForkEntriesForWorktree(entries, { targetCwd, targetGitBranch = null } = {}) {
  if (!Array.isArray(entries)) return [];
  const hasCwdTarget = typeof targetCwd === 'string' && targetCwd.length > 0;
  const hasBranchTarget = typeof targetGitBranch === 'string' && targetGitBranch.length > 0;
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.type === 'relocated') continue;
    let next = entry;
    const needCwd = hasCwdTarget && typeof entry.cwd === 'string';
    const needBranch = hasBranchTarget && typeof entry.gitBranch === 'string';
    if (needCwd || needBranch) {
      next = { ...entry };
      if (needCwd) next.cwd = targetCwd;
      if (needBranch) next.gitBranch = targetGitBranch;
    }
    out.push(next);
  }
  if (hasCwdTarget && out.length > 0) {
    const hasAnyCwd = out.some((r) => typeof r?.cwd === 'string' && r.cwd.length > 0);
    if (!hasAnyCwd) {
      let idx = out.findIndex((r) => r && CONVERSATION_ENTRY_TYPES.has(r.type));
      if (idx < 0) idx = 0;
      const base = out[idx];
      const patched = { ...base, cwd: targetCwd };
      if (hasBranchTarget && (typeof patched.gitBranch !== 'string' || !patched.gitBranch)) {
        patched.gitBranch = targetGitBranch;
      }
      out[idx] = patched;
    }
  }
  return out;
}

/**
 * 子进程内的分叉:读源文件一次 → 经 sessionStore 交给开发包(有锚点时先用同一份记录求当前分支、换算截断点)
 * → 契约断言 → 把开发包 append 的记录写进 tmpPath(wx、0600)。失败抛带 forkCode 的错误,不留 tmpPath。
 * sdk 参数只为让单测模拟「开发包忽略 sessionStore」,产品调用不传。
 */
export async function forkCore(
  { srcFile, sessionId, upToUuid = null, exactCutoff = false, title, sentinelDir, tmpPath, rewriteCwd = null, rewriteGitBranch = null },
  { sdk = defaultSdk } = {},
) {
  let records;
  try {
    records = (await parseJsonl(srcFile, { regularOnly: true })).filter((r) => r && typeof r === 'object' && !Array.isArray(r));
  } catch (e) {
    throw forkError('FORK_READ_FAILED', e);
  }
  if (!records.length) throw forkError('SESSION_EMPTY', 'no parsable records');
  const loads = [];
  const appends = [];
  const sessionStore = {
    async load(key) { loads.push(key); return key && key.sessionId === sessionId && !key.subpath ? records : null; },
    async append(key, entries) { appends.push({ key, entries }); },
  };
  // 每次开发包调用都必须经 load 读、且只问这一份源记录。没调 load = 接口被忽略(它改按 dir 自己找文件),
  // 这时它的报错与结果都不可信:一律按契约不符处理,不误报成旧分支或空会话。
  const assertLoadedFromStore = (from, call) => {
    const keys = loads.slice(from);
    if (!keys.length) throw forkError('FORK_SDK_CONTRACT', `${call} did not call sessionStore.load`);
    if (keys.some((k) => !k || k.sessionId !== sessionId || k.subpath)) throw forkError('FORK_SDK_CONTRACT', `${call} loaded an unexpected key`);
  };

  let cutoff;
  if (upToUuid) {
    if (exactCutoff === true) {
      // r345: 精确截断模式（调用方已通过前缀平衡扫描确定合法平衡节点），直接透传 upToMessageId，不向轮末延伸。
      const exists = records.some((r) => r && typeof r.uuid === 'string' && r.uuid === upToUuid);
      if (!exists) throw forkError('ANCHOR_NOT_FOUND', 'exact cutoff anchor absent');
      cutoff = upToUuid;
    } else {
      const from = loads.length;
      let branch;
      try {
        branch = await sdk.getSessionMessages(sessionId, { sessionStore, dir: sentinelDir, includeSystemMessages: true });
      } catch (e) {
        assertLoadedFromStore(from, 'getSessionMessages');
        throw forkError('FORK_SDK_ERROR', e);
      }
      assertLoadedFromStore(from, 'getSessionMessages');
      if (!Array.isArray(branch)) throw forkError('FORK_SDK_CONTRACT', 'getSessionMessages returned a non-array');
      const cut = forkCutoff(records, branch, upToUuid);
      if (cut.notFound) throw forkError(cut.via === 'absent' ? 'ANCHOR_NOT_FOUND' : 'FORK_ANCHOR_OFF_BRANCH', `anchor ${cut.via}`);
      cutoff = cut.cutoff;
    }
  }

  const from = loads.length;
  let result;
  try {
    result = await sdk.forkSession(sessionId, {
      sessionStore, dir: sentinelDir, ...(title ? { title } : {}), ...(cutoff ? { upToMessageId: cutoff } : {}),
    });
  } catch (e) {
    assertLoadedFromStore(from, 'forkSession');
    const msg = String(e?.message || e);
    if (/has no messages to fork/.test(msg)) throw forkError('SESSION_EMPTY', e);
    if (/^Message \S+ not found in session /.test(msg)) throw forkError('FORK_ANCHOR_OFF_BRANCH', e);
    throw forkError('FORK_SDK_ERROR', e);
  }
  assertLoadedFromStore(from, 'forkSession');
  const newId = result?.sessionId;
  const written = appends[0];
  // 新编号先过会话编号格式校验,才能拼进文件名。
  if (typeof newId !== 'string' || !SESSION_UUID_RE.test(newId) || newId.toLowerCase() === String(sessionId).toLowerCase()
    || appends.length !== 1 || written.key?.sessionId !== newId || written.key?.subpath
    || !Array.isArray(written.entries) || !written.entries.length) {
    throw forkError('FORK_SDK_CONTRACT', `unexpected fork result (appends=${appends.length})`);
  }

  const finalEntries = (typeof rewriteCwd === 'string' && rewriteCwd)
    ? rewriteForkEntriesForWorktree(written.entries, {
      targetCwd: rewriteCwd,
      targetGitBranch: typeof rewriteGitBranch === 'string' && rewriteGitBranch ? rewriteGitBranch : null,
    })
    : written.entries;
  if (!finalEntries.length) {
    throw forkError('FORK_SDK_CONTRACT', 'rewritten fork entries became empty');
  }

  let fh;
  try {
    fh = await open(tmpPath, 'wx', 0o600);
  } catch (e) {
    throw forkError('FORK_WRITE_FAILED', e);
  }
  try {
    await fh.chmod(0o600).catch(() => {}); // 不受 umask 影响(Windows 上无效果)
    await pipeline(Readable.from(jsonlLines(finalEntries)), fh.createWriteStream({ encoding: 'utf8' }));
  } catch (e) {
    await fh.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw forkError('FORK_WRITE_FAILED', e);
  }
  return { newId, rows: finalEntries.length, cutoff: cutoff ?? null, loads: loads.length };
}

/**
 * 主进程侧:起子进程跑 forkCore。子进程无论怎么结束,这里只回一个结果:
 * 子进程的回复;没回复时 FORK_TIMEOUT(超时被 SIGKILL)或 FORK_CHILD_EXIT(堆溢出时 oom:true)。
 * 等 close(stderr 读完)且 IPC 断开(回复已派发)后才结算。临时文件由调用方删。
 */
export function forkInChild(params, { maxOldSpaceMb = FORK_MAX_OLD_SPACE_MB, timeoutMs = FORK_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = fork(CHILD_ENTRY, [], {
        // 沿用父进程的 execArgv(预加载等随之生效),只换堆上限。
        execArgv: [...process.execArgv.filter((a) => !/^--max[-_]old[-_]space[-_]size\b/.test(a)), `--max-old-space-size=${maxOldSpaceMb}`],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
      });
    } catch (e) {
      settle({ ok: false, code: 'FORK_CHILD_EXIT', detail: 'spawn: ' + e.message });
      return;
    }
    let reply = null;
    let stderr = '';
    let timedOut = false;
    let closed = null;
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { if (stderr.length < 16000) stderr += d; });
    child.on('message', (m) => { if (!reply && m && typeof m === 'object') reply = m; });
    const finish = () => {
      if (!closed || child.connected) return;
      if (reply) settle(reply);
      else if (timedOut) settle({ ok: false, code: 'FORK_TIMEOUT', detail: `killed after ${timeoutMs}ms` });
      else {
        settle({
          ok: false, code: 'FORK_CHILD_EXIT', oom: /heap out of memory|Reached heap limit/i.test(stderr),
          detail: `exit code=${closed.code} signal=${closed.signal} stderr=${stderr.slice(-400)}`,
        });
      }
    };
    child.on('close', (code, signal) => { closed = { code, signal }; finish(); });
    child.on('disconnect', finish);
    child.on('error', (e) => {
      if (child.pid === undefined) settle({ ok: false, code: 'FORK_CHILD_EXIT', detail: 'spawn: ' + e.message });
    });
    child.send(params, (err) => { if (err) child.kill('SIGKILL'); });
  });
}

// 同一时间只跑一个分叉:后到的排队(一条 Promise 链)。
let queueTail = Promise.resolve();
let forkQueueDepth = 0;
export function getForkQueueDepth() {
  return forkQueueDepth;
}
export function serial(job) {
  const run = queueTail.then(job, job);
  queueTail = run.catch(() => {});
  return run;
}

/**
 * 交给开发包的 dir:CC-GUI 数据目录下的专用空目录,内放一个指向不存在路径的 .git 文件,
 * 挡住开发包向上查找 git 仓库与其他工作树。开发包若忽略 sessionStore,只会在这个目录换算出的项目目录里找源文件,找不到即抛错。
 */
export async function forkSentinelDir() {
  const dir = join(homedir(), '.claude-gui', 'fork-sentinel');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const gitFile = join(dir, '.git');
  const content = `gitdir: ${join(dir, 'no-such-gitdir')}\n`;
  if ((await readFile(gitFile, 'utf8').catch(() => null)) !== content) {
    // 写临时文件再改名(项目落盘约定,见 check-q8-atomic-write):中途崩溃不留半截 .git
    const tmp = join(dir, `.git.${randomUUID()}.tmp`);
    await writeFile(tmp, content, { mode: 0o600 });
    try {
      await rename(tmp, gitFile);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }
  return dir;
}

// 名字形如 .<会话编号格式>.jsonl.forking 才算分叉临时文件。
export function isForkTmpName(name) {
  return typeof name === 'string' && name.startsWith('.') && name.endsWith(FORK_TMP_SUFFIX)
    && SESSION_UUID_RE.test(name.slice(1, -FORK_TMP_SUFFIX.length));
}

// 删上一次分叉中途崩溃留下的临时文件:只删名字合格、是普通文件、修改时间早于 10 分钟前的;其余一律不动。尽力而为,失败只记日志。
export async function removeStaleForkTmpFiles(dir, now = Date.now()) {
  let names;
  try { names = await readdir(dir); } catch { return; }
  for (const name of names) {
    if (!isForkTmpName(name)) continue;
    const file = join(dir, name);
    try {
      const st = await lstat(file);
      if (st.isFile() && now - st.mtimeMs > STALE_TMP_MS) await unlink(file);
    } catch (e) {
      console.warn(`[fork] stale tmp cleanup failed file=${file} err=${e?.code || e?.message}`);
    }
  }
}

// 确认目标不存在后改名(POSIX 的 rename 会静默覆盖);win32 上杀毒 / 索引占用时 EPERM、EBUSY 每 100 毫秒重试,至多 5 次。
async function moveIntoPlace(tmpPath, finalPath) {
  try {
    await lstat(finalPath);
    throw new Error('target session file already exists');
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmpPath, finalPath);
      return;
    } catch (e) {
      if (process.platform !== 'win32' || !(e?.code === 'EPERM' || e?.code === 'EBUSY') || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/**
 * 路由调用的完整分叉:排队 → 清过期临时文件 → 子进程生成临时文件 → 校验新编号 → 改名为 <新编号>.jsonl。
 * 返回 { ok: true, newSessionId, rows, forkTmpPath, createdJsonlPath } 或 { ok: false, code, detail, forkTmpPath, oom? };
 * 任何失败都不留新文件与临时文件。
 * opts({ maxOldSpaceMb, timeoutMs })只供单测压低堆上限,路由不传。
 */
export function runFork(
  { projectDir, targetProjectDir = null, srcFile, sessionId, upToUuid = null, exactCutoff = false, title, rewriteCwd = null, rewriteGitBranch = null },
  opts = {},
) {
  forkQueueDepth += 1;
  return serial(async () => {
    try {
      const destDir = targetProjectDir || projectDir;
      await removeStaleForkTmpFiles(destDir);
      let sentinelDir;
      try {
        sentinelDir = await forkSentinelDir();
      } catch (e) {
        return { ok: false, code: 'FORK_WRITE_FAILED', detail: 'sentinel: ' + e.message, forkTmpPath: null };
      }
      const tmpPath = join(destDir, `.${randomUUID()}${FORK_TMP_SUFFIX}`);
      const childParams = {
        srcFile,
        sessionId,
        upToUuid,
        exactCutoff: Boolean(exactCutoff),
        title,
        sentinelDir,
        tmpPath,
        ...(typeof rewriteCwd === 'string' && rewriteCwd ? { rewriteCwd } : {}),
        ...(typeof rewriteGitBranch === 'string' && rewriteGitBranch ? { rewriteGitBranch } : {}),
      };
      const reply = await forkInChild(childParams, opts);
      if (!reply?.ok) {
        await unlink(tmpPath).catch(() => {});
        const baseErr = reply?.code ? reply : { ok: false, code: 'FORK_CHILD_EXIT', detail: 'malformed child reply' };
        return { ...baseErr, forkTmpPath: tmpPath };
      }
      const newId = String(reply.newId || '');
      if (!SESSION_UUID_RE.test(newId) || newId.toLowerCase() === String(sessionId).toLowerCase()) {
        await unlink(tmpPath).catch(() => {});
        return { ok: false, code: 'FORK_SDK_CONTRACT', detail: 'child returned a malformed session id', forkTmpPath: tmpPath };
      }
      const finalPath = join(destDir, `${newId}.jsonl`);
      try {
        await moveIntoPlace(tmpPath, finalPath);
      } catch (e) {
        await unlink(tmpPath).catch(() => {});
        return { ok: false, code: 'FORK_WRITE_FAILED', detail: e?.message || String(e), forkTmpPath: tmpPath };
      }
      return { ok: true, newSessionId: newId, rows: reply.rows, forkTmpPath: tmpPath, createdJsonlPath: finalPath };
    } finally {
      forkQueueDepth = Math.max(0, forkQueueDepth - 1);
    }
  });
}
