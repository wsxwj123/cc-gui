// r249b 工作区 .mcp.json 服务器逐个批准(接口 .devflow/r249b-mcpjson-approval-接口.md 第 1–3 节,规则与命令行 2.1.341 一致)。
// · 名单(readMcpjsonList):从工作区起逐级向上到文件系统根,每级 .mcp.json 的 mcpServers 的键;去 BOM 后严格按 JSON 解析,
//   解析不了(含读不出、超过上限)的文件不贡献名字,记进 unparsable。判定、提示行、未信任时的面板名单共用这一份。
// · 判定(mcpjsonStatus):五处设置 user、project、local、root-local(根不是工作区时)、legacy(~/.claude.json 里按工作区与按根的两个条目),
//   任一处拒绝 → rejected;否则任一处批准或 enableAllProjectMcpServers:true → approved;否则 pending。via 按这个顺序取第一处。
//   读不出的设置文件(不是 JSON 对象、列表键不是数组、读不了)按没有记录处理;管理员设置不读。只有已信任的工作区才判定。
// · 写入(decideMcpjson):根的 .claude/settings.local.json(根就是工作区时即 local),只改两个列表键;命令行写它不取锁,这里按文件串行,
//   只用「临时文件 + rename」写(硬链接的原文件不受影响),rename 前比对 inode、大小与修改时间,变了就整轮重做,重做 3 次仍冲突回
//   SETTINGS_BUSY;rename 后回读核对。根是 git 仓库时,批准或拒绝成功后照命令行往全局 git 忽略文件追加 **/.claude/settings.local.json。
// · 起命令行(mcpjsonBlockedNames):pending、rejected 的名字(排序),由调用方放进命令行层 --settings 的 disabledMcpjsonServers。
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { trustOf, trustKey, claudeConfigPath, notTrustedBody } from './workspace-trust.js';
import { readRegularFileCapped } from '../utils/read-capped.js';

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
  try { return { kind: 'ok', value: JSON.parse(String(text).replace(/^﻿/, '')) }; } catch { return { kind: 'bad' }; }
}

/** .mcp.json 正文 → mcpServers 对象;没有 mcpServers 键 → {};不是合法 JSON、顶层或 mcpServers 不是对象 → null(解析不了)。 */
export function parseMcpjson(text) {
  let j;
  try { j = JSON.parse(String(text).replace(/^﻿/, '')); } catch { return null; }
  if (!isPlainObject(j)) return null;
  const servers = own(j, 'mcpServers');
  if (servers === undefined) return {};
  return isPlainObject(servers) ? servers : null;
}

/**
 * 名单:从 dir 起逐级向上到文件系统根读 .mcp.json → { names, unparsable }。names 按就近优先、同名只算一台;
 * unparsable 为解析不了(或存在却读不出、超过上限)的文件的真实路径。不存在的不算。
 */
export async function readMcpjsonList(dir) {
  const names = [];
  const seen = new Set();
  const unparsable = [];
  let d = path.resolve(String(dir));
  for (let i = 0; i < MAX_WALK_LEVELS; i += 1) {
    const file = path.join(d, '.mcp.json');
    let servers = null;
    let present = true;
    try { servers = parseMcpjson(await readRegularFileCapped(file, MCPJSON_LIST_MAX_BYTES)); } catch (e) {
      present = !(e?.code === 'ENOENT' || e?.code === 'ENOTDIR');
    }
    if (servers) {
      for (const n of Object.keys(servers)) if (!seen.has(n)) { seen.add(n); names.push(n); }
    } else if (present) unparsable.push(await realOr(file));
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return { names, unparsable };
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
 * root-local 只在根不是工作区时单列;legacy 为按工作区、按根两个条目(同一路径只列一次)。target = 写入目标的位置名。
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
  const keys = sameRoot ? [ws] : [ws, root];
  for (const k of keys) list.push(['legacy', recordsOf(projectEntry(projects, k, platform))]);
  return { list, target: sameRoot ? 'local' : 'root-local' };
}

/** 按 list 判定一个名字 → { state, via? }(拒绝优先;同类取第一处)。 */
export function stateFrom(name, list) {
  for (const [loc, r] of list) if (r && r.disabled.has(name)) return { state: 'rejected', via: loc };
  for (const [loc, r] of list) if (r && (r.enabled.has(name) || r.all)) return { state: 'approved', via: loc };
  return { state: 'pending' };
}

/**
 * 工作区 .mcp.json 服务器的批准状态 → { trusted, directory, root, inGit, target, servers:[{name, state, via?}], unparsable }。
 * 未信任:servers 的 state 一律 untrusted、不读设置。info 可传入已有的信任判定(trustOf 的结果);cwd 取不到真实路径时 trustOf 抛错。
 */
export async function mcpjsonStatus(cwd, { info = null, env, home, platform } = {}) {
  const t = info || await trustOf(cwd);
  const ws = t.directory;
  const { names, unparsable } = await readMcpjsonList(ws);
  if (!t.trusted) {
    return { trusted: false, directory: ws, root: t.root, inGit: !!t.inGit, target: null, servers: names.map((name) => ({ name, state: 'untrusted' })), unparsable };
  }
  const root = await realOr(t.root || ws);
  const loc = await readLocations(ws, root, { env, home, platform });
  return {
    trusted: true, directory: ws, root, inGit: !!t.inGit, target: loc.target,
    servers: names.map((name) => ({ name, ...stateFrom(name, loc.list) })), unparsable,
  };
}

/**
 * 起命令行时要拦的名字:名单里 pending、rejected 的(排序后)。未信任时为名单全部;判定出错(工作区取不到真实路径等)时
 * 按给的路径读名单、全部拦下。只读文件,不起进程(信任判定走缓存;未缓存时由 trustOf 起探测)。
 */
export async function mcpjsonBlockedNames(cwd) {
  try {
    const st = await mcpjsonStatus(cwd);
    return st.servers.filter((s) => s.state !== 'approved').map((s) => s.name).sort();
  } catch {
    try { return (await readMcpjsonList(cwd)).names.sort(); } catch { return []; }
  }
}

/** 面板启用、工具清单用:已信任工作区里名单内的这台是 pending / rejected → true;未信任、不在名单、判定出错 → false(交给后续检查)。 */
export async function isMcpjsonNotApproved(cwd, name) {
  if (typeof cwd !== 'string' || !cwd || typeof name !== 'string' || !name) return false;
  let info = null;
  try { info = await trustOf(cwd); } catch { return false; }
  if (!info?.trusted) return false;
  try {
    const s = (await mcpjsonStatus(cwd, { info })).servers.find((x) => x.name === name);
    return !!s && s.state !== 'approved';
  } catch { return false; }
}
export const notApprovedBody = () => ({ code: 'MCP_NOT_APPROVED', error: MESSAGES.MCP_NOT_APPROVED });
