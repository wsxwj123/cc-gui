// r229(方案 1.1、1.6、1.7、1.9、5.2 第 1 / 7 项):四个原生列表用到的纯函数。不起进程、不读写文件,单测直接测。
// 命令行给的名字、说明、插件详情都是外部数据:一律经 cleanText 变成纯文本再交给页面。

export const TEXT_MAX = 300;
export const NO_DESC = '命令行未提供说明';
export const MCP_PROMPT_DESC = 'MCP 服务器提供的提示命令';

// 要去掉的字符:C0 控制字符、DEL 与 C1 控制字符、双向控制字符(U+202A–U+202E、U+2066–U+2069、U+200E、U+200F、U+061C)、
// 零宽字符(U+200B–U+200D、U+2060、U+FEFF)。按码点判断,源码里不出现这些字符本身。
function isStrippedCode(c) {
  return c <= 0x1f || (c >= 0x7f && c <= 0x9f)
    || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f || c === 0x061c
    || (c >= 0x200b && c <= 0x200d) || c === 0x2060 || c === 0xfeff;
}

/** 名字与说明 → 纯文本:换行、回车、制表换成空格,去掉上述字符,首尾空白去掉,最长 max 个字(按码点截,不切开代理对)。非字符串 → ''。 */
export function cleanText(value, max = TEXT_MAX) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const c = ch.codePointAt(0);
    if (c === 0x09 || c === 0x0a || c === 0x0d) { out += ' '; continue; }
    if (isStrippedCode(c)) continue;
    out += ch;
  }
  const chars = Array.from(out.trim());
  return chars.length > max ? chars.slice(0, max).join('').trimEnd() : chars.join('');
}

/** 多行原文(插件详情的 raw):保留换行与制表,其余同 cleanText 去掉;总长不超过 max。 */
export function cleanMultiline(value, max = 20000) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const c = ch.codePointAt(0);
    if (c === 0x0a || c === 0x09) { out += ch; continue; }
    if (isStrippedCode(c)) continue;
    out += ch;
  }
  const chars = Array.from(out);
  return chars.length > max ? chars.slice(0, max).join('') : out;
}

// ── 插件名(方案 1.9、5.2 第 1 项)──────────────────────────────────────────────────────────────
// 首字符必须是字母或数字(挡住 --help、-x 这类会被当成选项的名字),其余只许字母、数字、.、_、-;可带 @<市场名>,同样规则;每段最长 100。
export const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(@[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;

export function isPluginNameOk(name) {
  return typeof name === 'string' && PLUGIN_NAME_RE.test(name);
}

/** `claude plugin details -- <名字>` 的参数;名字不合规直接抛错(调用方先校验,这里是第二道)。`--` 之后命令行一律当名字。 */
export function pluginDetailsArgs(name) {
  if (!isPluginNameOk(name)) throw new TypeError('插件名不合规');
  return ['plugin', 'details', '--', name];
}

// ── MCP 提示命令(方案 1.6、E4、E14)─────────────────────────────────────────────────────────────
const MCP_SUFFIX = ' (MCP)';

function stripSlash(name) {
  return typeof name === 'string' ? name.replace(/^\/+/, '') : '';
}

/** 原生命令表里的 MCP 提示条目:显示名 `<服务器>:<提示> (MCP)`,或已是 `mcp__…` 写法(服务器名带空格时原生直接给这种)。 */
export function isMcpPromptCommand(name) {
  const n = stripSlash(name);
  return n.startsWith('mcp__') || n.endsWith(MCP_SUFFIX);
}

/**
 * MCP 提示条目 → 可直接执行的命令名(不带斜杠)。`mcp__` 开头原样用;`<服务器>:<提示> (MCP)` 去后缀后按最后一个冒号切开,
 * 服务器名里字母、数字、_、- 以外的字符一律换成 _,拼成 mcp__<服务器>__<提示>(实测 . 与空格都要换,原样发出会被当普通文字)。
 * 不是 MCP 提示条目、或切不出两段 → null。提示名原样保留。
 */
export function mcpPromptCommandName(name) {
  const n = stripSlash(name);
  if (n.startsWith('mcp__')) return n;
  if (!n.endsWith(MCP_SUFFIX)) return null;
  const body = n.slice(0, -MCP_SUFFIX.length);
  const i = body.lastIndexOf(':');
  if (i <= 0 || i === body.length - 1) return null;
  const server = body.slice(0, i).replace(/[^A-Za-z0-9_-]/g, '_');
  return `mcp__${server}__${body.slice(i + 1)}`;
}

// ── 命令来源(方案 1.6)──────────────────────────────────────────────────────────────────────────
// 原生条目没有来源字段:builtin 标记、MCP 写法、<插件>: 前缀(且插件已安装)、说明末尾的 (user) / (project)。推导不出归 other,只影响标签。

function pluginPrefix(name, pluginNames) {
  const i = name.indexOf(':');
  if (i <= 0) return null;
  const p = name.slice(0, i);
  return pluginNames && pluginNames.has(p) ? p : null;
}

export function commandSource(cmd, pluginNames) {
  if (cmd?.builtin === true) return { source: 'builtin' };
  const name = stripSlash(cmd?.name);
  if (isMcpPromptCommand(name)) return { source: 'mcp' };
  const plugin = pluginPrefix(name, pluginNames);
  if (plugin) return { source: 'plugin', plugin };
  const desc = typeof cmd?.description === 'string' ? cmd.description.trimEnd() : '';
  if (desc.endsWith('(user)')) return { source: 'user' };
  if (desc.endsWith('(project)')) return { source: 'project' };
  return { source: 'other' };
}

function optionalFields(cmd) {
  const out = {};
  const hint = cleanText(cmd?.argumentHint);
  if (hint) out.argumentHint = hint;
  const aliases = Array.isArray(cmd?.aliases) ? cmd.aliases.map((a) => cleanText(a)).filter(Boolean) : [];
  if (aliases.length) out.aliases = aliases;
  return out;
}

/**
 * 清单进程握手结果里的命令 → 接口条目 { name:'/x', desc, source, plugin?, argumentHint?, aliases? }。
 * 清单进程不连 MCP,万一出现 MCP 提示条目也丢掉(接口约定:不带会话不列 source=mcp)。同名只留第一条;desc 为空时给固定说明。
 */
export function buildCommandList(nativeCommands, pluginNames) {
  const out = [];
  const seen = new Set();
  for (const cmd of Array.isArray(nativeCommands) ? nativeCommands : []) {
    if (!cmd || typeof cmd !== 'object' || isMcpPromptCommand(cmd.name)) continue;
    const bare = cleanText(stripSlash(cmd.name));
    if (!bare || seen.has(bare)) continue;
    seen.add(bare);
    const { source, plugin } = commandSource(cmd, pluginNames);
    out.push({ name: `/${bare}`, desc: cleanText(cmd.description) || NO_DESC, source, ...(plugin ? { plugin: cleanText(plugin) } : {}), ...optionalFields(cmd) });
  }
  return out;
}

/** 活会话 supportedCommands() 里的 MCP 提示条目 → 接口条目(name 为可执行写法,source=mcp);其余条目不要。 */
export function buildMcpCommandList(sessionCommands) {
  const out = [];
  const seen = new Set();
  for (const cmd of Array.isArray(sessionCommands) ? sessionCommands : []) {
    const runnable = cleanText(mcpPromptCommandName(cmd?.name) || '');
    if (!runnable || seen.has(runnable)) continue;
    seen.add(runnable);
    out.push({ name: `/${runnable}`, desc: cleanText(cmd.description) || MCP_PROMPT_DESC, source: 'mcp', ...optionalFields(cmd) });
  }
  return out;
}

// ── 子代理(方案 1.7)────────────────────────────────────────────────────────────────────────────

const BOM = String.fromCharCode(0xfeff);

/** 取 Markdown 开头 --- 之间的 frontmatter 顶层键值(支持引号与 | / > 块);没有或没闭合 → null。不是完整的 YAML 解析器。 */
export function parseFrontmatter(text) {
  let src = typeof text === 'string' ? text : '';
  if (src.startsWith(BOM)) src = src.slice(1);
  const lines = src.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const out = {};
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') return out;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let val = m[2].trim();
    if (/^[|>][+-]?$/.test(val)) {
      const parts = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== '---' && (/^\s/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        parts.push(lines[i].trim());
      }
      val = parts.join(val[0] === '|' ? '\n' : ' ').trim();
    } else if (val.length >= 2 && ((val[0] === '"' && val.endsWith('"')) || (val[0] === "'" && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[m[1]] = val;
  }
  return null;
}

/** 一个子代理文件 → { name, description, model? }。名字取 frontmatter(JSON 文件取 name 字段),没有时用文件名去扩展名。 */
export function agentInfoFromFile(fileName, content) {
  const base = String(fileName || '').replace(/\.(md|json)$/i, '');
  let meta = null;
  if (/\.json$/i.test(String(fileName))) {
    try { const j = JSON.parse(content); if (j && typeof j === 'object') meta = j; } catch { /* 坏 JSON 按无元数据处理 */ }
  } else {
    meta = parseFrontmatter(content);
  }
  const pick = (k) => (meta && typeof meta[k] === 'string' ? meta[k].trim() : '');
  const name = cleanText(pick('name')) || cleanText(base);
  const model = cleanText(pick('model'));
  return { name, description: cleanText(pick('description')), ...(model ? { model } : {}) };
}

/**
 * 原生代理表 + 个人目录文件 + 工作区代理名字表 → 接口条目(接口 2.2)。
 *   nativeAgents:清单进程握手结果的 agents;null = 没读到(命令行不可用等),此时只列个人目录文件、loaded:null。
 *   userFiles:个人目录(~/.claude/agents/,向下 3 层)的文件 [{ name, description, model?, file, format:'md'|'json', top }];
 *             top=true 的(直接在目录下,界面能编辑的)始终列出。
 *   projectIndex:Map 名字 → { file },工作区及其上级目录 .claude/agents 下的文件。
 *   pluginNames:已安装插件的裸名集合。
 * 来源:<插件>: 前缀且插件已安装 → plugin;在工作区表 → project(同名工作区优先);在个人表 → user;其余 → other(内置或管理员下发)。
 * 只有 source=user 且文件直接在个人目录下(top=true)的可编辑;子目录里的文件 editable:false,只能查看
 * (个人子代理的读写删接口只认个人目录下直接的文件)。个人文件没有被原生加载 → loaded:false;
 * 被工作区同名代理覆盖时另标 shadowedBy:'project'。
 */
export function mergeAgentLists({ nativeAgents, userFiles = [], projectIndex = new Map(), pluginNames = new Set() }) {
  const userIndex = new Map();
  for (const f of userFiles) if (f?.name && !userIndex.has(f.name)) userIndex.set(f.name, f);
  const fileEntry = (f, loaded) => ({
    name: f.name, description: f.description || '', ...(f.model ? { model: f.model } : {}),
    source: 'user', editable: f.top === true, loaded, file: f.file, format: f.format === 'json' ? 'json' : 'md',
  });
  if (!Array.isArray(nativeAgents)) {
    return userFiles.filter((f) => f?.top && f.name).map((f) => fileEntry(f, null));
  }
  const out = [];
  const seen = new Set();
  const loadedFiles = new Set();
  for (const a of nativeAgents) {
    const name = cleanText(a?.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = cleanText(a.description);
    const model = cleanText(a.model);
    const plugin = pluginPrefix(name, pluginNames);
    if (plugin) {
      out.push({ name, description, ...(model ? { model } : {}), source: 'plugin', plugin, editable: false, loaded: true, format: 'native' });
    } else if (projectIndex.has(name)) {
      const p = projectIndex.get(name);
      out.push({ name, description, ...(model ? { model } : {}), source: 'project', editable: false, loaded: true, ...(p?.file ? { file: p.file } : {}), format: 'native' });
    } else if (userIndex.has(name)) {
      const f = userIndex.get(name);
      loadedFiles.add(f.file);
      out.push({ ...fileEntry(f, true), description: description || f.description || '', ...(model ? { model } : {}) });
    } else {
      out.push({ name, description, ...(model ? { model } : {}), source: 'other', editable: false, loaded: true, format: 'native' });
    }
  }
  for (const f of userFiles) {
    if (!f?.top || !f.name || loadedFiles.has(f.file)) continue;
    const entry = fileEntry(f, false);
    if (projectIndex.has(f.name) && seen.has(f.name)) entry.shadowedBy = 'project';
    out.push(entry);
  }
  return out;
}

// ── 插件详情(方案 1.9,E5 实测版式)──────────────────────────────────────────────────────────────
// 版式:首行 `<名> <版本>`(内置插件没有版本);`Description:`、`Source:`;`Component inventory` 下各段 `Skills (2)  a, b`;
// `Always-on:   ~24 tok`;`Per-component` 表。都不是契约:解析不出的给 null / 空表,parsed=false,raw 始终给原文。

const INVENTORY = new Map([['Skills', 'skills'], ['Agents', 'agents'], ['Hooks', 'hooks'], ['MCP servers', 'mcpServers'], ['LSP servers', 'lspServers']]);

function parseTokenCount(text) {
  const m = /^~?\s*([\d][\d,]*(?:\.\d+)?)\s*([kKmM]?)$/.exec(String(text || '').trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  const mul = /k/i.test(m[2]) ? 1000 : /m/i.test(m[2]) ? 1000000 : 1;
  return Math.round(n * mul);
}

function splitItems(rest) {
  // 去掉行尾的说明括号(如 `(harness-only — no model context cost)`),再按逗号切
  const body = String(rest || '').replace(/\s{2,}\([^)]*\)\s*$/, '').trim();
  if (!body) return [];
  return body.split(',').map((s) => cleanText(s)).filter(Boolean);
}

export function parsePluginDetails(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/);
  const res = {
    name: null, version: null, description: null, source: null,
    skills: [], agents: [], hooks: [], mcpServers: [], lspServers: [],
    tokens: { alwaysOn: null, perComponent: [] }, parsed: false,
  };
  const first = lines.find((l) => l.trim());
  const head = first && !/^\s/.test(first) ? /^(\S+)(?:\s+(\S+))?\s*$/.exec(first.trim()) : null;
  if (head) { res.name = cleanText(head[1]); res.version = head[2] ? cleanText(head[2]) : null; }
  let inventory = false;
  let table = false;
  for (const line of lines) {
    const t = line.trim();
    if (table) {
      if (!t) { if (res.tokens.perComponent.length) table = false; continue; }
      if (/^component\s{2,}always-on/i.test(t)) continue;
      const cols = t.split(/\s{2,}/);
      if (cols.length >= 3) {
        res.tokens.perComponent.push({ name: cleanText(cols[0]), alwaysOn: cleanText(cols[1]), onInvoke: cleanText(cols[2]) });
        continue;
      }
      table = false;
    }
    let m;
    if ((m = /^Description:\s*(.*)$/.exec(t))) { res.description = cleanText(m[1]); continue; }
    if ((m = /^Source:\s*(.*)$/.exec(t))) { res.source = cleanText(m[1]); continue; }
    if (/^Component inventory\b/i.test(t)) { inventory = true; continue; }
    if ((m = /^(Skills|Agents|Hooks|MCP servers|LSP servers)\s+\((\d+)\)(?:\s+(.*))?$/.exec(t))) {
      res[INVENTORY.get(m[1])] = splitItems(m[3]);
      continue;
    }
    if ((m = /^Always-on:\s*(~?\s*[\d][\d,.]*\s*[kKmM]?)\s*tok\b/.exec(t))) { res.tokens.alwaysOn = parseTokenCount(m[1]); continue; }
    if (/^Per-component\b/i.test(t)) { table = true; continue; }
  }
  res.parsed = !!head && inventory && Number.isFinite(res.tokens.alwaysOn);
  return res;
}
