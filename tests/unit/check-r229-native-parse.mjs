// r229:原生列表纯函数(server/services/native-catalog-parse.js)。夹具取自方案 E2、E5、E14 的实测输出。
// 看不见的字符一律用 String.fromCharCode 构造。
// Run: node tests/unit/check-r229-native-parse.mjs
import assert from 'node:assert/strict';
import {
  cleanText, cleanMultiline, isPluginNameOk, pluginDetailsArgs, isMcpPromptCommand, mcpPromptCommandName,
  commandSource, buildCommandList, buildMcpCommandList, parseFrontmatter, agentInfoFromFile, mergeAgentLists,
  parsePluginDetails, NO_DESC, TEXT_MAX,
  stripTrailingNote, splitItems, matchField, matchInventory, matchAlwaysOn, matchFrontmatterLine,
} from '../../server/services/native-catalog-parse.js';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { fail += 1; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const ch = (...codes) => String.fromCharCode(...codes);

// ── 清洗 ──
check('P1 cleanText 去掉 C0 / C1、双向控制与零宽字符,换行制表变空格,首尾空白去掉', () => {
  const dirty = `${ch(0x202e)}ab${ch(0x200b)}c${ch(0x0)}d${ch(0x1b)}e${ch(0x85)}f${ch(0x2066)}g${ch(0x2069)}h${ch(0x200e, 0x200f, 0x061c)}i${ch(0x2060)}j${ch(0xfeff)}k\nl\tm  `;
  assert.equal(cleanText(dirty), 'abcdefghijk l m');
  for (const c of [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200b, 0x200c, 0x200d, 0x7f, 0x9f]) {
    assert.equal(cleanText(`x${ch(c)}y`), 'xy', `码点 ${c.toString(16)} 应被去掉`);
  }
  assert.equal(cleanText(123), '');
  assert.equal(cleanText(null), '');
});
check('P2 cleanText 截到 300 字,不切开代理对;中文与表情原样保留', () => {
  assert.equal(TEXT_MAX, 300);
  assert.equal(Array.from(cleanText('字'.repeat(400))).length, 300);
  const emoji = ch(0xd83d, 0xde00);
  const s = cleanText(emoji.repeat(301));
  assert.equal(Array.from(s).length, 300);
  assert.ok(s.endsWith(emoji));
  assert.equal(cleanText('中文 说明'), '中文 说明');
});
check('P3 cleanMultiline 保留换行,去掉双向控制字符', () => {
  assert.equal(cleanMultiline(`a\n${ch(0x202e)}b\tc${ch(0x1b)}`), 'a\nb\tc');
});

// ── 插件名白名单与参数 ──
check('P4 插件名白名单:选项形态、空名、特殊字符一律不合规', () => {
  for (const bad of ['', '--help', '-x', '-', 'a"b', 'a&b', 'a|b', 'a%b', 'a^b', 'a b', `a${ch(10)}b`, '../x', 'a/b', '.hidden', '_x', 'a@', 'a@-m', 'a@b@c', `a${ch(0x202e)}b`, 'x'.repeat(101), null, undefined, 42]) {
    assert.equal(isPluginNameOk(bad), false, `${JSON.stringify(bad)} 应不合规`);
  }
  for (const good of ['r229plug', 'r229plug@r229mkt', 'cc-plugin-agents-md@builtin', 'R229PLUG', 'a.b_c-d', 'x'.repeat(100), `${'x'.repeat(100)}@${'y'.repeat(100)}`]) {
    assert.equal(isPluginNameOk(good), true, `${good} 应合规`);
  }
});
check('P5 pluginDetailsArgs 带 -- 分隔,名字不合规直接抛错', () => {
  assert.deepEqual(pluginDetailsArgs('r229plug@r229mkt'), ['plugin', 'details', '--', 'r229plug@r229mkt']);
  assert.throws(() => pluginDetailsArgs('--help'));
  assert.throws(() => pluginDetailsArgs('-x'));
});

// ── MCP 提示命令写法(E14)──
check('P6 MCP 提示命令名转换:点与空格换成 _,插件服务器、已是 mcp__ 写法、带斜杠都对', () => {
  assert.equal(mcpPromptCommandName('r229.dot:dot_prompt (MCP)'), 'mcp__r229_dot__dot_prompt');
  assert.equal(mcpPromptCommandName('r229 space:space_prompt (MCP)'), 'mcp__r229_space__space_prompt');
  assert.equal(mcpPromptCommandName('mcp__r229_space__space_prompt'), 'mcp__r229_space__space_prompt');
  assert.equal(mcpPromptCommandName('r229-stdio:ustdio_prompt (MCP)'), 'mcp__r229-stdio__ustdio_prompt');
  assert.equal(mcpPromptCommandName('plugin:r229plug:plug-stdio:plstdio_prompt (MCP)'), 'mcp__plugin_r229plug_plug-stdio__plstdio_prompt');
  assert.equal(mcpPromptCommandName('/r229-http:http_prompt (MCP)'), 'mcp__r229-http__http_prompt');
  assert.equal(mcpPromptCommandName('u-cmd'), null);
  assert.equal(mcpPromptCommandName(':x (MCP)'), null);
  assert.equal(isMcpPromptCommand('r229plug:pl-cmd'), false);
});

// ── 命令来源与列表(E2 实测条目)──
const E2_COMMANDS = [
  { name: 'u-skill', description: 'R229 user skill (user)', argumentHint: '' },
  { name: 'p-skill', description: 'R229 project skill (project)', argumentHint: '' },
  { name: 'p-cmd', description: 'R229 project command (project)', argumentHint: '' },
  { name: 'u-cmd', description: 'R229 user command (user)', argumentHint: '' },
  { name: 'r229plug:pl-cmd', description: '(r229plug) R229 plugin command', argumentHint: '' },
  { name: 'r229plug:pl-skill', description: '(r229plug) R229 plugin skill', argumentHint: '', aliases: ['pl-skill'] },
  { name: 'loop', description: 'Run a prompt or slash command on a recurring interval (e.g. ', argumentHint: '[interval] [prompt]', aliases: ['proactive'], builtin: true },
  { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>', builtin: true },
  { name: 'frontend:deploy', description: 'namespaced project command (project)', argumentHint: '' },
  { name: 'mystery', description: '', argumentHint: '' },
  { name: 'r229-http:http_prompt (MCP)', description: 'sample prompt (http)', argumentHint: '' },
  { name: 'compact', description: 'dup', builtin: true },
];
const PLUGINS = new Set(['r229plug']);
check('P7 commandSource:builtin / user / project / plugin(须已安装)/ mcp / other', () => {
  const src = (c) => commandSource(c, PLUGINS);
  assert.deepEqual(src(E2_COMMANDS[0]), { source: 'user' });
  assert.deepEqual(src(E2_COMMANDS[2]), { source: 'project' });
  assert.deepEqual(src(E2_COMMANDS[4]), { source: 'plugin', plugin: 'r229plug' });
  assert.deepEqual(src(E2_COMMANDS[6]), { source: 'builtin' });
  assert.deepEqual(src(E2_COMMANDS[8]), { source: 'project' }, '带冒号但前缀不是已安装插件 → 不算插件');
  assert.deepEqual(src(E2_COMMANDS[9]), { source: 'other' });
  assert.deepEqual(src(E2_COMMANDS[10]), { source: 'mcp' });
  assert.deepEqual(commandSource(E2_COMMANDS[4], new Set()), { source: 'other' }, '插件未安装 → 推不出');
});
check('P8 buildCommandList:加斜杠、desc 非空、去重、丢掉 MCP 条目、保留参数提示与别名', () => {
  const list = buildCommandList(E2_COMMANDS, PLUGINS);
  const by = Object.fromEntries(list.map((c) => [c.name, c]));
  assert.equal(list.filter((c) => c.name === '/compact').length, 1);
  assert.equal(by['/r229-http:http_prompt (MCP)'], undefined);
  assert.ok(list.every((c) => c.name.startsWith('/') && typeof c.desc === 'string' && c.desc.trim()));
  assert.equal(by['/mystery'].desc, NO_DESC);
  assert.equal(by['/r229plug:pl-skill'].plugin, 'r229plug');
  assert.deepEqual(by['/r229plug:pl-skill'].aliases, ['pl-skill']);
  assert.equal(by['/loop'].argumentHint, '[interval] [prompt]');
  assert.equal('argumentHint' in by['/u-cmd'], false, '空参数提示不出字段');
  assert.equal(list.some((c) => 'type' in c), false, '不再有 type 字段');
});
check('P9 buildMcpCommandList:只要 MCP 条目,名字为可执行写法、source=mcp', () => {
  const list = buildMcpCommandList([
    ...E2_COMMANDS,
    { name: 'r229.dot:dot_prompt (MCP)', description: `sample${ch(0x202e)} prompt`, argumentHint: '' },
    { name: 'mcp__r229_space__space_prompt', description: '', argumentHint: '' },
  ]);
  assert.deepEqual(list.map((c) => c.name), ['/mcp__r229-http__http_prompt', '/mcp__r229_dot__dot_prompt', '/mcp__r229_space__space_prompt']);
  assert.ok(list.every((c) => c.source === 'mcp' && c.desc));
  assert.equal(list[1].desc, 'sample prompt');
});

// ── 子代理 ──
check('P10 parseFrontmatter:引号、块文本、未闭合与没有 frontmatter', () => {
  assert.deepEqual(parseFrontmatter('---\nname: "fm-x"\ndescription: |\n  line one\n  line two\nmodel: haiku\n---\nbody'), { name: 'fm-x', description: 'line one\nline two', model: 'haiku' });
  assert.equal(parseFrontmatter('---\nname: x\nbody without close'), null);
  assert.equal(parseFrontmatter('no frontmatter'), null);
  assert.deepEqual(parseFrontmatter(`${ch(0xfeff)}---\r\nname: bom\r\n---\r\n`), { name: 'bom' });
});
check('P11 agentInfoFromFile:名字取 frontmatter,没有 name 才用文件名;JSON 取 name 字段', () => {
  assert.equal(agentInfoFromFile('file-1.md', '---\nname: fm-named-1\ndescription: d\n---\n').name, 'fm-named-1');
  assert.equal(agentInfoFromFile('plain.md', '---\ndescription: d\n---\n').name, 'plain');
  assert.equal(agentInfoFromFile('broken.md', '---\nname: broken\n').name, 'plain'.replace('plain', 'broken'));
  assert.equal(agentInfoFromFile('j.json', '{"name":"json-agent","description":"jd"}').name, 'json-agent');
  assert.equal(agentInfoFromFile('bad.json', '{oops').name, 'bad');
  assert.equal(agentInfoFromFile(`e${ch(0x202e)}vil.md`, '---\ndescription: x\n---\n').name, 'evil');
});
const NATIVE_AGENTS = [
  { name: 'claude', description: 'Catch-all' }, { name: 'Explore', description: 'Fast read-only search agent' },
  { name: 'p-agent', description: 'R229 project agent' }, { name: 'r229plug:pl-agent', description: 'R229 plugin agent' },
  { name: 'u-agent', description: 'R229 user agent', model: 'haiku' }, { name: 'fm-named', description: 'differs' },
  { name: 'dup', description: 'project wins' },
];
const USER_FILES = [
  { name: 'u-agent', description: 'R229 user agent', model: 'haiku', file: '/h/.claude/agents/u-agent.md', format: 'md', top: true },
  { name: 'fm-named', description: 'differs', file: '/h/.claude/agents/file-x.md', format: 'md', top: true },
  { name: 'broken', description: '', file: '/h/.claude/agents/broken.md', format: 'md', top: true },
  { name: 'dup', description: 'user copy', file: '/h/.claude/agents/dup.md', format: 'md', top: true },
  { name: 'nested', description: '', file: '/h/.claude/agents/sub/nested.md', format: 'md', top: false },
];
const PROJECT_INDEX = new Map([['p-agent', { file: '/w/.claude/agents/p-agent.md' }], ['dup', { file: '/w/.claude/agents/dup.md' }]]);
check('P12 mergeAgentLists:四类来源、frontmatter 名字、只有个人可编辑、未加载与被覆盖的个人文件照样列出', () => {
  const list = mergeAgentLists({ nativeAgents: NATIVE_AGENTS, userFiles: USER_FILES, projectIndex: PROJECT_INDEX, pluginNames: PLUGINS });
  const find = (name, source) => list.find((a) => a.name === name && (!source || a.source === source));
  assert.equal(find('claude').source, 'other');
  assert.equal(find('Explore').source, 'other');
  assert.equal(find('p-agent').source, 'project');
  assert.deepEqual([find('r229plug:pl-agent').source, find('r229plug:pl-agent').plugin], ['plugin', 'r229plug']);
  assert.deepEqual([find('u-agent').source, find('u-agent').loaded, find('u-agent').file, find('u-agent').model], ['user', true, '/h/.claude/agents/u-agent.md', 'haiku']);
  assert.equal(find('fm-named').source, 'user');
  assert.equal(list.some((a) => a.name === 'file-x'), false);
  assert.deepEqual([find('broken').loaded, find('broken').source, find('broken').editable], [false, 'user', true]);
  assert.equal(find('dup', 'project').loaded, true);
  assert.deepEqual([find('dup', 'user').loaded, find('dup', 'user').shadowedBy], [false, 'project']);
  assert.equal(list.some((a) => a.name === 'nested'), false, '没被加载的下层文件不列(界面只能编辑目录下直接的文件)');
  for (const a of list) assert.equal(a.editable, a.source === 'user', `${a.name} editable`);
  for (const a of list.filter((x) => x.source !== 'user')) assert.equal(a.format, 'native');
});
check('P13 mergeAgentLists:原生表没读到 → 只列个人目录文件,loaded:null', () => {
  const list = mergeAgentLists({ nativeAgents: null, userFiles: USER_FILES, projectIndex: PROJECT_INDEX, pluginNames: PLUGINS });
  assert.deepEqual(list.map((a) => `${a.source}:${a.name}:${a.loaded}`), ['user:u-agent:null', 'user:fm-named:null', 'user:broken:null', 'user:dup:null']);
});
check('P13b mergeAgentLists:个人目录子目录里的文件被命令行加载时列为 user、editable=false(只能查看);目录下直接的文件仍可编辑', () => {
  const native = [...NATIVE_AGENTS, { name: 'nested', description: 'R229 nested agent' }];
  const list = mergeAgentLists({ nativeAgents: native, userFiles: USER_FILES, projectIndex: PROJECT_INDEX, pluginNames: PLUGINS });
  const nested = list.filter((a) => a.name === 'nested');
  assert.equal(nested.length, 1, '子目录里的子代理只列一条');
  assert.deepEqual([nested[0].source, nested[0].loaded, nested[0].editable, nested[0].file, nested[0].description],
    ['user', true, false, '/h/.claude/agents/sub/nested.md', 'R229 nested agent']);
  for (const a of list.filter((x) => x.source === 'user' && x.name !== 'nested')) assert.equal(a.editable, true, `${a.name} 直接在个人目录下,应可编辑`);
  const asTop = USER_FILES.map((f) => (f.name === 'nested' ? { ...f, file: '/h/.claude/agents/nested.md', top: true } : f));
  const listTop = mergeAgentLists({ nativeAgents: native, userFiles: asTop, projectIndex: PROJECT_INDEX, pluginNames: PLUGINS });
  assert.equal(listTop.find((a) => a.name === 'nested').editable, true, '同名文件直接放在个人目录下 → 可编辑');
});

// ── 插件详情(E5 实测输出)──
const E5_R229 = `r229plug 0.0.1
  Description: R229 fixture plugin
  Source: r229plug@r229mkt

Component inventory
  Skills (2)  pl-cmd, pl-skill
  Agents (1)  pl-agent
  Hooks (1)  SessionStart  (harness-only — no model context cost)
  MCP servers (1)  plug-stdio  (tool schemas resolved at runtime; not counted)
  LSP servers (0)

Projected token cost
  Always-on:   ~24 tok   added to every session

Per-component (rounded)
  component  always-on  on-invoke
  pl-skill        < 20       < 20
  pl-agent        < 20       < 20
  pl-cmd          < 20       < 20

  On-invoke cost is paid each time a skill or agent fires.
  Token counts are estimates and may differ from actual usage.
`;
const E5_BUILTIN = `cc-plugin-agents-md
  Description: AGENTS.md as project instructions
  Source: cc-plugin-agents-md@builtin

Component inventory
  Skills (0)
  Agents (0)
  Hooks (0)
  MCP servers (0)
  LSP servers (0)

Projected token cost
  Always-on:   ~0 tok   added to every session
`;
check('P14 parsePluginDetails:实测样本逐字段', () => {
  const p = parsePluginDetails(E5_R229);
  assert.deepEqual([p.name, p.version, p.description, p.source], ['r229plug', '0.0.1', 'R229 fixture plugin', 'r229plug@r229mkt']);
  assert.deepEqual(p.skills, ['pl-cmd', 'pl-skill']);
  assert.deepEqual(p.agents, ['pl-agent']);
  assert.deepEqual(p.hooks, ['SessionStart']);
  assert.deepEqual(p.mcpServers, ['plug-stdio']);
  assert.deepEqual(p.lspServers, []);
  assert.equal(p.tokens.alwaysOn, 24);
  assert.deepEqual(p.tokens.perComponent, [
    { name: 'pl-skill', alwaysOn: '< 20', onInvoke: '< 20' },
    { name: 'pl-agent', alwaysOn: '< 20', onInvoke: '< 20' },
    { name: 'pl-cmd', alwaysOn: '< 20', onInvoke: '< 20' },
  ]);
  assert.equal(p.parsed, true);
});
check('P15 parsePluginDetails:内置插件没有版本与分项表;认不出的版式 parsed=false;1.2k 这类数字', () => {
  const b = parsePluginDetails(E5_BUILTIN);
  assert.deepEqual([b.name, b.version, b.tokens.alwaysOn, b.tokens.perComponent.length, b.parsed], ['cc-plugin-agents-md', null, 0, 0, true]);
  const g = parsePluginDetails('Usage: something else entirely\n');
  assert.deepEqual([g.parsed, g.tokens.alwaysOn], [false, null]);
  assert.equal(parsePluginDetails(E5_R229.replace('~24 tok', '~1.2k tok')).tokens.alwaysOn, 1200);
  assert.equal(parsePluginDetails('').parsed, false);
});

// ── 插件详情逐行解析的线性实现:与旧正则差分对照 + 长行耗时(安全审计建议第 4 条)──
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rnd, arr) => arr[Math.floor(rnd() * arr.length)];
const genFrom = (rnd, prefixes, tokens, maxParts) => {
  let s = pick(rnd, prefixes);
  const parts = Math.floor(rnd() * (maxParts + 1));
  for (let k = 0; k < parts; k += 1) s += pick(rnd, tokens);
  return s;
};
const TAB = ch(9), LF = ch(10), CR = ch(13), NBSP = ch(0xa0), LS = ch(0x2028), PS = ch(0x2029);
const OLD_NOTE_RE = /\s{2,}\([^)]*\)\s*$/;
const oldSplitItems = (rest) => {
  const body = String(rest || '').replace(OLD_NOTE_RE, '').trim();
  if (!body) return [];
  return body.split(',').map((s) => cleanText(s)).filter(Boolean);
};
check('P16 stripTrailingNote / splitItems 与旧正则 /\\s{2,}\\([^)]*\\)\\s*$/ 逐字相同:手写边界串 + 固定种子随机短串 5000 条', () => {
  const hand = [
    '', ' ', '  ', ')', '()', '  ()', '  ( )', ' ()', 'a  ()', 'a  (b)', 'a  (b) ', 'a  (b)  ', 'a  (b)x', 'a  (b) x', 'a  (b))',
    'a  ((b)', 'a  (b)  (c)', 'a  (b  (c)', 'a (b)  (c)', '  (  (  (', '  (  (  ()', '   (a)', 'a   (a)   ', ')  (a)', 'a)  (b)',
    '(  (b)', 'a,  (b)', ',  (,)', 'pl-cmd, pl-skill', 'SessionStart  (harness-only - no model context cost)',
    'plug-stdio  (tool schemas resolved at runtime; not counted)', `x${TAB}${TAB}(y)`, `x${NBSP} (y)`, `x${LF}${CR}(y)${LF}`,
    `x  (y${LS})${LS}`, `x ${PS}(y)`, `a${TAB} (b)${TAB}`,
  ];
  for (const s of hand) {
    assert.equal(stripTrailingNote(s), s.replace(OLD_NOTE_RE, ''), JSON.stringify(s));
    assert.deepEqual(splitItems(s), oldSplitItems(s), JSON.stringify(s));
  }
  const rnd = mulberry32(229);
  const alphabet = [' ', TAB, '(', ')', ',', 'a', 'b'];
  // 前一半逐字符随机;后一半用同一批字符拼成的片段,让能去掉说明括号的串多一些。长度都不超过 40
  const chunks = [...alphabet, '  (', `${TAB} (`, '  ', ') ', 'a, b', '  ((', '))', '  (a)', `${TAB}${TAB}(b) `];
  let stripped = 0;
  for (let n = 0; n < 5000; n += 1) {
    let s = '';
    if (n < 2500) {
      const len = Math.floor(rnd() * 41);
      for (let k = 0; k < len; k += 1) s += pick(rnd, alphabet);
    } else {
      s = genFrom(rnd, [''], chunks, 14).slice(0, 40);
    }
    const want = s.replace(OLD_NOTE_RE, '');
    if (want !== s) stripped += 1;
    assert.equal(stripTrailingNote(s), want, JSON.stringify(s));
    assert.deepEqual(splitItems(s), oldSplitItems(s), JSON.stringify(s));
  }
  assert.ok(stripped >= 200, `随机串里能去掉说明括号的只有 ${stripped} 条`);
  assert.deepEqual([splitItems(undefined), splitItems(null), splitItems('')], [[], [], []]);
});
check('P17 Description / Source / 清单段 / Always-on 的线性实现与旧正则逐字相同:固定种子随机串各 3000 条', () => {
  const rnd = mulberry32(2291);
  const ws = [' ', '  ', TAB, NBSP, CR, LS, PS, LF];
  const OLD_DESC = /^Description:\s*(.*)$/;
  const OLD_SRC = /^Source:\s*(.*)$/;
  const OLD_INV = /^(Skills|Agents|Hooks|MCP servers|LSP servers)\s+\((\d+)\)(?:\s+(.*))?$/;
  const OLD_AO = /^Always-on:\s*(~?\s*[\d][\d,.]*\s*[kKmM]?)\s*tok\b/;
  const hits = { desc: 0, src: 0, inv: 0, ao: 0 };
  for (let n = 0; n < 3000; n += 1) {
    const f = genFrom(rnd, ['Description:', 'Source:', 'Description', 'Source :', ''], [...ws, 'a', 'b c', ':', '(', ')'], 8);
    const md = OLD_DESC.exec(f);
    const ms = OLD_SRC.exec(f);
    assert.equal(matchField(f, 'Description:'), md ? md[1] : null, JSON.stringify(f));
    assert.equal(matchField(f, 'Source:'), ms ? ms[1] : null, JSON.stringify(f));
    if (md) hits.desc += 1;
    if (ms) hits.src += 1;
    const v = pick(rnd, ['Skills', 'Agents', 'Hooks', 'MCP servers', 'LSP servers', 'Skill', 'MCP  servers', ''])
      + pick(rnd, [' ', '  ', TAB, NBSP, '', CR]) + pick(rnd, ['(2)', '(12)', '(x)', '(2', '2)', '()'])
      + genFrom(rnd, [''], [...ws, '(', ')', '(2)', '2', 'a', ',', ' (x)', 'b, c'], 6);
    const mi = OLD_INV.exec(v);
    assert.deepEqual(matchInventory(v), mi ? { key: mi[1], rest: mi[3] } : null, JSON.stringify(v));
    if (mi) hits.inv += 1;
    const aws = [' ', '  ', TAB, '', CR, NBSP];
    const a = pick(rnd, ['Always-on:', 'Always-on:', 'Always-on', 'always-on:', ''])
      + pick(rnd, aws) + pick(rnd, ['~', '', '~ ', 'x']) + pick(rnd, aws) + pick(rnd, ['1', '24', '1.2', '1,000', '', '.5', 'x'])
      + pick(rnd, aws) + pick(rnd, ['k', 'M', '', 'q']) + pick(rnd, aws) + pick(rnd, ['tok', 'tok', 'tokx', 'to', 'tok_', 'tok-', 'tok ', ''])
      + genFrom(rnd, [''], [' ', 'x', '1', 'tok', CR, '-'], 3);
    const ma = OLD_AO.exec(a);
    assert.equal(matchAlwaysOn(a), ma ? ma[1] : null, JSON.stringify(a));
    if (ma) hits.ao += 1;
  }
  assert.ok(Object.values(hits).every((c) => c >= 100), `旧正则命中条数偏少:${JSON.stringify(hits)}`);
});
check('P18 长行耗时:60KB 与 200KB 的单行(全是空白、"  (" 反复、长括号没有右括号)splitItems 单次都在 50 毫秒内;其余逐行解析同样', () => {
  const time = (fn) => { const t0 = performance.now(); fn(); return performance.now() - t0; };
  splitItems('a  (b)');
  parsePluginDetails('p 1\nDescription: x\n');
  for (const size of [60 * 1024, 200 * 1024]) {
    const lines = {
      全是空白: ' '.repeat(size),
      '全是空白(混制表)': `${' '.repeat(size / 2)}${TAB.repeat(size / 2)}x`,
      '"  (" 反复': '  ('.repeat(Math.ceil(size / 3)),
      '"  (" 反复 + 右括号': `${'  ('.repeat(Math.ceil(size / 3))})`,
      长括号没有右括号: `a  (${'b'.repeat(size)}`,
    };
    for (const [label, s] of Object.entries(lines)) {
      const ms = time(() => splitItems(s));
      assert.ok(ms < 50, `splitItems ${label} ${size}: ${ms.toFixed(1)}ms`);
    }
    const sp = ' '.repeat(size);
    for (const t of [`Description:${sp}x${CR}y`, `Source:${sp}x${LS}y`, `Skills (2)${sp}x${CR}y`, `Always-on:${sp}x`, `Always-on: 1${sp}x`]) {
      const ms = time(() => parsePluginDetails(`p 1\n${t}\n`));
      assert.ok(ms < 50, `${t.slice(0, 12)} ${size}: ${ms.toFixed(1)}ms`);
    }
  }
});

// ── 子代理 frontmatter 逐行「键: 值」的线性实现:与旧正则差分对照 + 长行耗时(与修复三同类)──
const OLD_FM_LINE_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
const oldFmLine = (s) => { const m = OLD_FM_LINE_RE.exec(s); return m ? { key: m[1], value: m[2] } : null; };
// 改动前的 parseFrontmatter 原样(逐行匹配用旧正则),整段文本做差分
function oldParseFrontmatter(text) {
  let src = typeof text === 'string' ? text : '';
  if (src.startsWith(ch(0xfeff))) src = src.slice(1);
  const lines = src.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  const out = {};
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') return out;
    const m = OLD_FM_LINE_RE.exec(lines[i]);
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
check('P19 matchFrontmatterLine 与旧正则 /^([A-Za-z0-9_-]+)\\s*:\\s*(.*)$/ 逐字相同:手写边界串 + 固定种子随机短串 6000 条;整段 parseFrontmatter 与改动前差分 1000 段', () => {
  const hand = [
    '', ':', ' :', 'a', 'a:', 'a :', 'a: ', 'a:b', 'a: b', 'a :b', 'a  :  b  ', '-:x', '_:x', '9:x', 'a-b_c9: v', 'a b: v', ' a: v',
    `${TAB}a: v`, `a${TAB}:${TAB}v`, 'a::b', 'a: :b', 'a:b:c', 'a.b: v', `a:${CR}`, `a: x${CR}`, `a: x${CR}y`, `a${CR}: x`, `a${LS}: x`,
    `a:${LS}x`, `a: x${PS}`, `a:${PS}`, `a:${NBSP}x`, `a${NBSP}:x`, `a: ${NBSP}`, 'a: "q"', "a: 'q'", 'a: |', 'a: >-', `a:${' '.repeat(5)}x${CR}`,
  ];
  for (const s of hand) assert.deepEqual(matchFrontmatterLine(s), oldFmLine(s), JSON.stringify(s));
  const rnd = mulberry32(22919);
  const alphabet = ['a', 'Z', '0', '9', '_', '-', ' ', TAB, ':', 'x', '"', '|', CR, LS, PS, NBSP, '.'];
  const chunks = ['name', 'description', 'a-b', ':', ' :', ': ', '  ', TAB, 'v', ' x', CR, LS, NBSP, '"q"', '|', '>'];
  // 前 2000 条逐字符随机;中间 2000 条用片段拼;后 2000 条按「键 + 空白 + 冒号 + 空白 + 值」拼,让能匹配的串多一些
  const keys = ['a', 'name', 'a-b_9', '-', 'Z0', 'a b', ''];
  const wsPieces = ['', ' ', '  ', TAB, NBSP, CR, LS, ` ${TAB} `];
  const valueChunks = ['v', ' x', 'a: b', '"q"', "'q'", '|', '>-', '  ', TAB, NBSP, CR, LS, PS, ':'];
  let hits = 0;
  for (let n = 0; n < 6000; n += 1) {
    let s = '';
    if (n < 2000) {
      const len = Math.floor(rnd() * 25);
      for (let k = 0; k < len; k += 1) s += pick(rnd, alphabet);
    } else if (n < 4000) {
      s = genFrom(rnd, ['', 'a', 'name', 'a b', ' '], chunks, 7);
    } else {
      s = pick(rnd, keys) + pick(rnd, wsPieces) + pick(rnd, [':', ':', '', ';']) + pick(rnd, wsPieces) + genFrom(rnd, [''], valueChunks, 4);
    }
    const want = oldFmLine(s);
    if (want) hits += 1;
    assert.deepEqual(matchFrontmatterLine(s), want, JSON.stringify(s));
  }
  assert.ok(hits >= 600, `随机串里旧正则命中的只有 ${hits} 条`);
  const lineChunks = [...chunks, 'model: haiku', 'description: |', '  more', '', '---'];
  let nonEmpty = 0;
  for (let n = 0; n < 1000; n += 1) {
    const body = [];
    const count = 1 + Math.floor(rnd() * 6);
    for (let k = 0; k < count; k += 1) body.push(genFrom(rnd, ['', 'a', 'name', ' ', 'k:'], lineChunks, 4));
    const doc = `---${LF}${body.join(pick(rnd, [LF, `${CR}${LF}`]))}${LF}---${LF}body`;
    const want = oldParseFrontmatter(doc);
    if (want && Object.keys(want).length) nonEmpty += 1;
    assert.deepEqual(parseFrontmatter(doc), want, JSON.stringify(doc));
  }
  assert.ok(nonEmpty >= 200, `整段差分里取到键的只有 ${nonEmpty} 段`);
});
check('P20 frontmatter 长行耗时:64KB 与 200KB 的单行(全是键名字符没有冒号、全是空白、冒号前后大段空白)parseFrontmatter 单次都在 50 毫秒内', () => {
  const time = (fn) => { const t0 = performance.now(); fn(); return performance.now() - t0; };
  parseFrontmatter(`---${LF}a: b${LF}---${LF}`);
  for (const size of [64 * 1024, 200 * 1024]) {
    const half = ' '.repeat(size / 2);
    const lines = {
      全是键名字符没有冒号: 'a'.repeat(size),
      '全是键名字符没有冒号(混连字符、下划线、数字)': `${'a-_9'.repeat(size / 4)} x`,
      全是空白: ' '.repeat(size),
      '全是空白(混制表)': `${half}${TAB.repeat(size / 2)}`,
      '冒号前后大段空白,值里有 CR': `a${half}:${half}x${CR}y`,
      '冒号前后大段空白,值里有 U+2028': `a${half}:${half}x${LS}y`,
      '冒号前后大段空白,正常值': `a${half}:${half}x`,
      '冒号后大段空白再接长值,末尾 CR': `a:${half}${'x '.repeat(size / 4)}${CR}`,
    };
    for (const [label, line] of Object.entries(lines)) {
      const doc = `---${LF}${line}${LF}---${LF}`;
      const ms = time(() => parseFrontmatter(doc));
      assert.ok(ms < 50, `parseFrontmatter ${label} ${size}: ${ms.toFixed(1)}ms`);
    }
  }
});

console.log(`check-r229-native-parse: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
