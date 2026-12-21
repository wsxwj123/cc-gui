// r249b 工作区 .mcp.json 服务器逐个批准(接口 .devflow/r249b-mcpjson-approval-接口.md 第 1–3 节,规则与命令行 2.1.341 一致)。
// · 名单(readMcpjsonList):从工作区起逐级向上到文件系统根,每级 .mcp.json 的 mcpServers 的键;去 BOM 后严格按 JSON 解析,
//   解析不了的文件不贡献名字,记进 unparsable;读不全的(命名管道等类型、超过上限、不是有效 UTF-8、读取出错)记进 unreadable。
//   判定、提示行、未信任时的面板名单共用这一份。已信任状态的命令信息另放 commands(键为名字,值为就近定义里的 command 与 args)。
// · 判定(mcpjsonStatus):五处设置 user、project、local、root-local(根不是工作区时)、legacy(~/.claude.json 里按工作区与按根的两个条目),
//   任一处拒绝 → rejected;否则任一处批准或 enableAllProjectMcpServers:true → approved;否则 pending。via 按这个顺序取第一处。
//   读不出的设置文件(不是 JSON 对象、列表键不是数组、读不了)按没有记录处理;管理员设置不读。只有已信任的工作区才判定。
// · 写入(decideMcpjson):根的 .claude/settings.local.json(根就是工作区时即 local),只改两个列表键;命令行写它不取锁,这里按文件串行,
//   只用「临时文件 + rename」写(硬链接的原文件不受影响),rename 前比对 inode、大小与修改时间,变了就整轮重做,重做 3 次仍冲突回
//   SETTINGS_BUSY;rename 后回读核对。根是 git 仓库时,批准或拒绝成功后照命令行往全局 git 忽略文件追加 **/.claude/settings.local.json。
// · 起命令行(mcpjsonLaunch):pending、rejected 的名字(排序)由调用方放进命令行层 --settings 的 disabledMcpjsonServers;
//   名单读不全(某份 .mcp.json 超过上限或读取出错)时,整个工作区不起任何 MCP 服务器。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { trustOf, trustKey, claudeConfigPath, notTrustedBody } from './workspace-trust.js';
import { gitGlobalConfigGet } from './launch-gate.js';
import { readRegularFileCapped, readRegularFileCappedBuffer } from '../utils/read-capped.js';
import { checkWorkspacePath } from '../utils/safe-path.js';

// .mcp.json 的读取上限:比面板展示用的 1 MiB 宽 —— 读不出的文件不贡献名字,而命令行照样会读它、起其中的服务器,上限只防内存耗尽
export const MCPJSON_LIST_MAX_BYTES = 16 * 1024 * 1024;
const SETTINGS_MAX_BYTES = 8 * 1024 * 1024; // 个人、工作区设置文件
const CLI_CONFIG_MAX_BYTES = 64 * 1024 * 1024; // ~/.claude.json(会话历史多时较大)
const MAX_WALK_LEVELS = 512;
export const MAX_REDO = 3; // rename 前发现文件被改:重做 3 次仍冲突回 SETTINGS_BUSY
export const IGNORE_LINE = '**/.claude/settings.local.json';
export const LOCATIONS = ['user', 'project', 'local', 'root-local', 'legacy'];
const DECISIONS = new Set(['approve', 'reject', 'revoke']);

const MESSAGES = {
  INVALID_INPUT: '缺少 cwd 或 name,或 decision 不是 approve、reject、revoke 之一',
  MCP_NOT_IN_MCPJSON: '这个名字不在工作区及其上级目录的 .mcp.json 里',
  DECIDED_ELSEWHERE: '这台服务器在别处已有相反的记录,需先在那里改',
  SETTINGS_PATH_UNSAFE: '工作区本地设置的路径是符号链接或不在仓库根之内,未写入',
  SETTINGS_UNREADABLE: '工作区本地设置不是可读的 JSON 对象(或列表不是数组),未写入',
  SETTINGS_BUSY: '工作区本地设置正被其他程序反复改写,请稍后重试',
  WRITE_FAILED: '写入工作区本地设置失败,原文件未改动',
  MCP_NOT_APPROVED: '这台 .mcp.json 服务器在此工作区未批准或已拒绝,未启动;在 MCP 面板中批准后再试',
  MCPJSON_UNREADABLE: '工作区 .mcp.json 无法完整读取,这个工作区不启动任何 MCP 服务器',
};
const LOCATION_LABELS = { user: '个人设置', project: '工作区共享设置', local: '工作区本地设置', 'root-local': '仓库根本地设置', legacy: '命令行配置' };

export class ApprovalError extends Error {
  constructor(code, status, message = MESSAGES[code], extra = {}) {
    super(message);
    this.code = code; this.status = status; this.extra = extra;
  }
  get body() { return { code: this.code, error: this.message, ...this.extra }; }
}
const fail = (code, status, extra) => new ApprovalError(code, status, MESSAGES[code], extra);

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => (isPlainObject(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const realpathNative = (p) => fsp.realpath(p).catch(() => null);
const realOr = async (p) => (await realpathNative(p)) || p;
const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
};
const lstatOrNull = (p) => fsp.lstat(p).catch((e) => {
  if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null;
  throw e;
});

/** 读一个 JSON 文件:{ kind:'missing' } | { kind:'bad' } | { kind:'ok', value }。去 BOM;只读普通文件(非阻塞打开),超上限按 bad。 */
async function readJsonFile(file, maxBytes) {
  let text;
  try { text = await readRegularFileCapped(file, maxBytes); } catch (e) {
    return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'bad' };
  }
  try { return { kind: 'ok', value: JSON.parse(String(text).replace(/^\uFEFF/, '')) }; } catch { return { kind: 'bad' }; }
}

/** .mcp.json 正文 → mcpServers 对象;没有 mcpServers 键 → {};不是合法 JSON、顶层或 mcpServers 不是对象 → null(解析不了)。 */
export function parseMcpjson(text) {
  let j;
  try { j = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return null; }
  if (!isPlainObject(j)) return null;
  const servers = own(j, 'mcpServers');
  if (servers === undefined) return {};
  return isPlainObject(servers) ? servers : null;
}

// 没有这份文件:不存在、路径中途不是目录、是目录(Windows 打开目录报 EISDIR;其他平台由 fstat 认出,见 readMcpjsonText)
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // ignoreBOM:UTF-8 BOM 留给 parseMcpjson 去掉

/**
 * 读一份 .mcp.json 的正文(非阻塞打开,在同一个句柄上 fstat 判类型,符号链接跟随到目标)。没有这份文件 → null;其余读不全的抛错:
 * 命名管道、字符设备、套接字等既非目录也非普通文件(ENOTREG)、超过上限(EFBIG)、读取出错、内容不是有效的 UTF-8(EILSEQ;
 * 以 UTF-16 的 BOM FF FE 或 FE FF 开头的也在内,这两个字节不会出现在 UTF-8 里)。
 */
async function readMcpjsonText(file) {
  let buf;
  try { buf = await readRegularFileCappedBuffer(file, MCPJSON_LIST_MAX_BYTES); } catch (e) {
    if (ABSENT_CODES.has(e?.code) || (e?.code === 'ENOTREG' && e.isDirectory === true)) return null;
    throw e;
  }
  try { return STRICT_UTF8.decode(buf); } catch { throw Object.assign(new Error('不是有效的 UTF-8'), { code: 'EILSEQ' }); }
}

/**
 * 名单:从 dir 起逐级向上到文件系统根读 .mcp.json → { names, unparsable, unreadable, defs }。names 按就近优先、同名只算一台;
 * unparsable 为有效 UTF-8 而解析不了的文件的真实路径;unreadable 为读不全的文件的真实路径(见 readMcpjsonText;名字列不全,
 * 起命令行时整个工作区不起任何 MCP 服务器)。defs 为名字 → 就近那份 .mcp.json 里的服务定义(内部用)。与命令行的读法一致:
 * 符号链接跟随到目标;不存在、是目录的按没有这份文件处理。
 */
export async function readMcpjsonList(dir) {
  const names = [];
  const seen = new Set();
  const defs = new Map();
  const unparsable = [];
  const unreadable = [];
  let d = path.resolve(String(dir));
  for (let i = 0; i < MAX_WALK_LEVELS; i += 1) {
    const file = path.join(d, '.mcp.json');
    let text = null;
    try { text = await readMcpjsonText(file); } catch { unreadable.push(await realOr(file)); }
    const servers = text === null ? null : parseMcpjson(text);
    if (servers) {
      for (const n of Object.keys(servers)) if (!seen.has(n)) { seen.add(n); names.push(n); defs.set(n, own(servers, n)); }
    } else if (text !== null) unparsable.push(await realOr(file));
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return { names, unparsable, unreadable, defs };
}

/** 一处设置里的记录:{ enabled:Set, disabled:Set, all } ;不是对象、列表键存在却不是数组 → null(按没有记录处理)。 */
export function recordsOf(obj) {
  if (!isPlainObject(obj)) return null;
  const en = own(obj, 'enabledMcpjsonServers');
  const dis = own(obj, 'disabledMcpjsonServers');
  if ((en !== undefined && !Array.isArray(en)) || (dis !== undefined && !Array.isArray(dis))) return null;
  const strs = (a) => new Set((a || []).filter((x) => typeof x === 'string'));
  return { enabled: strs(en), disabled: strs(dis), all: own(obj, 'enableAllProjectMcpServers') === true };
}

/** ~/.claude.json 的 projects 里按路径取条目:先精确键(含 NFC 写法);Windows 再按不分大小写、分隔符统一比较。 */
export function projectEntry(projects, key, platform = process.platform) {
  if (!isPlainObject(projects) || typeof key !== 'string') return undefined;
  for (const k of [key, key.normalize('NFC')]) if (Object.hasOwn(projects, k)) return projects[k];
  if (platform !== 'win32') return undefined;
  const norm = (s) => String(s).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const want = norm(key);
  for (const k of Object.keys(projects)) if (norm(k) === want) return projects[k];
  return undefined;
}

/** 个人设置文件:$CLAUDE_CONFIG_DIR/settings.json(须为绝对路径,相对路径按读不出),没设时 ~/.claude/settings.json。 */
function userSettingsPath(env, home) {
  const dir = env?.CLAUDE_CONFIG_DIR;
  if (typeof dir === 'string' && dir !== '') return path.isAbsolute(dir) ? path.join(dir, 'settings.json') : null;
  return path.join(home, '.claude', 'settings.json');
}

/**
 * 读五处设置 → { list:[[位置, 记录|null], …], target }。list 按 user、project、local、root-local、legacy 的顺序;
 * root-local 只在根不是工作区时单列;legacy 只认 ~/.claude.json 里按根真实路径的那一个条目(与命令行一致:工作区是仓库子目录时,
 * 按子目录记的条目命令行不读,这里也不算)。target = 写入目标的位置名。
 */
export async function readLocations(ws, root, { env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const sameRoot = trustKey(root, platform) === trustKey(ws, platform);
  const userFile = userSettingsPath(env, home);
  const [user, project, local, rootLocal, cfg] = await Promise.all([
    userFile ? readJsonFile(userFile, SETTINGS_MAX_BYTES) : { kind: 'bad' },
    readJsonFile(path.join(ws, '.claude', 'settings.json'), SETTINGS_MAX_BYTES),
    readJsonFile(path.join(ws, '.claude', 'settings.local.json'), SETTINGS_MAX_BYTES),
    sameRoot ? null : readJsonFile(path.join(root, '.claude', 'settings.local.json'), SETTINGS_MAX_BYTES),
    readJsonFile(claudeConfigPath(env, home), CLI_CONFIG_MAX_BYTES),
  ]);
  const rec = (r) => (r && r.kind === 'ok' ? recordsOf(r.value) : null);
  const list = [['user', rec(user)], ['project', rec(project)], ['local', rec(local)]];
  if (!sameRoot) list.push(['root-local', rec(rootLocal)]);
  const projects = cfg.kind === 'ok' ? own(cfg.value, 'projects') : undefined;
  list.push(['legacy', recordsOf(projectEntry(projects, root, platform))]);
  return { list, target: sameRoot ? 'local' : 'root-local' };
}

/** 按 list 判定一个名字 → { state, via? }(拒绝优先;同类取第一处)。 */
export function stateFrom(name, list) {
  for (const [loc, r] of list) if (r && r.disabled.has(name)) return { state: 'rejected', via: loc };
  for (const [loc, r] of list) if (r && (r.enabled.has(name) || r.all)) return { state: 'approved', via: loc };
  return { state: 'pending' };
}

/**
 * 工作区 .mcp.json 服务器的批准状态 → { trusted, directory, root, inGit, target, servers:[{name, state, via?}], unparsable, commands }。
 * 已信任时 commands 为名字 → { command?, args?, url? }(定义是普通对象且 command 非空字符串才带 command,args 为数组才带且只留字符串项,
 * url 去空白非空才带 url;三者都没有的名字不列;用 Object.fromEntries 构造,名字为 __proto__ 也是自有数据属性)。未信任:servers 的 state 一律 untrusted、
 * 不读设置、不带 commands。info 可传入已有的信任判定(trustOf 的结果);cwd 取不到真实路径时 trustOf 抛错。
 */
export async function mcpjsonStatus(cwd, { info = null, env, home, platform } = {}) {
  const t = info || await trustOf(cwd);
  const ws = t.directory;
  const { names, unparsable, unreadable, defs } = await readMcpjsonList(ws);
  if (!t.trusted) {
    return { trusted: false, directory: ws, root: t.root, inGit: !!t.inGit, target: null, servers: names.map((name) => ({ name, state: 'untrusted' })), unparsable, unreadable };
  }
  const root = await realOr(t.root || ws);
  const loc = await readLocations(ws, root, { env, home, platform });
  const cmds = [];
  for (const name of names) {
    const def = defs.get(name);
    if (!isPlainObject(def)) continue;
    const entry = {};
    const command = own(def, 'command');
    if (typeof command === 'string' && command !== '') entry.command = command;
    const args = own(def, 'args');
    if (Array.isArray(args)) entry.args = args.filter((x) => typeof x === 'string');
    const url = own(def, 'url');
    if (typeof url === 'string' && url.trim() !== '') entry.url = url.trim();
    if (entry.command !== undefined || entry.args !== undefined || entry.url !== undefined) cmds.push([name, entry]);
  }
  return {
    trusted: true, directory: ws, root, inGit: !!t.inGit, target: loc.target,
    servers: names.map((name) => ({ name, ...stateFrom(name, loc.list) })), unparsable, unreadable,
    commands: Object.fromEntries(cmds),
  };
}

/**
 * 起命令行时用 → { off, noMcp }。off:名单里 pending、rejected 的名字(排序后;未信任时为名单全部),放进命令行层
 * disabledMcpjsonServers。noMcp:有 .mcp.json 超过上限或读取出错(名字列不全)→ 这个工作区不起任何 MCP 服务器
 * (--strict-mcp-config 加空配置)。判定出错时按给的路径读名单、全部拦下;连名单也读不了按列不全处理。
 * 只读文件,不起进程(信任判定走缓存;未缓存时由 trustOf 起探测)。
 */
export async function mcpjsonLaunch(cwd) {
  const pick = (names, unreadable) => ({ off: names.slice().sort(), noMcp: unreadable.length > 0 });
  try {
    const st = await mcpjsonStatus(cwd);
    return pick(st.servers.filter((s) => s.state !== 'approved').map((s) => s.name), st.unreadable);
  } catch {
    try { const l = await readMcpjsonList(cwd); return pick(l.names, l.unreadable); } catch { return { off: [], noMcp: true }; }
  }
}

/**
 * 面板启用、工具清单用(接口 3.2)→ 不放行的原因,放行时为 false。已信任工作区里:
 * · 'unreadable':名单读不全 —— 任何名字都不放行(读不出的那份里可能藏着与个人级服务器同名的仓库服务器,命令行会起它);
 * · 'not-approved':名单内的这台是 pending / rejected;判定出错也按这一条(与 mcpjsonLaunch 出错时全拦一致)。
 * 路径不合规、未信任(含信任判定出错,同 isWorkspaceTrusted)、不在名单 → false(交给后续检查给原有的错误)。
 * cwd 来自请求:先过路径门禁与信任判定(与目录层同一口径),不对任意路径起信任探测。
 * opts.trustOf:信任判定(默认 workspace-trust.js 的 trustOf,单测传入替身以免起探测)。
 */
export async function isMcpjsonNotApproved(cwd, name, opts = {}) {
  if (typeof cwd !== 'string' || !cwd || typeof name !== 'string' || !name) return false;
  try {
    const gate = await checkWorkspacePath(cwd, { label: 'cwd' });
    if (!gate?.ok) return false;
    const info = await (opts.trustOf || trustOf)(gate.real).catch(() => null);
    if (!info?.trusted) return false;
    const st = await mcpjsonStatus(gate.real, { info });
    if (st.unreadable.length) return 'unreadable';
    const s = st.servers.find((x) => x.name === name);
    return !!s && s.state !== 'approved' ? 'not-approved' : false;
  } catch { return 'not-approved'; }
}
/** 409 MCP_NOT_APPROVED 的返回体;reason 为 isMcpjsonNotApproved 给的原因,名单读不全时说明换成整个工作区不起。 */
export const notApprovedBody = (reason) => ({ code: 'MCP_NOT_APPROVED', error: reason === 'unreadable' ? MESSAGES.MCPJSON_UNREADABLE : MESSAGES.MCP_NOT_APPROVED });

// ── 写入 ────────────────────────────────────────────────────────────────────────────────────
const writeChains = new Map(); // 写入目标(真实路径键)→ 排队的 Promise:同一文件的写入在本进程内串行
function serialized(key, fn) {
  const prev = writeChains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  writeChains.set(key, tail);
  tail.then(() => { if (writeChains.get(key) === tail) writeChains.delete(key); });
  return run;
}

/** 按 decision 改两个列表键(原对象上改,其余键与键序不动)→ 是否有变化。新建的列表键只在要加名字时出现。 */
export function applyDecision(obj, name, decision) {
  const before = JSON.stringify(obj);
  const edit = (key, add) => {
    const cur = own(obj, key);
    if (add) { if (!(cur || []).includes(name)) obj[key] = [...(cur || []), name]; } else if (cur !== undefined) obj[key] = cur.filter((x) => x !== name);
  };
  edit('enabledMcpjsonServers', decision === 'approve');
  edit('disabledMcpjsonServers', decision === 'reject');
  return JSON.stringify(obj) !== before;
}
const decisionHolds = (obj, name, decision) => {
  const r = recordsOf(obj);
  if (!r) return false;
  if (decision === 'approve') return r.enabled.has(name) && !r.disabled.has(name);
  if (decision === 'reject') return r.disabled.has(name) && !r.enabled.has(name);
  return !r.enabled.has(name) && !r.disabled.has(name);
};
const sameFile = (a, b) => (!a && !b) || (!!a && !!b && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs);

/** 读写入目标 → { obj, st, mode, dirSt };路径不安全、读不出时抛 ApprovalError。 */
async function readTarget(root, dir, file) {
  let dirSt;
  let st;
  try { dirSt = await lstatOrNull(dir); } catch { throw fail('SETTINGS_UNREADABLE', 409); }
  if (dirSt?.isSymbolicLink()) throw fail('SETTINGS_PATH_UNSAFE', 409);
  if (dirSt && !dirSt.isDirectory()) throw fail('SETTINGS_UNREADABLE', 409);
  if (dirSt && !inside(await realOr(dir), root)) throw fail('SETTINGS_PATH_UNSAFE', 409);
  try { st = dirSt ? await lstatOrNull(file) : null; } catch { throw fail('SETTINGS_UNREADABLE', 409); }
  if (st?.isSymbolicLink()) throw fail('SETTINGS_PATH_UNSAFE', 409);
  if (st && !st.isFile()) throw fail('SETTINGS_UNREADABLE', 409);
  if (!st) return { obj: {}, st: null, mode: 0o644, dirSt };
  let text;
  try { text = String(await readRegularFileCapped(file, SETTINGS_MAX_BYTES)).replace(/^\uFEFF/, ''); } catch { throw fail('SETTINGS_UNREADABLE', 409); }
  let obj = {};
  if (text.trim()) {
    try { obj = JSON.parse(text); } catch { throw fail('SETTINGS_UNREADABLE', 409); }
  }
  if (!recordsOf(obj)) throw fail('SETTINGS_UNREADABLE', 409);
  return { obj, st, mode: st.mode & 0o777, dirSt };
}

/**
 * 写一轮:可写检查 → 建目录(没有时)→ 同目录临时文件 → beforeRename → 比对 → rename → 回读核对。
 * 返回 'ok' | 'conflict';写不了抛 WRITE_FAILED(新建的 .claude 目录与临时文件清掉,原文件不动)。
 */
async function writeOnce({ dir, file, obj, st, mode, dirSt, name, decision, beforeRename }) {
  try { await fsp.access(st ? file : dirSt ? dir : path.dirname(dir), fs.constants.W_OK); } catch { throw fail('WRITE_FAILED', 500); }
  let madeDir = false;
  if (!dirSt) {
    try { await fsp.mkdir(dir); madeDir = true; } catch (e) {
      if (e?.code === 'EEXIST') return 'conflict';
      throw fail('WRITE_FAILED', 500);
    }
  }
  const tmp = path.join(dir, `.settings.local.json.cgui-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  const cleanup = async () => {
    await fsp.unlink(tmp).catch(() => {});
    if (madeDir) await fsp.rmdir(dir).catch(() => {});
  };
  let fh = null;
  try {
    fh = await fsp.open(tmp, 'wx', mode);
    await fh.writeFile(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
  } catch {
    try { await fh?.close(); } catch { /* 已关 */ }
    await cleanup();
    throw fail('WRITE_FAILED', 500);
  }
  if (beforeRename) await beforeRename();
  // 读出之后到这里,目录或文件被换掉、改动过:这一轮作废,整轮重做
  const dirNow = await lstatOrNull(dir).catch(() => null);
  const fileNow = await lstatOrNull(file).catch(() => undefined);
  if (!dirNow || dirNow.isSymbolicLink() || !dirNow.isDirectory() || (dirSt && dirNow.ino !== dirSt.ino) || fileNow === undefined || !sameFile(st, fileNow)) {
    await fsp.unlink(tmp).catch(() => {});
    return 'conflict';
  }
  try {
    for (let i = 0; ; i += 1) {
      try { await fsp.rename(tmp, file); break; } catch (e) {
        // Windows:目标被占用时 rename 报 EPERM / EBUSY / EACCES,稍后重试 3 次
        if (process.platform !== 'win32' || i >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  } catch {
    await cleanup();
    throw fail('WRITE_FAILED', 500);
  }
  // 回读核对:rename 之后又被别人改掉 → 按冲突重做
  let back = null;
  try { back = JSON.parse(String(await readRegularFileCapped(file, SETTINGS_MAX_BYTES)).replace(/^\uFEFF/, '')); } catch { back = null; }
  return decisionHolds(back, name, decision) ? 'ok' : 'conflict';
}

/** 全局 git 忽略文件路径:core.excludesFile(开头的 ~/ 展开为家目录),没设时 ~/.config/git/ignore;取不到或不是绝对路径 → null。 */
export async function globalIgnoreFile({ home = os.homedir(), readConfig = gitGlobalConfigGet } = {}) {
  const raw = await readConfig('core.excludesFile');
  if (raw === null || raw === undefined || raw === '') return path.join(home, '.config/git/ignore'); // path.join 在 Windows 上把 / 换成 \\
  let p = String(raw);
  if (p === '~') p = home;
  else if (p.startsWith('~/') || (process.platform === 'win32' && p.startsWith('~\\'))) p = path.join(home, p.slice(2));
  return path.isAbsolute(p) ? p : null;
}
/** 全局忽略文件里没有 IGNORE_LINE 就追加一行(按去掉首尾空白后整行比较);已有则不动。 */
export async function ensureGlobalIgnoreLine(opts = {}) {
  const file = await globalIgnoreFile(opts);
  if (!file) return { file: null, appended: false };
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  if (text.split(/\r?\n/).some((l) => l.trim() === IGNORE_LINE)) return { file, appended: false };
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, `${text && !text.endsWith('\n') ? '\n' : ''}${IGNORE_LINE}\n`, 'utf8');
  return { file, appended: true };
}

/**
 * PUT /api/mcp-workspace/approval 的实现(接口 3.1)。成功 → { name, state, via? };失败抛 ApprovalError(status、body)。
 * opts.beforeRename:每轮 rename 之前调用(只供单测模拟并发改动);opts.ignore:全局忽略行的选项(home、readConfig);
 * opts.trustOf:信任判定(默认 workspace-trust.js 的 trustOf,单测传入替身以免起探测);opts.env / home:读设置用的环境与家目录。
 */
export async function decideMcpjson({ cwd, name, decision } = {}, opts = {}) {
  if (typeof cwd !== 'string' || !cwd || typeof name !== 'string' || !name || !DECISIONS.has(decision)) throw fail('INVALID_INPUT', 400);
  const gate = await checkWorkspacePath(cwd, { label: 'cwd' });
  if (!gate?.ok) throw new ApprovalError('INVALID_INPUT', 400, gate?.message || MESSAGES.INVALID_INPUT);
  let info;
  try { info = await (opts.trustOf || trustOf)(gate.real || cwd); } catch { throw fail('INVALID_INPUT', 400); }
  if (!info.trusted) {
    const e = new ApprovalError('WORKSPACE_NOT_TRUSTED', 403, notTrustedBody(info).error);
    Object.defineProperty(e, 'body', { value: notTrustedBody(info) });
    throw e;
  }
  const ws = info.directory;
  const root = await realOr(info.root || ws);
  if (!(await readMcpjsonList(ws)).names.includes(name)) throw fail('MCP_NOT_IN_MCPJSON', 404);
  const dir = path.join(root, '.claude');
  const file = path.join(dir, 'settings.local.json');
  const result = await serialized(trustKey(file), async () => {
    for (let attempt = 0; ; attempt += 1) {
      const loc = await readLocations(ws, root, opts);
      if (decision !== 'revoke') {
        // 相反记录在写入目标以外:批准看别处的拒绝,拒绝看别处的批准列表(别处的 enableAll 不算)
        const key = decision === 'approve' ? 'disabled' : 'enabled';
        for (const [where, r] of loc.list) {
          if (where !== loc.target && r && r[key].has(name)) {
            throw new ApprovalError('DECIDED_ELSEWHERE', 409, `${MESSAGES.DECIDED_ELSEWHERE}(${LOCATION_LABELS[where]})`, { location: where });
          }
        }
      }
      const t = await readTarget(root, dir, file);
      const outcome = applyDecision(t.obj, name, decision)
        ? await writeOnce({ dir, file, ...t, name, decision, beforeRename: opts.beforeRename })
        : 'ok';
      if (outcome === 'ok') return stateFrom(name, (await readLocations(ws, root, opts)).list);
      if (attempt >= MAX_REDO) throw fail('SETTINGS_BUSY', 409);
    }
  });
  if (decision !== 'revoke' && info.inGit) {
    try { await ensureGlobalIgnoreLine(opts.ignore); } catch (e) { console.warn(`[mcpjson-approval] 全局 git 忽略行未写入 err=${e?.code || e?.message || 'Error'}`); }
  }
  return { name, ...result };
}
