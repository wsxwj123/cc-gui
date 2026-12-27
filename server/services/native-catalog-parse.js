// r229(方案 1.1、1.6、1.7、1.9、5.2 第 1 / 7 项):四个原生列表用到的纯函数。不起进程、不读写文件,单测直接测。
// 命令行给的名字、说明、插件详情都是外部数据:一律经 cleanText 变成纯文本再交给页面。

export const TEXT_MAX = 300;
export const MCP_SERVER_MSG_MAX = 500;
export const NO_DESC = '命令行未提供说明';
export const MCP_PROMPT_DESC = 'MCP 服务器提供的提示命令';
export const MCP_SKILL_DESC = 'MCP 服务器提供的技能';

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

/**
 * 从 CLI `claude mcp get` 输出或报错文本解析 `Server message:`（支持单行与更深缩进续行）。
 * 经 cleanText 清洗 C0/C1、双向控制字符与零宽字符，最长 500 字符；无时返回 ''。
 */
export function parseMcpServerMessage(output) {
  if (typeof output !== 'string' || !output) return '';
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)Server message:\s*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    const baseIndent = m[1].length;
    const parts = [];
    if (m[2].trim()) parts.push(m[2].trim());
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next.trim()) break;
      const indent = (next.match(/^(\s*)/)?.[1] || '').length;
      if (indent <= baseIndent) break;
      parts.push(next.trim());
    }
    return cleanText(parts.join(' '), MCP_SERVER_MSG_MAX);
  }
  return '';
}

/**
 * 活会话 supportedCommands() 里的 MCP 条目 → 接口条目(source=mcp);其余条目不要。
 * - 原有 MCP 提示条目(mcp__ 或 ` (MCP)` 后缀):转为可执行写法 `/mcp__<server>__<prompt>`。
 * - 传入 opts({ pluginNames, baseCommandNames }) 时,同时识别活会话多出的 MCP Skills(`<server>:<skill>`):
 *   保留原名 `/<server>:<skill>`,标记 mcpKind: 'skill'。
 * - 不传 opts(或未提供识别上下文)时保持与旧版 100% 一致。
 */
export function buildMcpCommandList(sessionCommands, opts = null) {
  const out = [];
  const seen = new Set();
  const hasCtx = !!opts && typeof opts === 'object'
    && (opts.pluginNames != null || opts.baseCommandNames != null);
  const pluginNames = opts?.pluginNames instanceof Set
    ? opts.pluginNames
    : new Set(Array.isArray(opts?.pluginNames) ? opts.pluginNames : []);
  const baseCommandNames = opts?.baseCommandNames instanceof Set
    ? opts.baseCommandNames
    : new Set(Array.isArray(opts?.baseCommandNames) ? opts.baseCommandNames : []);

  for (const cmd of Array.isArray(sessionCommands) ? sessionCommands : []) {
    if (!cmd || typeof cmd !== 'object') continue;
    const runnable = cleanText(mcpPromptCommandName(cmd.name) || '');
    if (runnable) {
      if (seen.has(runnable)) continue;
      seen.add(runnable);
      out.push({ name: `/${runnable}`, desc: cleanText(cmd.description) || MCP_PROMPT_DESC, source: 'mcp', ...optionalFields(cmd) });
      continue;
    }
    if (!hasCtx || cmd.builtin === true) continue;
    const rawNoSlash = stripSlash(cmd.name);
    if (!rawNoSlash || rawNoSlash.startsWith('mcp__') || rawNoSlash.endsWith(MCP_SUFFIX)) continue;
    // cleanText 可能剥掉前导空白/零宽/双向控制字符并暴露出新的前导 `/`；再次 stripSlash 防止双斜杠或绕过过滤
    const bare = stripSlash(cleanText(rawNoSlash));
    if (!bare || /\s/.test(bare) || bare.startsWith('mcp__') || bare.endsWith(MCP_SUFFIX)) continue;
    const colonIdx = bare.indexOf(':');
    if (colonIdx <= 0 || colonIdx === bare.length - 1) continue;
    const parts = bare.split(':');
    if (parts.some((p) => !p)) continue;
    const server = parts[0];
    if (pluginNames.has(server)) continue;
    const rawDesc = typeof cmd.description === 'string' ? cmd.description.trimEnd() : '';
    const cleanedDesc = cleanText(cmd.description);
    if (rawDesc.endsWith('(user)') || rawDesc.endsWith('(project)')
      || cleanedDesc.endsWith('(user)') || cleanedDesc.endsWith('(project)')) continue;
    if (baseCommandNames.has(bare) || seen.has(bare)) continue;
    seen.add(bare);
    out.push({
      name: `/${bare}`,
      desc: cleanedDesc || MCP_SKILL_DESC,
      source: 'mcp',
      mcpKind: 'skill',
      ...optionalFields(cmd),
    });
  }
  return out;
}

// ── 子代理(方案 1.7)────────────────────────────────────────────────────────────────────────────

const BOM = String.fromCharCode(0xfeff);
const isKeyChar = (ch) => ch === '-' || isWordChar(ch);

/**
 * frontmatter 的一行「键: 值」→ { key, value },等价于旧正则 /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/ 的第 1、2 组;不匹配 → null。
 * 按字符线性扫描(isWordChar / skipWs / hasLineBreak 在下文插件详情一节):旧正则冒号后的 \s* 与 (.*)$ 重叠,值里带
 * \r、U+2028、U+2029 时回溯是平方级(20KB 一行 134 毫秒;子代理文件最多读 64KB,内容来自插件作者)。
 * 键取行首最长的一段键名字符,其后跳过空白须是冒号;值从冒号后跳过空白处取到行尾,值里有正则 . 不匹配的换行类字符则整行不算。
 */
export function matchFrontmatterLine(line) {
  const s = String(line);
  let end = 0;
  while (end < s.length && isKeyChar(s[end])) end += 1;
  if (end === 0) return null;
  const colon = skipWs(s, end);
  if (s[colon] !== ':') return null;
  const value = s.slice(skipWs(s, colon + 1));
  if (hasLineBreak(value)) return null;
  return { key: s.slice(0, end), value };
}

/** 取 Markdown 开头 --- 之间的 frontmatter 顶层键值(支持引号与 | / > 块);没有或没闭合 → null。不是完整的 YAML 解析器。 */
export function parseFrontmatter(text) {
  let src = typeof text === 'string' ? text : '';
  if (src.startsWith(BOM)) src = src.slice(1);
  const lines = src.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const out = {};
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') return out;
    const kv = matchFrontmatterLine(lines[i]);
    if (!kv) continue;
    let val = kv.value.trim();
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
    out[kv.key] = val;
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

// 下面几个函数按字符线性扫描,结果与注释里的旧正则逐字相同(单测做新旧差分对照)。旧正则里相邻的 \s* / \s+ 与 .* 重叠,
// 匹配失败时回溯是平方级(安全审计建议第 4 条:单行 60KB 要 400 毫秒,插件详情输出上限 2MB),内容来自插件作者。
const WS_RE = /\s/;
const isWs = (ch) => ch !== undefined && WS_RE.test(ch);
const isDigit = (ch) => ch !== undefined && ch >= '0' && ch <= '9';
const isWordChar = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
function skipWs(s, i) {
  let k = i;
  while (k < s.length && isWs(s[k])) k += 1;
  return k;
}
/** 正则里 . 不匹配的字符:\n、\r、U+2028、U+2029。 */
function hasLineBreak(s) {
  for (let k = 0; k < s.length; k += 1) {
    const c = s.charCodeAt(k);
    if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}

/**
 * 去掉行尾「两个以上空白 + 括号说明」,等价于 s.replace(/\s{2,}\([^)]*\)\s*$/, '')。
 * 能匹配的后缀:末个非空白字符是 `)`,它与前一个 `)` 之间有一个前面紧挨至少两个空白的 `(`;取最靠左的这个 `(`,从它前面那段空白的起点截断。
 */
export function stripTrailingNote(text) {
  const s = String(text);
  let last = s.length - 1;
  while (last >= 0 && isWs(s[last])) last -= 1;
  if (last < 0 || s[last] !== ')') return s;
  const prevClose = last > 0 ? s.lastIndexOf(')', last - 1) : -1;
  for (let j = prevClose + 1; j < last; j += 1) {
    if (s[j] !== '(' || j < 2 || !isWs(s[j - 1]) || !isWs(s[j - 2])) continue;
    let i = j - 2;
    while (i > 0 && isWs(s[i - 1])) i -= 1;
    return s.slice(0, i);
  }
  return s;
}

/** 等价于 /^<label>\s*(.*)$/.exec(t)?.[1];不匹配 → null。 */
export function matchField(t, label) {
  if (!t.startsWith(label)) return null;
  const v = t.slice(skipWs(t, label.length));
  return hasLineBreak(v) ? null : v;
}

const INVENTORY_HEAD_RE = /^(Skills|Agents|Hooks|MCP servers|LSP servers)\s+\((\d+)\)/;
/** 等价于 /^(Skills|Agents|Hooks|MCP servers|LSP servers)\s+\((\d+)\)(?:\s+(.*))?$/.exec(t) 的 { key: m[1], rest: m[3] };不匹配 → null。 */
export function matchInventory(t) {
  const m = INVENTORY_HEAD_RE.exec(t);
  if (!m) return null;
  const q = m[0].length;
  if (q === t.length) return { key: m[1], rest: undefined };
  if (!isWs(t[q])) return null;
  const rest = t.slice(skipWs(t, q));
  return hasLineBreak(rest) ? null : { key: m[1], rest };
}

/** 等价于 /^Always-on:\s*(~?\s*[\d][\d,.]*\s*[kKmM]?)\s*tok\b/.exec(t)?.[1];不匹配 → null。 */
export function matchAlwaysOn(t) {
  const label = 'Always-on:';
  if (!t.startsWith(label)) return null;
  let i = skipWs(t, label.length);
  const start = i;
  if (t[i] === '~') i = skipWs(t, i + 1);
  if (!isDigit(t[i])) return null;
  i += 1;
  while (i < t.length && (isDigit(t[i]) || t[i] === ',' || t[i] === '.')) i += 1;
  i = skipWs(t, i);
  if (t[i] === 'k' || t[i] === 'K' || t[i] === 'm' || t[i] === 'M') i += 1;
  const end = i;
  i = skipWs(t, i);
  if (t.slice(i, i + 3) !== 'tok' || isWordChar(t[i + 3])) return null;
  return t.slice(start, end);
}

/** 清单段的列表部分:去掉行尾的说明括号(如 `(harness-only — no model context cost)`),再按逗号切。 */
export function splitItems(rest) {
  const body = stripTrailingNote(String(rest || '')).trim();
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
    const desc = matchField(t, 'Description:');
    if (desc !== null) { res.description = cleanText(desc); continue; }
    const source = matchField(t, 'Source:');
    if (source !== null) { res.source = cleanText(source); continue; }
    if (/^Component inventory\b/i.test(t)) { inventory = true; continue; }
    const inv = matchInventory(t);
    if (inv) { res[INVENTORY.get(inv.key)] = splitItems(inv.rest); continue; }
    const alwaysOn = matchAlwaysOn(t);
    if (alwaysOn !== null) { res.tokens.alwaysOn = parseTokenCount(alwaysOn); continue; }
    if (/^Per-component\b/i.test(t)) { table = true; continue; }
  }
  res.parsed = !!head && inventory && Number.isFinite(res.tokens.alwaysOn);
  return res;
}
