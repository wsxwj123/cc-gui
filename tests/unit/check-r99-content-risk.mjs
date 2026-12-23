#!/usr/bin/env node
// r99:DeepSeek「API Error: 400 Content Exists Risk」的识别提示 + 一键回退重发。
//
// 本文件是【黑盒验收测试】:只依据 .devflow/INTERFACE-r99.md 的对外契约写,
// 不看 client/src/utils/contentRisk.js 与 App.jsx 的实现正文。三部分:
//   A. 纯函数契约(classifyUpstreamRefusal / lastUserIndex / locateRiskAnchor /
//      RISK_CONTINUE_PROMPT):真 import 真跑,含正例、反例、边界、不变式。
//   B. 源码锁(JSX 进不了 node,只能读文件做结构断言),逐条抄 INTERFACE §4。
//   C. 零 diff 与既有测试回归(server/** 与 tests/acceptance/** 一行不许改)。
//
// 断言名带 INTERFACE 编号(B*/R*/M*/§*),红了能直接对回契约表。
// 纯函数部分用【动态 import + 逐条 try/catch】:静态 import 一个还不存在的导出会在
// ESM 链接阶段整体抛错,改前看不出到底缺哪几件。
//
// Run: node tests/unit/check-r99-content-risk.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => { try { return readFileSync(join(root, p), 'utf8'); } catch { return ''; } };
const count = (s, re) => (s.match(re) || []).length;
// grep -o '<literal>' | wc -l 的等价口径(INTERFACE §4.3 机械口径,不受正则转义影响)
const countF = (s, lit) => s.split(lit).length - 1;

let PASS = 0;
let FAILS = 0;
const failed = [];
function check(name, fn) {
  try {
    fn();
    PASS++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    FAILS++;
    failed.push(name);
    const msg = String((e && e.message) || e).split('\n').slice(0, 4).join('\n      ');
    console.log(`  ✗ ${name}\n      ${msg}`);
  }
}

// ══════════════════════════════════════════════════════════════════════════
// A. 纯函数契约(INTERFACE §1)client/src/utils/contentRisk.js
// ══════════════════════════════════════════════════════════════════════════
console.log('\n[A] 纯函数契约 client/src/utils/contentRisk.js');

let MOD = null;
let MODERR = '';
try {
  MOD = await import('../../client/src/utils/contentRisk.js');
} catch (e) {
  MODERR = String((e && e.message) || e);
}
check('R1 contentRisk.js 可被 node 直接 import(零依赖、不碰 window/document)', () => {
  assert.ok(MOD, `import 失败:${MODERR}`);
});

const classify = MOD?.classifyUpstreamRefusal;
const lastUserIndex = MOD?.lastUserIndex;
const locateRiskAnchor = MOD?.locateRiskAnchor;
const PROMPT = MOD?.RISK_CONTINUE_PROMPT;

// ── §1.1 classifyUpstreamRefusal ───────────────────────────────────────
check('§1.1 classifyUpstreamRefusal 已导出且是函数', () => {
  assert.equal(typeof classify, 'function');
});
check("R2 正例:'API Error: 400 Content Exists Risk' → { kind:'content-risk', vendor:'deepseek' }", () => {
  assert.deepEqual(classify('API Error: 400 Content Exists Risk'), { kind: 'content-risk', vendor: 'deepseek' });
});
check("§1.1 正例:裸文案 'Content Exists Risk'(无 API Error 前缀)", () => {
  assert.deepEqual(classify('Content Exists Risk'), { kind: 'content-risk', vendor: 'deepseek' });
});
check("M2 正例:全小写 'content exists risk'(正则须带 i 标志)", () => {
  assert.deepEqual(classify('content exists risk'), { kind: 'content-risk', vendor: 'deepseek' });
});
check("M2 正例:全大写 'CONTENT EXISTS RISK'", () => {
  assert.deepEqual(classify('CONTENT EXISTS RISK'), { kind: 'content-risk', vendor: 'deepseek' });
});
check('§1.1 正例:JSON 错误体内嵌形态(message 字段里)', () => {
  const s = 'API Error: 400 {"error":{"message":"Content Exists Risk","type":"invalid_request_error"}}';
  assert.deepEqual(classify(s), { kind: 'content-risk', vendor: 'deepseek' });
});
check('M3 正例:词间多空白 / 制表符(正则不许写死单个空格)', () => {
  assert.deepEqual(classify('API Error: 429 Content  Exists\tRisk'), { kind: 'content-risk', vendor: 'deepseek' });
});
check('§1.1 不变式:命中时 kind==="content-risk" 且 vendor 是非空字符串', () => {
  const r = classify('Content Exists Risk');
  assert.equal(r.kind, 'content-risk');
  assert.equal(typeof r.vendor, 'string');
  assert.ok(r.vendor.length > 0, 'vendor 不许是空串');
});
check('§1.1 反例:空与非字符串入参一律 null 且不抛错', () => {
  for (const v of ['', null, undefined, 0, {}, []]) {
    assert.strictEqual(classify(v), null, `入参 ${JSON.stringify(v) ?? String(v)} 应得 null`);
  }
});
check("M1 反例:普通 400 'API Error: 400 Bad Request' → null", () => {
  assert.strictEqual(classify('API Error: 400 Bad Request'), null);
});
check("M1 反例:限流 'API Error: 429 Too Many Requests' → null", () => {
  assert.strictEqual(classify('API Error: 429 Too Many Requests'), null);
});
check("B16 反例:401 鉴权 → null(必须继续走 errorAction:'provider')", () => {
  assert.strictEqual(classify('API Error: 401 Unauthorized'), null);
});
check('B17 反例:超窗 prompt is too long → null(必须继续走超窗横幅)', () => {
  assert.strictEqual(classify('API Error: 400 prompt is too long: 131072 tokens > 65536 maximum'), null);
});
check("B18 反例:官方空内容块 400 → null(必须继续走 repair-official)", () => {
  assert.strictEqual(classify('API Error: 400 messages.5.content.0: text content blocks must be non-empty'), null);
});
check('§1.1 反例:thinking 签名错误 → null(继续走自动剥离)', () => {
  assert.strictEqual(classify('400 Invalid signature in thinking block'), null);
});
check('§1.1 反例:会话失效 No conversation found → null', () => {
  assert.strictEqual(classify('No conversation found with session ID: abc'), null);
});
check('M1 反例:含 content/risk/exists 三词但不成短语的句子 → null', () => {
  assert.strictEqual(classify('The content of this risk assessment exists in the report'), null);
});
check('M4 反例:本轮未证实的四家厂商疑似文案一个都不许命中', () => {
  const unproven = [
    ['GLM', '系统检测到输入或生成内容可能包含不安全或敏感内容'],
    ['Kimi', 'The request was rejected because it was considered high risk'],
    ['通义', 'DataInspectionFailed'],
    ['Azure/OpenAI', 'content_filter'],
  ];
  for (const [who, s] of unproven) {
    assert.strictEqual(classify(s), null, `${who} 文案本轮未证实(PLAN §5.2),必须不命中:${s}`);
  }
});

// ── §1.2 lastUserIndex ────────────────────────────────────────────────
const U = (uuid, text) => ({ type: 'user', uuid, text, timestamp: '2026-09-03T00:00:00.000Z' });
const TC = (id, name, input, result) => ({ id, name, input, result, category: 'x' });
const T = (uuid, toolCalls) => ({ type: 'turn', uuid, text: [], thinking: [], toolCalls, blocks: [] });
const base = () => [
  U('u1', '读一下配置'),
  T('t1', [TC('toolA', 'Read', { file_path: '/a' }, 'ok-a'),
    TC('toolB', 'Bash', { command: "sed -n '355,412p' clash.yaml" }, '节点名…')]),
];

check('§1.2 lastUserIndex 已导出且是函数', () => {
  assert.equal(typeof lastUserIndex, 'function');
});
check('§1.2 非数组入参(null/undefined/字符串/对象/空数组)→ -1', () => {
  for (const v of [null, undefined, 'x', {}, []]) {
    assert.strictEqual(lastUserIndex(v), -1, `入参 ${String(v)}`);
  }
});
check('§1.2 只有 turn、没有用户消息 → -1', () => {
  assert.strictEqual(lastUserIndex([T('t1', []), T('t2', [])]), -1);
});
check('M9 [U,T,U,T] → 2(取最后一条用户消息,不是第一条)', () => {
  assert.strictEqual(lastUserIndex([U('u1', 'a'), T('t1', []), U('u2', 'b'), T('t2', [])]), 2);
});
check('§1.2 数组里混有 null / 非对象:跳过且不抛错', () => {
  assert.strictEqual(lastUserIndex([null, U('u1', 'a'), 'x', 7, undefined]), 1);
});
check("M10 用户消息 text 为 '' / 纯空白 → 跳过(不算有效用户消息)", () => {
  assert.strictEqual(lastUserIndex([U('u1', 'a'), U('u2', ''), U('u3', '   \n ')]), 0);
});
check('§1.2 用户消息 text 非字符串(undefined / 数组)→ 跳过', () => {
  assert.strictEqual(lastUserIndex([U('u1', 'a'), U('u2', undefined), U('u3', ['x'])]), 0);
});
check("§1.2 type 为 compact / goal / denial 的条目 → 跳过", () => {
  const arr = [U('u1', 'a'), { type: 'compact', uuid: 'c1', text: 'x' },
    { type: 'goal', uuid: 'g1', text: 'y' }, { type: 'denial', uuid: 'd1', text: 'z' }];
  assert.strictEqual(lastUserIndex(arr), 0);
});
check('§1.2 全是被跳过的条目 → -1', () => {
  assert.strictEqual(lastUserIndex([{ type: 'compact' }, { type: 'goal' }, U('u1', '  ')]), -1);
});

// ── §1.3 locateRiskAnchor ─────────────────────────────────────────────
check('§1.3 locateRiskAnchor 已导出且是函数', () => {
  assert.equal(typeof locateRiskAnchor, 'function');
});
check('§1.3 非法入参(null/undefined/字符串/空数组)→ null', () => {
  for (const v of [null, undefined, 'x', []]) {
    assert.strictEqual(locateRiskAnchor(v), null, `入参 ${String(v)}`);
  }
});
check('§1.3 只有用户消息、无 turn → null', () => {
  assert.strictEqual(locateRiskAnchor([U('u1', 'a'), U('u2', 'b')]), null);
});
check('§1.3 turn 的 toolCalls 为 [] / 缺字段 / 非数组 → null', () => {
  assert.strictEqual(locateRiskAnchor([U('u1', 'a'), T('t1', [])]), null, 'toolCalls=[]');
  assert.strictEqual(locateRiskAnchor([U('u1', 'a'), { type: 'turn', uuid: 't1' }]), null, '缺 toolCalls');
  assert.strictEqual(locateRiskAnchor([U('u1', 'a'), T('t1', 'nope')]), null, 'toolCalls 非数组');
});
check('M6 所有 toolCall 的 result == null(工具悬挂未回)→ null', () => {
  const m = [U('u1', 'a'), T('t1', [TC('toolA', 'Read', {}, null), TC('toolB', 'Bash', {}, undefined)])];
  assert.strictEqual(locateRiskAnchor(m), null);
});
check('R3 base fixture → turnIndex/turnUuid/toolUseId/toolName/carryText 逐字段相等', () => {
  const a = locateRiskAnchor(base());
  assert.ok(a, '不该是 null');
  assert.strictEqual(a.turnIndex, 1);
  assert.strictEqual(a.turnUuid, 't1');
  assert.strictEqual(a.toolUseId, 'toolB');
  assert.strictEqual(a.toolName, 'Bash');
  assert.strictEqual(a.carryText, '');
});
check('§1.3 base fixture 的 toolInput 与传入对象 deepEqual', () => {
  const a = locateRiskAnchor(base());
  assert.deepEqual(a.toolInput, { command: "sed -n '355,412p' clash.yaml" });
});
check('M5 同 turn 内多个有 result 的工具:取最后一个(toolB 而非 toolA)', () => {
  assert.strictEqual(locateRiskAnchor(base()).toolUseId, 'toolB');
});
check('M6 跳过悬挂工具:toolB.result=null 时锚点回落到 toolA', () => {
  const m = base();
  m[1].toolCalls[1].result = null;
  assert.strictEqual(locateRiskAnchor(m).toolUseId, 'toolA');
});
check('§1.3 其后有空 toolCalls 的 turn:锚点仍是 t1(空 turn 不作锚点)', () => {
  const a = locateRiskAnchor([...base(), T('t2', [])]);
  assert.strictEqual(a.turnUuid, 't1');
  assert.strictEqual(a.toolUseId, 'toolB');
});
check("M7 锚点在最后、其后无用户消息 → carryText === ''", () => {
  const m = [...base(), U('u2', '再看看'), T('t2', [TC('toolC', 'Read', {}, 'ok')])];
  const a = locateRiskAnchor(m);
  assert.strictEqual(a.turnUuid, 't2');
  assert.strictEqual(a.toolUseId, 'toolC');
  assert.strictEqual(a.carryText, '', 'carryText 只取锚点之后的用户消息,不许从全历史取');
});
check("R4 锚点之后有两条用户消息 → carryText 取最后一条('还是不行')", () => {
  const a = locateRiskAnchor([...base(), U('u2', '继续'), U('u3', '还是不行')]);
  assert.strictEqual(a.turnUuid, 't1');
  assert.strictEqual(a.toolUseId, 'toolB');
  assert.strictEqual(a.carryText, '还是不行');
});
check("§1.3 锚点之后一条用户消息 → carryText === '继续'", () => {
  assert.strictEqual(locateRiskAnchor([...base(), U('u2', '继续')]).carryText, '继续');
});
check('§1.3 toolCall 缺 id 或缺 name:该项不作锚点', () => {
  const m = [U('u1', 'a'), T('t1', [TC('toolA', 'Read', {}, 'ok'),
    { name: 'Bash', input: {}, result: 'r' }, { id: 'toolX', input: {}, result: 'r' }])];
  assert.strictEqual(locateRiskAnchor(m).toolUseId, 'toolA');
});
check('§1.3 toolCall 全部缺 id/name → null', () => {
  const m = [U('u1', 'a'), T('t1', [{ input: {}, result: 'r' }, { name: 'Bash', result: 'r' }])];
  assert.strictEqual(locateRiskAnchor(m), null);
});
check('M8 不变式:carryText 永远是字符串(不许 undefined / null)', () => {
  for (const m of [base(), [...base(), U('u2', '继续')], [...base(), T('t2', [])]]) {
    const a = locateRiskAnchor(m);
    assert.strictEqual(typeof a?.carryText, 'string');
  }
});
check('§1.3 不变式:m[anchor.turnIndex].uuid === anchor.turnUuid', () => {
  for (const m of [base(), [...base(), U('u2', '继续'), T('t2', [TC('toolC', 'Read', {}, 'ok')])]]) {
    const a = locateRiskAnchor(m);
    assert.ok(a, '不该是 null');
    assert.strictEqual(m[a.turnIndex]?.uuid, a.turnUuid, 'turnIndex 必须真指向 turnUuid 那条');
  }
});
check('§1.3 数组里混有 null / 非对象:跳过且不抛错', () => {
  const a = locateRiskAnchor([null, ...base(), 'x', 7, undefined]);
  assert.strictEqual(a.toolUseId, 'toolB');
});

// ── §1.4 RISK_CONTINUE_PROMPT ─────────────────────────────────────────
check('§1.4 RISK_CONTINUE_PROMPT 是长度 > 20 的字符串', () => {
  assert.equal(typeof PROMPT, 'string');
  assert.ok(PROMPT.length > 20, `实得长度 ${PROMPT?.length}`);
});
check('§1.4 续跑指令含「不要重新执行」与「不要重新读取」(禁止复读污染源)', () => {
  assert.match(PROMPT, /不要重新执行/);
  assert.match(PROMPT, /不要重新读取/);
});
check('M16 续跑指令不含「请重新执行」(那是工具重做原文案,复用会死循环)', () => {
  assert.doesNotMatch(PROMPT, /请重新执行/);
});

// ══════════════════════════════════════════════════════════════════════════
// B. 源码锁(INTERFACE §4)—— JSX 进不了 node,只能读文件做结构断言
// ══════════════════════════════════════════════════════════════════════════
const C = read('client/src/utils/contentRisk.js');
const A = read('client/src/App.jsx');
// r176:代码搬家,页面行为不变 —— 报错分支里的三条判据(及优先级)搬进 utils/apiErrorActions.js,
// 渲染段里的三块动作界面(provider / repair-official / content-risk)搬进 components/ApiErrorActions.jsx。
// 下面凡是原来对 App.jsx 报错分支 / 渲染段做的源码文字断言,都改指到这两个文件;App.jsx 只剩接线,另行钉住。
const AE = read('client/src/utils/apiErrorActions.js');
const AC = read('client/src/components/ApiErrorActions.jsx');

// 「同块」口径:从标记起,到下一处 2 空格缩进的组件级 const/function/useEffect/return 为止
// (useCallback 体内一律 ≥4 空格缩进),上限 6000 字符。红了先看是不是块切歪了。
function blockOf(src, marker, max = 6000) {
  const i = src.indexOf(marker);
  if (i < 0) return '';
  const rest = src.slice(i + marker.length);
  const j = rest.search(/\n {2}(?:const|function|useEffect|return)\b/);
  const end = j < 0 ? Math.min(rest.length, max) : Math.min(j, max);
  return marker + rest.slice(0, end);
}

console.log('\n[B] 源码锁 §4.1 client/src/utils/contentRisk.js');
check('§4.1 contentRisk.js 可读且非空', () => assert.ok(C.length > 0, '文件读不到或为空'));
check('§4.1 四个导出的声明形态逐字存在', () => {
  for (const re of [/export function classifyUpstreamRefusal/, /export function lastUserIndex/,
    /export function locateRiskAnchor/, /export const RISK_CONTINUE_PROMPT/]) {
    assert.match(C, re);
  }
});
check('§4.1 形态表是数组:REFUSAL_PATTERNS = [', () => {
  assert.match(C, /REFUSAL_PATTERNS\s*=\s*\[/);
});
check('M4 count(C, /vendor:/g) === 1(本轮只收录 DeepSeek 一条)', () => {
  assert.strictEqual(count(C, /vendor:/g), 1, '多于 1 条 = 混进了未证实厂商文案');
});
check('§4.1 存在 content…exists…risk 语义的正则', () => {
  assert.ok(/content[^\n]*exists[^\n]*risk/i.test(C));
});
check('§4.1 零 import(纯函数模块,node 能直接跑)', () => {
  assert.strictEqual(count(C, /^import /gm), 0);
});
check('§4.1 不引用浏览器全局:window / document / fetch / localStorage 各 0 次', () => {
  for (const [name, re] of [['window', /\bwindow\b/g], ['document', /\bdocument\b/g],
    ['fetch', /\bfetch\b/g], ['localStorage', /\blocalStorage\b/g]]) {
    assert.strictEqual(count(C, re), 0, `发现 ${name}`);
  }
});
check('M4 反向源码锁:未证实文案字符串一个都不许进 contentRisk.js', () => {
  assert.strictEqual(count(C, /1301|content_filter|DataInspectionFailed|high risk/g), 0);
});
check('M4 反向源码锁:未证实文案也不许出现在 App.jsx', () => {
  assert.strictEqual(count(A, /1301|content_filter|DataInspectionFailed|high risk/g), 0);
});

console.log('\n[B] 源码锁 §4.2 client/src/App.jsx —— 新增部分');
check('§4.2 App.jsx 可读且非空', () => assert.ok(A.length > 0, '文件读不到或为空'));
check("§4.2 从 './utils/contentRisk.js' import 且含三个函数名", () => {
  // r176:classifyUpstreamRefusal 随判据搬进 utils/apiErrorActions.js(同目录,写 './contentRisk.js');
  // App.jsx 仍从 './utils/contentRisk.js' import 另两个,并从 apiErrorActions.js 取 deriveApiErrorUi。
  assert.ok(AE.length > 0, '读不到 client/src/utils/apiErrorActions.js');
  const m = A.match(/import\s*\{([\s\S]*?)\}\s*from\s*'\.\/utils\/contentRisk\.js'/);
  assert.ok(m, "找不到 from './utils/contentRisk.js' 的 import");
  for (const n of ['lastUserIndex', 'locateRiskAnchor']) {
    assert.ok(m[1].includes(n), `App.jsx import 名单缺 ${n}`);
  }
  const me = AE.match(/import\s*\{([\s\S]*?)\}\s*from\s*'\.\/contentRisk\.js'/);
  assert.ok(me, "apiErrorActions.js 找不到 from './contentRisk.js' 的 import");
  assert.ok(me[1].includes('classifyUpstreamRefusal'), 'apiErrorActions.js import 名单缺 classifyUpstreamRefusal');
  assert.match(A, /import \{[^}]*\bderiveApiErrorUi\b[^}]*\} from '\.\/utils\/apiErrorActions\.js'/,
    'App.jsx 必须从 apiErrorActions.js 取 deriveApiErrorUi(否则判据没人调用)');
});
check('§4.2 打标点:const risk = classifyUpstreamRefusal(msg)', () => {
  // 判据在 apiErrorActions.js(deriveApiErrorUi 内,入参已转成字符串 msg);App.jsx 报错分支只喂报错文案 msg。
  assert.match(AE, /const risk = classifyUpstreamRefusal\(msg\)/);
  assert.match(A, /const errUi = deriveApiErrorUi\(msg\)/, 'App.jsx 报错分支必须把报错文案 msg 交给 deriveApiErrorUi');
});
check("R5 打标:errorAction: 'content-risk'", () => {
  // 内容审核命中 → 动作取值 'content-risk'(apiErrorActions.js 的三元链第一支);
  // App.jsx 把这个动作原样写进消息的 errorAction 字段。
  assert.match(AE, /const action = risk \? 'content-risk'/);
  assert.match(A, /\.\.\.\(errUi\.action \? \{ errorAction: errUi\.action \} : \{\}\)/);
});
check("§4.2 渲染:msg.errorAction === 'content-risk'", () => {
  // 渲染搬进 ApiErrorActions.jsx,按 action 判;App.jsx 把消息的 errorAction 原样当 action 传入。
  assert.ok(AC.length > 0, '读不到 client/src/components/ApiErrorActions.jsx');
  assert.match(AC, /action === 'content-risk'/);
  assert.match(A, /<ApiErrorActions action=\{msg\.errorAction \|\| null\}/);
});
check('§4.2 两个新回调声明:runContentRiskRewind / newSessionWithLastUser', () => {
  assert.match(A, /const runContentRiskRewind = useCallback/);
  assert.match(A, /const newSessionWithLastUser = useCallback/);
});
check('R7/B3 主按钮文案逐字:回退到上一条工具输出之前并重发', () => {
  assert.match(AC, /回退到上一条工具输出之前并重发/);
});
check('B4 退化按钮文案逐字:回退到上一条消息之前并重新编辑', () => {
  assert.match(AC, /回退到上一条消息之前并重新编辑/);
});
check('B12 次要按钮文案含「新开会话」', () => {
  // r176:次要按钮随动作界面搬进 ApiErrorActions.jsx,改在该文件里找
  // (App.jsx 别处也有「新开会话」字样,留在 App.jsx 上会一直通过却守不到这个按钮)。
  assert.match(AC, /新开会话/);
});
check('B2 提示文案含「内容审核」与「每一轮」', () => {
  assert.match(AC, /内容审核/);
  assert.match(AC, /每一轮/);
});
check('B2 提示文案客观陈述:附近无 emoji、无「一键 / 帮你 / 搞定」式措辞', () => {
  // 锚点用「每一轮」:改前全文件 0 次,是本轮提示文案独有的词;
  //「内容审核」改前也 0 次但改后多处复用(注释/确认框),窗口易串到别处。
  // r176:提示文案搬进 ApiErrorActions.jsx,窗口取该文件里「每一轮」前后各 250 字符(口径不变)。
  const i = AC.indexOf('每一轮');
  assert.ok(i > 0, '找不到提示文案');
  const win = AC.slice(Math.max(0, i - 250), i + 250);
  assert.doesNotMatch(win, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u, '提示文案区出现 emoji');
  for (const w of ['一键', '帮你', '搞定']) {
    assert.ok(!win.includes(w), `提示文案区出现营销腔用词「${w}」`);
  }
});
check('M13/B5 runContentRiskRewind 块内含 await confirmDialog( 与 { danger: true }', () => {
  const blk = blockOf(A, 'const runContentRiskRewind = useCallback');
  assert.ok(blk.length > 0, '切不出 runContentRiskRewind 块');
  assert.match(blk, /await confirmDialog\(/, '破坏性操作必须走应用内确认框');
  assert.match(blk, /\{ danger: true \}/);
});
check('B6 确认框取消后早退:confirmDialog 之后 800 字符内有 return', () => {
  // 800 是机械代理口径(确认框文案含工具名+入参+.bak+不压缩,本身就几百字符);
  // 真正的"取消后会话文件/界面/在飞回合均不变"由手验 B6 判定。
  const blk = blockOf(A, 'const runContentRiskRewind = useCallback');
  const i = blk.indexOf('await confirmDialog(');
  assert.ok(i > -1, '块内找不到 await confirmDialog(');
  assert.match(blk.slice(i, i + 800), /\breturn\b/, '点取消必须直接 return,不许继续裁会话');
});
check('B5 确认框文案含备份说明与「不压缩 / 不生成摘要」', () => {
  const blk = blockOf(A, 'const runContentRiskRewind = useCallback');
  assert.match(blk, /\.bak|备份/, '确认框须说明会写备份');
  assert.match(blk, /不压缩|不生成摘要/, '确认框须说明本轮是纯截断、不走摘要');
});
check('R8/M12 主动作复用既有链路:同块内 handleRetryToolRef.current?.( 且带 contentRisk: true', () => {
  const blk = blockOf(A, 'const runContentRiskRewind = useCallback');
  assert.match(blk, /handleRetryToolRef\.current\?\.\(/, '不许自写一套裁剪重发');
  assert.match(blk, /contentRisk: true/);
});
check("B10 退化路径复用既有链路:handleRollbackRef.current?.(… { mode: 'edit' })", () => {
  assert.match(A, /handleRollbackRef\.current\?\.\([^)]*\{ mode: 'edit' \}/);
});
check('B12/M17 新开会话三件套同处出现且带 targetKey', () => {
  const blk = blockOf(A, 'const newSessionWithLastUser = useCallback');
  assert.ok(blk.length > 0, '切不出 newSessionWithLastUser 块');
  for (const [lit, why] of [['newDraftId()', '转 draft'], ['queueKeyFor({ projectHash', '队列键'],
    ['cgui:composer-fill', '预填输入框'], ['targetKey', '预填必须指定窗格,否则落进旧窗格']]) {
    assert.ok(blk.includes(lit), `块内缺 ${lit}(${why})`);
  }
});
check('M11 runContentRiskRewind 块内不出现 compact-segment / summarize-*(本轮不压缩)', () => {
  const blk = blockOf(A, 'const runContentRiskRewind = useCallback');
  assert.strictEqual(countF(blk, 'compact-segment'), 0);
  assert.strictEqual(count(blk, /summarize-after|summarize-before/g), 0);
});
check('B13 两个新回调块内不出现 window.addEventListener(每窗格隔离,不挂全局监听)', () => {
  for (const marker of ['const runContentRiskRewind = useCallback', 'const newSessionWithLastUser = useCallback']) {
    const blk = blockOf(A, marker);
    assert.strictEqual(count(blk, /window\.addEventListener/g), 0, `${marker} 块内挂了全局监听`);
  }
});
check('M14 全文件不出现 window.confirm( 调用(Tauri webview 里是哑的)', () => {
  assert.strictEqual(countF(A, 'window.confirm('), 0);
});
check('§4.2 全文件不出现 alert( / window.alert(', () => {
  assert.strictEqual(countF(A, 'alert('), 0);
});
check('§4.4 新回调必须定义在 handleRollbackRef 赋值 effect 之后(否则撑破 check-rollback-requeue 的块切片)', () => {
  const iRewind = A.indexOf('const runContentRiskRewind = useCallback');
  const iEffect = A.indexOf('useEffect(() => { handleRollbackRef.current = handleRollback; }');
  assert.ok(iEffect > -1, '找不到 handleRollbackRef 赋值 effect(既有锚点被改了?)');
  assert.ok(iRewind > -1, '找不到 runContentRiskRewind');
  assert.ok(iRewind > iEffect,
    'check-rollback-requeue 把 handleRollback 起点到该 effect 之间整段当 rollbackBlock 并锁死 hard:true 恰 2 次;新代码插进这段会误伤');
});

console.log('\n[B] 计数锁 §4.3(口径 = grep -o <literal> | wc -l)');
const S = read('server/routes/sessions.js');
const HO = read('client/src/utils/historyOps.js');
const HH = read('server/routes/session-history.js');
// r176:原「App.jsx errorAction 恰 6 次」= 打标 3(content-risk / provider / repair-official 各一)+ 渲染 3(各一)。
// 搬家后这 6 处拆成三份,逐份钉死,合计仍恰 6:
//   打标 3 → apiErrorActions.js 的一条三元链(每个动作取值恰出现一次);
//   渲染 3 → ApiErrorActions.jsx 的 action === '…'(每个动作取值恰出现一次);
//   App.jsx 只剩接线,errorAction 字段恰 4 处:本地 ❌ 块写入 1、合成报错副本写入 1、渲染传参 2(action 与 hints 的守卫各一)。
check('R6 errorAction 动作取值:打标 3 + 渲染 3 恰 6 处,App.jsx 接线恰 4 处', () => {
  for (const v of ['content-risk', 'provider', 'repair-official']) {
    assert.strictEqual(countF(AE, `? '${v}'`), 1, `apiErrorActions.js 里打标「${v}」应恰 1 处`);
    assert.strictEqual(countF(AC, `action === '${v}'`), 1, `ApiErrorActions.jsx 里渲染「${v}」应恰 1 处`);
  }
  assert.strictEqual(count(AE, /\? '(?:content-risk|provider|repair-official)'/g), 3, '打标总数应恰 3');
  assert.strictEqual(count(AC, /action === '(?:content-risk|provider|repair-official)'/g), 3, '渲染总数应恰 3');
  assert.strictEqual(countF(A, 'errorAction'), 4, 'App.jsx 的 errorAction 应只剩 4 处接线');
});
// r217:1 → 2(handleRetryTool 先预览、再提交,两处都经 utils/historyOps.js,不新写 fetch)。
check('M12 App.jsx trim-before-tool 恰 2 次(既有调用点的预览 + 提交,不新写 fetch)', () => {
  assert.strictEqual(countF(A, 'trim-before-tool'), 2);
});
check('M11 App.jsx compact-segment 恰 2 次(本轮一次都不调用压缩端点)', () => {
  assert.strictEqual(countF(A, 'compact-segment'), 2);
});
// E 项(Pricing §10.8)在 CustomProviderForm.save() 新增 1 个确认框调用点(baseURL 撞预设
// 时问「切到该预设 / 保持不变」)→ 上限 61→62,下界不动。
// 2026-09-21 r126:ProviderManager.removeCustom 新增 1 个确认框 —— 删除自定义 provider 被服务端拒绝(如配置文件损坏
// → 409 CONFIG_CORRUPT)时把原因显示给用户,此前 .catch(() => {}) 静默吞掉 → 65→66。判据仍是恰等。
// 2026-11-13 r179:CustomProviderForm.fetchModels 新增 1 个只带「确定」的说明提示 —— 编辑态借已保存 Key 而地址
// 改了,后端拒绝(400 STORED_KEY_URL_MISMATCH)时原样显示后端那句固定文案;不是破坏性操作的确认 → 66→67。
// 2026-11-25 r211:requestCheckpointRestoreInPane 新增 1 个只带「确定」的说明提示 —— 手机抽屉里的时间线把「回到该
// checkpoint」交给窗格,没有窗格显示该会话、无人接手时如实说明这次没有执行;不是破坏性操作的确认 → 67→68。
// 2026-11-29 r217:restoreCheckpoint 改为预览 → 停回合 → 提交 → 还原文件,+5(压缩之前的检查点问「只还原文件吗」、只还原文件的结果、
// 预览失败与提交失败各一处「没有回到 checkpoint」、没有回退锚点时照旧只还原文件的说明;原来的一处结果弹窗拆成成功一处)→ 68→73。
// 2026-12-06 r228:-1(T10 删掉大目录询问,注入给它的依赖表里那处 confirmDialog 一起删);回退菜单的「只还原文件」改走命令行
// 自己的文件备份,删 3 处旧快照的说明 / 失败弹窗,加 3 处(注入给 runFileRewindFlow 的确认框与提示框各一、定位不到消息编号时
// 「没有还原：…」一处),都按接口 3.1.2–3.1.4 → 73→72。
// 2026-12-06 r228 T8:-1。「检查点」下拉去掉「新快照」与两种删除(快照失败提示、删一条、删全部三处确认 -3);回到检查点改走
// runFileRewindFlow(接口 3.1.2–3.1.4):去掉带快照编号的 9 处,加 11 处(定位不到消息编号或缺工作区标识、压缩之前问「只还原文件」、
// 对话预览失败、注入给公共流程的确认框与提示框、没走到提交时的结果句、压缩之前且没有备份、压缩之前且没有要还原的文件、
// 提交失败、成功、异常各一处)→ 72→71。
// 2026-12-23 r303:+2(Artifacts 抽屉跳回未加载更早历史回合的加载确认与缺失提示弹窗)→ 71→73。
check('§4.3 App.jsx confirmDialog 计数锁定为 73(r120 对齐真实值 65;2026-09-21 r126 +1;2026-11-13 r179 +1;2026-11-25 r211 +1;2026-11-29 r217 +5;2026-12-06 r228 -1;2026-12-06 r228 T8 -1;2026-12-23 r303 +2;新增弹窗须复核并同步)', () => {
  const n = countF(A, 'confirmDialog');
  assert.equal(n, 73, `实得 ${n} 次,应恰为 73`);
});
// r146b:5 → 6(+1:回退中途切走,把本来要重发的内容留回原会话输入框,原会话正显示在别的窗格时立刻填入)。
// r203:+2 首页接收 composer-fill(注册 + 注销)
// r217:+1 带回退点发送时命令行没按回退点续接(cgui_rewind_cleared),把这条消息的文字放回输入框。
// r228:+1 编辑后重发在点发送时弹的文件还原确认框里点了取消(或文件这一步没让对话回退),把编辑后的内容(含附件)放回本窗格输入框。
check('§4.3 App.jsx cgui:composer-fill 恰 10 次(改前 4:新开会话预填 +1;r146b 回退切走留回输入框 +1;r203 首页接收 +2;r217 回退没生效放回输入框 +1;r228 编辑后重发取消放回 +1)', () => {
  assert.strictEqual(countF(A, 'cgui:composer-fill'), 10);
});
// r146b:9 → 10(+1:回退中途切走且会话被裁空,按它转成的 draft 身份记一条孤儿消息)。
check('§4.3 App.jsx newDraftId() 恰 10 次(改前 8:新开会话转 draft +1;r146b 裁空会话记孤儿 +1)', () => {
  assert.strictEqual(countF(A, 'newDraftId()'), 10);
});
check('§4.3 App.jsx handleRetryTool 恰 8 次(改前 7:新增一次 Ref 调用)', () => {
  assert.strictEqual(countF(A, 'handleRetryTool'), 8);
});
// ── r99 当轮的口径是"服务端零 diff / 不新增会话端点调用"。R25 把历史变换收敛到
// server/routes/session-history.js 一台引擎 + client/src/utils/historyOps.js 一个入口
// (App.jsx 里的端点数从 9 掉到既有 2),R13/R36 又改过这几段 —— 计数锁失去意义。
// 这三条改钉【意图】:裁剪/压缩等改写只能走统一入口,引擎之外不得存在旁路改写,
// 且提交前必写备份。口径不变(仍是"r99 回退链路不得自己拼会话端点"),不再钉当时的
// 出现次数与所在文件 —— 计数器只对"当时那一瞬间的源码形状"成立,重构一次即假红。
check('§4.3 App.jsx 不裸 fetch 历史改写端点:一律经统一入口 utils/historyOps.js(R25 接线契约)', () => {
  assert.match(A, /import \{ runHistoryOp(?:, [A-Za-z_]+)* \} from '\.\/utils\/historyOps\.js'/,
    'App.jsx 必须从统一入口调历史操作');
  assert.strictEqual(
    count(A, /fetch\(`\/api\/sessions\/\$\{[^}]*\}\/(?:trim|compact-segment|trim-before-tool|strip-thinking)/g), 0,
    '裁剪/压缩/剥离思考块不得绕过统一入口自拼端点(那会跳过预览→提交两步与备份)');
});
check('§4.3 统一入口自身走"预览 → 提交"两步(dryRun:true 拿令牌,再带 baseVersion+previewToken 提交)', () => {
  assert.ok(HO.length > 0, '读不到 client/src/utils/historyOps.js');
  assert.match(HO, /dryRun: true/, '第一步必须是预览(零改写)');
  assert.match(HO, /dryRun: false,[\s\S]{0,200}?baseVersion: preview\.body\.baseVersion,[\s\S]{0,120}?previewToken: preview\.body\.previewToken,/,
    '第二步必须回传预览令牌与基准版本(缺一服务端 400 —— 字段缺失绝不等于"直接执行")');
});
check('M19 历史改写只剩统一引擎:五个 op 都在,且客户端调用的每个 op 服务端都有同名实现', () => {
  assert.ok(HH.length > 0, '读不到 server/routes/session-history.js');
  for (const op of ['trim', 'strip-thinking', 'trim-before-tool', 'compact-segment', 'repair-official-compat']) {
    assert.match(HH, new RegExp(`'?${op}'?:\\s*\\{`), `引擎缺 op:${op}`);
  }
  // 端到端契约:App.jsx 里出现的每个 op 名,服务端必须有同名实现(改名只改一边 = 调用必 404)
  const used = new Set([...A.matchAll(/runHistoryOp(?:Settled)?\(\s*[^,]+,\s*'([a-z-]+)'/g)].map((m) => m[1]));
  assert.ok(used.size >= 3, `App.jsx 里只找到 ${used.size} 个 runHistoryOp 调用点,可疑`);
  for (const op of used) {
    assert.match(HH, new RegExp(`'?${op}'?:\\s*\\{`), `App.jsx 调用 ${op},服务端引擎没有同名 op`);
  }
});
check('§2 裁剪没有旁路实现:sessions.js 里不得再留历史改写端点', () => {
  assert.ok(S.length > 0, '读不到 server/routes/sessions.js');
  assert.doesNotMatch(S, /router\.post\('\/sessions\/:sessionId\/(?:trim|strip-thinking|trim-before-tool|compact-segment)/,
    'sessions.js 里出现历史改写端点 = 统一引擎之外的第二套实现(必与备份/双闸/预览语义分叉)');
});
check('§2 trim-before-tool 端点仍在,且由统一引擎注册(路径逐字不变;r217 起走命令行原生回退,不改写记录)', () => {
  assert.match(HH, /'trim-before-tool': \{/, '引擎里必须有 trim-before-tool 的 op 定义');
  assert.match(HH, /router\.post\(`\/sessions\/:sessionId\/\$\{opName\}`/,
    '端点必须由统一注册生成,路径仍是 /sessions/:sessionId/<op>');
  // r217:截断改写(sessions.js 的 trimJsonlBeforeTool)已被原生回退取代,预览与提交走 createRewindPreview / runRewindSubmitLocked
  assert.match(HH, /'trim-before-tool': \{\n\s+native: true,/, 'trim-before-tool 必须走原生回退分流');
  assert.doesNotMatch(HH, /trimJsonlBeforeTool\(/, '不许再按旧做法截断改写');
});
check('§2 提交前必写备份、失败即拒(备份是回退重发唯一的保险绳)', () => {
  const iBackup = HH.indexOf('await writeHistoryBackup(file, raw,');   // 提交路径的调用点
  const iWrite = HH.indexOf('await writeJsonlAtomic(file, applied.newContent)');
  assert.ok(iBackup > 0, '提交路径必须写备份');
  assert.ok(iWrite > iBackup, '必须【先备份、后原子替换】');
  assert.match(HH.slice(iBackup, iBackup + 400), /SESSION_BACKUP_FAILED/,
    '备份失败必须直接拒绝提交,绝不继续改写');
});

console.log('\n[B] 既有行为回归锁 §4.4(改动前后都必须成立)');
check('M18 handleRetryTool 原文案三件套逐字仍在', () => {
  assert.match(A, /请重新执行 \$\{toolCall\.name\} 工具调用/);
  assert.match(A, /<cgui-tool-retry tool=/);
  assert.match(A, /hiddenUserMessage: true/);
});
check('M18 handleRetryTool 乐观截断仍在(_retryTrimToolId ≥2 次 + setRetryActiveUuid(turn.uuid))', () => {
  assert.ok(countF(A, '_retryTrimToolId') >= 2, `实得 ${countF(A, '_retryTrimToolId')} 次`);
  assert.match(A, /setRetryActiveUuid\(turn\.uuid\)/);
});
check('M18 handleRetryTool 停流三件套逐字仍在', () => {
  assert.match(A, /stoppedPidsRef\.current\.add\(String\(_rtPid\)\)/);
  // r188:hard 停止的请求体挪进 utils/historyOps.js 的 stopTurnAndWait;App 里钉按 _rtPid 调它。
  assert.match(A, /await stopTurnAndWait\(\{ pid: _rtPid, owner: _rtOwner, fetchImpl: fetch(?:, withdrawUuids: rtWithdrawUuids, cancelQueued: cancelQueuedFor\(pv\.preview\))? \}\)/);
  assert.match(readFileSync(new URL('../../client/src/utils/historyOps.js', import.meta.url), 'utf8'), /owner \? \{ hard: true, owner \} : \{ hard: true \}/);
  assert.match(A, /backgroundPidRef\.current = null/);
});
// r176:两个既有动作块搬进 ApiErrorActions.jsx,条件里的 msg.errorAction 变成 action、selectedSession?.sessionId
// 变成 sessionId 属性;守卫的值由 App.jsx 的 apiErrorActionProps 传入,同处钉住,守卫语义不变。
const iProps = A.indexOf('const apiErrorActionProps = {');
const PROPS_BLK = iProps < 0 ? '' : A.slice(iProps, A.indexOf('\n  };', iProps) + 5);
check("B16 既有 provider 错误块逐字仍在", () => {
  assert.match(AC, /action === 'provider' && !mobileChrome/);
  assert.ok(PROPS_BLK.length > 0, '找不到 App.jsx 的 apiErrorActionProps');
  assert.match(PROPS_BLK, /\n\s+mobileChrome,\n/, 'App.jsx 必须把 mobileChrome 原样传给 ApiErrorActions(手机布局隐藏按钮的依据)');
});
check('B18 既有 repair-official 错误块逐字仍在', () => {
  assert.match(AC, /action === 'repair-official' && sessionId/);
  assert.ok(PROPS_BLK.length > 0, '找不到 App.jsx 的 apiErrorActionProps');
  assert.match(PROPS_BLK, /sessionId: selectedSession\?\.sessionId \|\| null/, 'sessionId 必须来自当前选中会话');
});
check('M15 三元链三支在同一条表达式里,顺序 内容审核 > 鉴权 > 空内容块', () => {
  // 原判据:isAuthError ? 与 isOfficialEmptyBlock ? 相距 < 2000 字符(机械代理,顺序靠人工核对)。
  // 搬家后三支写在 apiErrorActions.js 的一行里,直接逐字钉整条表达式 —— 同一表达式、顺序、末尾兜底 null 一并锁死。
  assert.match(AE, /const action = risk \? 'content-risk' : isAuth \? 'provider' : isEmptyBlock \? 'repair-official' : null;/);
});
check('§4.4 错误分支其它四条自愈判据逐字不变', () => {
  for (const re of [/usage credits required for 1m context/, /invalid signature in thinking/,
    /No conversation found/, /payload too large/]) {
    assert.match(A, re);
  }
});
check('§4.4 handleRollback 签名逐字不变', () => {
  assert.match(A, /const handleRollback = useCallback\(async \(msg, \{ mode, resendText = null, softFiles = false \} = \{\}\) =>/);
});

// ══════════════════════════════════════════════════════════════════════════
// C. 零 diff 与既有测试回归(INTERFACE §2 / §5 / §7.2)
// ══════════════════════════════════════════════════════════════════════════
console.log('\n[C] 零 diff 与既有测试回归');
let BASE = '';
try {
  BASE = execFileSync('git', ['merge-base', 'HEAD', 'master'], { cwd: root, encoding: 'utf8' }).trim();
} catch { BASE = ''; }
const changedIn = (...paths) => execFileSync('git', ['diff', '--name-only', BASE, '--', ...paths],
  { cwd: root, encoding: 'utf8' }).trim();

// r100:原 M19/§2「server/** 与 tests/acceptance/** 自 merge-base 零改动」是分支范围的 git 锁,后续分支改 server/ 必误红;
// 改由判官 git diff 核对。§5「既有单测零改动」同理只保留在本轮分支上有意义,合并后恒绿,不另处理。
// r100:原 §5「tests/unit 自 merge-base 只有新增」同为分支范围 git 锁(别的分支合法改任何既有测试即误红),
// 改由判官核对,不再断言。
// §5 点名的三个 + 本轮改动 token 命中的四个(真实爆炸半径)
for (const t of ['check-official-auth', 'check-session-repair', 'check-esc-action',
  'check-rollback-requeue', 'check-r31-seed-new-session-key',
  'check-r31-composer-fill-draft', 'check-r63-resend-attachments']) {
  check(`§5 既有测试仍绿:${t}.mjs`, () => {
    execFileSync(process.execPath, [join(root, 'tests/unit', `${t}.mjs`)], { cwd: root, stdio: 'pipe' });
  });
}

// ══════════════════════════════════════════════════════════════════════════
console.log(`\n—— check-r99-content-risk: ${PASS} 绿 / ${FAILS} 红(共 ${PASS + FAILS} 条)——`);
if (FAILS) {
  console.log('红的条目:');
  for (const n of failed) console.log(`  ✗ ${n}`);
  process.exit(1);
}
console.log('✓ check-r99-content-risk: 内容审核拒绝识别/回退锚点定位 + 提示与两个按钮源码锁 + 裁剪只经统一引擎(无旁路) 全绿');
