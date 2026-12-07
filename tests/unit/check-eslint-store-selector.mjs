#!/usr/bin/env node
// 看守前端代码检查的两类规则:状态选择器返回新引用(local/stable-store-selector,规则在 client/eslint-rules/),
// 系统确认框 / 提示框 / 输入框(no-restricted-globals / no-restricted-properties)。
// 原样加载 client/eslint.config.js,逐条检查「必须报」与「不许报」的写法:规则被改弱(漏报)或改宽(误报)都会失败。
// file 指向 .ts / .tsx 的用例走 ts/tsx 规则块(TypeScript 解析器),证明那个块同样启用了这两类规则。
// 覆盖面:逐个检查 client/src 下被 git 跟踪的代码文件(.js / .jsx / .mjs / .ts / .tsx 等),每个都要被规则块覆盖,
// 上面两类规则与 react-hooks/rules-of-hooks 都要生效(js 系另有 no-undef);规则块的匹配范围漏掉某类文件时失败。
// 无 client/node_modules(裸检出)时明确跳过并打印,不静默转绿;枚举不到文件时退出码 2。
// node tests/unit/check-eslint-store-selector.mjs
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT = join(root, 'client');
const RULE = 'local/stable-store-selector';

if (!existsSync(join(CLIENT, 'node_modules', 'eslint', 'package.json'))) {
  console.log('! 跳过 check-eslint-store-selector:未找到 client/node_modules/eslint(裸检出环境)');
  process.exit(0);
}
const { Linter } = createRequire(join(CLIENT, 'package.json'))('eslint');
const config = (await import(pathToFileURL(join(CLIENT, 'eslint.config.js')).href)).default;
const { STORE_MSG } = await import(pathToFileURL(join(CLIENT, 'eslint-rules', 'stable-store-selector.js')).href);
const linter = new Linter({ configType: 'flat', cwd: CLIENT });

const TSX = 'src/genui/__lint_probe__.tsx';
const HEADER = [
  "import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';",
  "import { useShallow } from 'zustand/react/shallow';",
  'const EMPTY = [];',
];
const lint = ({ top = '', body, file = 'src/__lint_probe__.jsx' }) => linter.verify(
  [...HEADER, top, 'export function Probe({ useStore, useXsStore, subscribe, myObj, k }) {', `  ${body}`, '  return null;', '}', ''].join('\n'),
  config,
  { filename: join(CLIENT, file) },
);

// 每条恰好报 expect 处(默认 1)
const MUST = [
  // 兜底写在选择器里面
  { name: '|| []', body: 'useStore((s) => s.list || []);' },
  { name: '?? {}', body: 'useStore((s) => s.x ?? {});' },
  { name: '&& 后接 map', body: 'useStore((s) => s.x && s.x.map((y) => y));' },
  { name: '&& 后接可选链 map', body: 'useStore((s) => s.x && s.x?.map((y) => y));' },
  { name: '.js 文件里同样查', body: 'useStore((s) => s.list || []);', file: 'src/store/__lint_probe__.js' },
  // 直接返回字面量、new、JSX、函数
  { name: '对象字面量', body: 'useStore((s) => ({ x: s.x }));' },
  { name: 'new Map', body: 'useStore((s) => new Map(s.entries));' },
  { name: 'JSX', body: 'useStore((s) => <span>{s.x}</span>);' },
  { name: '返回箭头函数', body: 'useStore((s) => () => s.x);' },
  // 返回新数组 / 新对象的调用
  { name: 'useXsStore 里 map', body: 'useXsStore((s) => s.items.map((x) => x));' },
  { name: '可选链 filter', body: 'useStore((s) => s.list?.filter((x) => x));' },
  { name: 'slice().sort()', body: 'useStore((s) => s.list.slice().sort());' },
  { name: 'Object.keys().sort()', body: 'useStore((s) => Object.keys(s.m).sort());' },
  { name: 'Object.keys', body: 'useStore((s) => Object.keys(s.m));' },
  { name: 'Object.fromEntries', body: 'useStore((s) => Object.fromEntries(s.pairs));' },
  { name: 'Array.from', body: 'useStore((s) => Array.from(s.set));' },
  { name: 'Uint8Array.of', body: 'useStore((s) => Uint8Array.of(s.a, s.b));' },
  { name: 'split', body: "useStore((s) => s.title.split('/'));" },
  { name: 'toSorted', body: 'useStore((s) => s.ids.toSorted());' },
  { name: 'structuredClone', body: 'useStore((s) => structuredClone(s.x));' },
  { name: 'reduce 初值是对象', body: 'useStore((s) => s.items.reduce((acc, x) => acc, {}));' },
  { name: '已知误报:字符串 slice(注明后可豁免,见下一组)', body: 'useStore((s) => s.title.slice(0, 20));' },
  // 三元、逗号表达式、赋值
  { name: '三元 else 分支字面量', body: 'useStore((s) => (s.ok ? s.v : {}));' },
  { name: '三元 then 分支字面量', body: 'useStore((s) => (s.ok ? [] : s.v));' },
  { name: '三元分支里调用 filter', body: 'useStore((s) => (s.ok ? s.items.filter((x) => x) : null));' },
  { name: '逗号表达式', body: 'useStore((s) => (void s, []));' },
  { name: '赋值表达式', body: 'useStore((s) => (cache = s.items.filter(Boolean)));', top: 'let cache;' },
  // 块体
  { name: '块体 return ||', body: 'useStore((s) => { return s.list || []; });' },
  { name: '块体 return 对象', body: 'useStore((s) => { return { a: s.a }; });' },
  { name: '局部常量经三元返回', body: 'useStore((s) => { const v = s.v; return v ? v : []; });' },
  { name: '提前 return []', body: 'useStore((s) => { if (!s.x) return []; return s.x; });' },
  { name: '两处 return 各报一次', body: 'useStore((s) => { if (s.a) return []; return {}; });', expect: 2 },
  { name: '局部常量存 filter 结果', body: 'useStore((s) => { const out = s.items.filter((x) => x.on); return out; });' },
  // 选择器的几种写法
  { name: 'function 表达式', body: 'useStore(function (s) { return []; });' },
  { name: 'useCallback 包的选择器', body: 'useStore(useCallback((s) => s.list || [], []));' },
  { name: '同文件声明的函数', body: 'useStore(pickList);', top: 'function pickList(s) { return s.list || []; }' },
  { name: '同文件的函数常量', body: 'useStore(selectIds);', top: 'const selectIds = (s) => s.items.map((x) => x.id);' },
  { name: '同一个选择器用两次只报一次', body: 'useStore(pickList); useXsStore(pickList);', top: 'function pickList(s) { return s.list || []; }' },
  { name: '同文件辅助函数返回新数组', body: 'useStore((s) => visible(s.items));', top: 'function visible(items) { return items.filter((x) => x.on); }' },
  { name: '同文件辅助函数在分支里返回新数组', body: 'useStore((s) => toList(s.x));', top: 'const toList = (x) => (Array.isArray(x) ? x : [x]);' },
  { name: 'useSyncExternalStore 快照', body: 'useSyncExternalStore(subscribe, () => ({ a: 1 }));' },
  { name: 'useSyncExternalStore 服务端快照', body: 'useSyncExternalStore(subscribe, () => 1, () => []);' },
  // ts / tsx:类型断言、类型实参、重载签名都不挡住判断
  { name: 'tsx:as 包住新数组', body: 'useStore((s) => s.map[k] ?? ([] as string[]));', file: TSX },
  { name: 'tsx:as 包住整个表达式', body: 'useStore((s) => (s.map[k] ?? []) as string[]);', file: TSX },
  { name: 'tsx:satisfies 包住新对象', body: 'useStore((s) => ({ x: s.x }) satisfies object);', file: TSX },
  { name: 'tsx:非空断言后接数组方法', body: 'useStore((s) => s.list!.map(String));', file: TSX },
  { name: 'tsx:带类型实参与返回类型注解', body: 'useStore<string[]>((s): string[] => s.list || []);', file: TSX },
  { name: 'tsx:选择器带重载签名,按实现判断', body: 'useStore(pickIds);', top: 'function pickIds(s: { ids: string[] }): string[];\nfunction pickIds(s: any): string[] { return s.ids.filter(Boolean); }', file: TSX },
  { name: 'tsx:辅助函数带重载签名,按实现判断', body: 'useStore((s) => visible(s.items));', top: 'function visible(items: string[]): string[];\nfunction visible(items: any): string[] { return items.filter(Boolean); }', file: TSX },
  { name: '.ts 文件里同样查', body: 'useStore((s) => s.list || []);', file: 'src/genui/__lint_probe__.ts' },
  // ts / tsx:断言包在选择器、钩子或辅助函数调用的外面
  { name: 'tsx:选择器函数整体包断言', body: 'useStore(((s) => s.list || []) as any);', file: TSX },
  { name: 'tsx:具名选择器包断言', body: 'useStore(pickList as any);', top: 'function pickList(s: any) { return s.list || []; }', file: TSX },
  { name: 'tsx:钩子本身包断言', body: '(useStore as any)((s) => s.list || []);', file: TSX },
  { name: 'tsx:钩子带非空断言', body: 'useStore!((s) => s.list || []);', file: TSX },
  { name: 'tsx:辅助函数的调用包断言', body: 'useStore((s) => (visible as any)(s.items));', top: 'function visible(items: any[]) { return items.filter(Boolean); }', file: TSX },
  // 局部变量:声明之后再赋值
  { name: '局部变量后来赋成新数组', body: 'useStore((s) => { let x = s.v; x = []; return x; });' },
  { name: '局部变量先声明、在分支里赋新对象', body: 'useStore((s) => { let x; if (s.a) x = { a: s.a }; else x = s.b; return x; });' },
  { name: '局部变量用 ??= 兜底成新数组', body: 'useStore((s) => { let x = s.v; x ??= []; return x; });' },
  // 赋值表达式的另外三种运算符
  { name: '赋值表达式 ||=', body: 'useStore((s) => (cache ||= s.items.filter(Boolean)));', top: 'let cache;' },
  { name: '赋值表达式 &&=', body: 'useStore((s) => (cache &&= s.items.filter(Boolean)));', top: 'let cache;' },
  { name: '赋值表达式 ??=', body: 'useStore((s) => (cache ??= s.items.filter(Boolean)));', top: 'let cache;' },
  // 原样返回参数的包装调用,按包住的值判断
  { name: 'Object.freeze 包新对象', body: 'useStore((s) => Object.freeze({ a: s.a }));' },
  { name: 'Object.seal 包新数组', body: 'useStore((s) => Object.seal([s.a]));' },
  { name: 'Object.preventExtensions 包新对象', body: 'useStore((s) => Object.preventExtensions({ a: s.a }));' },
  // 其余返回新值的写法
  { name: '返回类表达式', body: 'useStore((s) => class {});' },
  { name: 'reduceRight 初值是数组', body: 'useStore((s) => s.items.reduceRight((acc, x) => acc, []));' },
  { name: 'with', body: 'useStore((s) => s.list.with(0, k));' },
  { name: 'JSON.parse', body: 'useStore((s) => JSON.parse(s.raw));' },
  { name: 'Map.groupBy', body: 'useStore((s) => Map.groupBy(s.items, (x) => x.kind));' },
  { name: '原地修改状态也报:fill', body: 'useStore((s) => s.list.fill(0));' },
  { name: '原地修改状态也报:copyWithin', body: 'useStore((s) => s.list.copyWithin(0, 1));' },
  // 默认值:取不到值时每次新建
  { name: '声明里解构的默认值是新数组', body: 'useStore((s) => { const { list = [] } = s; return list; });' },
  { name: '数组解构的默认值是新对象', body: 'useStore((s) => { const [first = {}] = s.list; return first; });' },
  { name: '参数解构的默认值是新数组', body: 'useStore(({ items = [] }) => items);' },
  { name: '第二个参数的默认值是新数组', body: 'useStore((s, extra = []) => extra);' },
  { name: 'tsx:参数解构带类型注解的默认值', body: 'useStore(({ items = [] }: { items?: string[] }) => items);', file: TSX },
  { name: '循环变量解构里的默认值是新数组', body: 'useStore((s) => { for (const [x = []] of s.pairs) return x; return null; });' },
  // 参数:辅助函数的参数按这一处调用传入的值判断(在调用处那一层看);剩余参数每次调用都是新数组
  { name: '辅助函数原样返回调用处传入的新数组', body: 'useStore((s) => pick(s, []));', top: 'function pick(s, d) { return s.x ?? d; }' },
  { name: '实参在调用处那一层判断:选择器里的局部变量是新数组', body: 'useStore((s) => { const fresh = s.list.filter(Boolean); return pick(s, fresh); });', top: 'function pick(s, d) { return d; }' },
  { name: '两层辅助函数把新数组传下去', body: 'useStore((s) => outer(s, []));', top: 'function inner(x) { return x; }\nfunction outer(s, d) { return inner(d); }' },
  { name: '递归调用时实参在调用处那一层判断', body: 'useStore((s) => rec(s.list, [], true));', top: 'function rec(a, b, first) { return first ? rec(b, a, false) : a; }' },
  { name: '选择器里的局部函数原样返回新数组', body: 'useStore((s) => { const keep = (x) => x; return keep([s.a]); });' },
  { name: '辅助函数参数没传,默认值是新数组', body: 'useStore((s) => pick(s));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '辅助函数参数明写 undefined,默认值是新数组', body: 'useStore((s) => pick(s, undefined));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '实参之前有展开,对不上位置时看默认值', body: 'useStore((s) => pick(...s.args, EMPTY));', top: 'function pick(a, d = []) { return d; }' },
  { name: '选择器的剩余参数', body: 'useStore((...xs) => xs);' },
  { name: '辅助函数的剩余参数', body: 'useStore((s) => all(s.a, s.b));', top: 'function all(...xs) { return xs; }' },
  { name: 'tsx:带类型注解的辅助函数原样返回传入的新数组', body: 'useStore((s: any) => pick(s, []));', top: 'function pick(s: any, d: string[]) { return d; }', file: TSX },
  // 闭包:局部函数用到外层函数的局部变量,回到声明它的那一层看;useSyncExternalStore 调用快照函数时不带参数
  { name: '选择器里的局部函数用闭包返回选择器的新数组', body: 'useStore((s) => { const fresh = [s.a]; const keep = () => fresh; return keep(); });' },
  { name: '两层局部函数用闭包把新数组传出来', body: 'useStore((s) => { const fresh = s.list.filter(Boolean); const inner = () => fresh; const outer = () => inner(); return outer(); });' },
  { name: 'useSyncExternalStore 快照函数参数的默认值是新数组', body: 'useSyncExternalStore(subscribe, (x = []) => x);' },
  { name: 'Object.freeze 包住可能是 undefined 的值,默认值照样看', body: 'useStore((s) => pick(s, Object.freeze(s.list)));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  // 已知误报(规则开头写明;确属误报时就地注明豁免)
  { name: '已知误报:局部变量不看执行顺序', body: 'useStore((s) => { let x = s.a; if (s.c) { x = []; return x.length; } return x; });' },
  { name: '已知误报:全大写常量的 from', body: 'useStore((s) => ITEMS.from(s.k));', top: 'const ITEMS = { from: (x) => x };' },
  { name: '已知误报:辅助函数参数传入组件参数,默认值照样算', body: 'useStore((s) => pick(s, k));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '已知误报:辅助函数参数传入 let 变量,默认值照样算', body: 'useStore((s) => pick(s, LIST));', top: 'let LIST = [];\nfunction pick(s, d = []) { return s.x ?? d; }' },
  { name: '已知误报:辅助函数参数传入解构出的常量,默认值照样算', body: 'useStore((s) => pick(s, LIST));', top: 'const { LIST } = {};\nfunction pick(s, d = []) { return s.x ?? d; }' },
  { name: '已知误报:实参是互相引用的常量,不会卡住,默认值照样算', body: 'useStore((s) => pick(s, A));', top: 'const A = B;\nconst B = A;\nfunction pick(s, d = []) { return s.x ?? d; }' },
].map((c) => ({ rule: RULE, expect: 1, ...c }));

const MUST_NOT = [
  { name: '兜底写在选择器外', body: 'useStore((s) => s.x[k]) || EMPTY;' },
  { name: '原始值', body: 'useStore((s) => s.count);' },
  { name: '状态里已有的数组', body: 'useStore((s) => s.list);' },
  { name: '块体原始值', body: 'useStore((s) => { return s.count; });' },
  { name: '可选链 length', body: 'useStore((s) => s.list?.length);' },
  { name: '&& 两边都是状态', body: 'useStore((s) => s.ok && s.v);' },
  { name: 'find 返回状态里已有的对象', body: 'useStore((s) => s.items.find((x) => x.id === k));' },
  { name: '嵌套函数里的 return 不算', body: 'useStore((s) => { const f = (x) => { return { a: x }; }; void f; return s.byId[k]; });' },
  { name: '模块级 EMPTY 兜底', body: 'useStore((s) => s.list || EMPTY);' },
  { name: 'reduce 初值是数字', body: 'useStore((s) => s.items.reduce((n, x) => n + x.size, 0));' },
  { name: 'join', body: "useStore((s) => s.tags.join(','));" },
  { name: 'Object.keys().length', body: 'useStore((s) => Object.keys(s.m).length);' },
  { name: 'Map.get', body: 'useStore((s) => s.map.get(k));' },
  { name: 'JSON.stringify', body: 'useStore((s) => JSON.stringify(s.x));' },
  { name: 'Math.max', body: 'useStore((s) => Math.max(s.a, s.b));' },
  { name: 'Array.isArray', body: 'useStore((s) => Array.isArray(s.x));' },
  { name: '模板字符串', body: 'useStore((s) => `${s.a}/${s.b}`);' },
  { name: '局部常量是原始值', body: 'useStore((s) => { const n = s.items.length; return n; });' },
  { name: '解构出的值', body: 'useStore((s) => { const { a } = s; return a; });' },
  { name: 'useShallow 包过的', body: 'useStore(useShallow((s) => ({ a: s.a, b: s.b })));' },
  { name: '同文件辅助函数返回原始值', body: 'useStore((s) => countOn(s.items));', top: 'function countOn(items) { return items.filter((x) => x.on).length; }' },
  { name: '互相递归的辅助函数不会卡住', body: 'useStore((s) => even(s.n));', top: 'function even(n) { return n ? odd(n - 1) : true; }\nfunction odd(n) { return n ? even(n - 1) : false; }' },
  { name: 'useSyncExternalStore 的订阅函数返回退订函数', body: 'useSyncExternalStore((cb) => { const off = subscribe(cb); return () => off(); }, () => 1);' },
  { name: '别的钩子不查', body: 'useMemo(() => [k], [k]); useState(() => ({}));' },
  { name: 'getState 不是选择器', body: 'useStore.getState().items.filter(Boolean);' },
  { name: '注明后豁免已知误报', body: '// eslint-disable-next-line local/stable-store-selector -- 字符串的 slice 返回原始值\n  useStore((s) => s.title.slice(0, 20));' },
  { name: 'tsx:as 包住原始值', body: 'useStore((s) => s.count as number);', file: TSX },
  { name: 'tsx:非空断言后取原始值', body: 'useStore((s) => s.list!.length);', file: TSX },
  { name: 'tsx:类型断言后兜底写在选择器外', body: '(useStore((s) => s.map[k]) as string[] | undefined) || EMPTY;', file: TSX },
  { name: 'tsx:选择器只有 declare 声明(查不到,不出错)', body: 'useStore(pickDeclared);', top: 'declare function pickDeclared(s: unknown): string[];', file: TSX },
  // 局部变量:再赋值、复合赋值、循环变量、解构赋值
  { name: '局部变量再赋值仍是状态里的值', body: 'useStore((s) => { let x = s.a; if (!x) x = s.b; return x; });' },
  { name: '复合赋值 += 的结果是原始值', body: "useStore((s) => { let text = s.title; text += s.tags.map((t) => '#' + t); return text; });" },
  { name: 'for…of 的循环变量是已有元素', body: 'useStore((s) => { for (const it of Object.values(s.byId)) if (it.on) return it; return null; });' },
  { name: '解构赋值不按右边整体算', body: 'useStore((s) => { let a; [a] = [s.x]; return a; });' },
  { name: '局部变量互相赋值不会卡住', body: 'useStore((s) => { let a = s.x; let b = a; a = b; return a; });' },
  // 包装调用与静态工厂
  { name: 'Object.freeze 包状态里已有的对象', body: 'useStore((s) => Object.freeze(s.cfg));' },
  { name: '小写接收者的 from 是普通方法', body: 'useStore((s) => s.from(k));' },
  // 默认值是原始值;外层函数参数的默认值在一次渲染里是同一个引用
  { name: '解构的默认值是原始值', body: 'useStore((s) => { const { n = 0 } = s; return n; });' },
  { name: '外层函数参数的默认值不算', body: 'useStore((s) => s.x);', top: 'function Outer({ useStore, fallback = [] }) { return useStore((s) => fallback); }' },
  // 参数:调用处传入的值一定有值时不看默认值;辅助函数原样返回传入的已有数据不算
  { name: '辅助函数参数传入模块级常量,默认值不算', body: 'useStore((s) => pick(s, EMPTY));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '辅助函数参数传入字面量,默认值不算', body: 'useStore((s) => pick(s, 0));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '辅助函数参数传入模板字符串,默认值不算', body: 'useStore((s) => pick(s, `${k}`));', top: 'function pick(s, d = []) { return s.x ?? d; }' },
  { name: '辅助函数原样返回传入的状态字段', body: 'useStore((s) => pick(s, s.list));', top: 'function pick(s, d) { return d; }' },
  { name: '辅助函数原样返回传入的组件参数', body: 'useStore((s) => pick(s, k));', top: 'function pick(s, d) { return d; }' },
  { name: 'tsx:this 参数不占实参的位置', body: 'useStore((s: any) => pick(EMPTY));', top: 'function pick(this: void, d: string[] = []) { return d; }', file: TSX },
  { name: 'tsx:实参包类型断言的常量,默认值不算', body: 'useStore((s: any) => pick(s, EMPTY as string[]));', top: 'function pick(s: any, d: string[] = []) { return s.x ?? d; }', file: TSX },
  { name: '辅助函数参数传入 Object.freeze 定义的常量,默认值不算', body: 'useStore((s) => pick(s, FROZEN));', top: 'const FROZEN = Object.freeze([]);\nfunction pick(s, d = []) { return s.x ?? d; }' },
  { name: 'tsx:Object.seal 包带断言的空数组定义的常量,默认值不算', body: 'useStore((s: any) => pick(s, SEALED));', top: 'const SEALED = Object.seal([] as string[]);\nfunction pick(s: any, d: string[] = []) { return s.x ?? d; }', file: TSX },
  // 闭包与选择器自己的参数:钩子总会传入状态,第一个参数的默认值不会生效;外层哪一层都不包含的变量不算
  { name: '选择器第一个参数的默认值不算', body: 'useStore((s = {}) => s);' },
  { name: '局部函数用闭包返回选择器第一个参数,默认值不算', body: 'useStore((s = {}) => { const get = () => s; return get(); });' },
  { name: '局部函数用闭包返回选择器里的已有数据', body: 'useStore((s) => { const list = s.list; const get = () => list; return get(); });' },
  { name: '局部函数用到组件参数,不算', body: 'useStore((s) => { const get = () => k; return get(); });' },
  { name: 'tsx:this 参数不占选择器参数的位置', body: 'useStore(sel);', top: 'function sel(this: void, s: any = {}) { return s; }', file: TSX },
].map((c) => ({ rule: RULE, expect: 0, ...c }));

const DIALOG = [];
for (const name of ['confirm', 'alert', 'prompt']) {
  DIALOG.push({ name: `系统 ${name}`, body: `${name}('x');`, rule: 'no-restricted-globals', expect: 1 });
  for (const object of ['window', 'globalThis', 'self']) {
    DIALOG.push({ name: `${object}.${name}`, body: `${object}.${name}('x');`, rule: 'no-restricted-properties', expect: 1 });
  }
}
DIALOG.push({ name: '别的对象的同名方法', body: "myObj.confirm('x');", rule: 'no-restricted-properties', expect: 0 });
DIALOG.push({ name: '局部同名函数', body: "const confirm = (m) => m; confirm('x');", rule: 'no-restricted-globals', expect: 0 });
DIALOG.push({ name: 'tsx:系统 confirm', body: "confirm('x');", rule: 'no-restricted-globals', expect: 1, file: TSX });
DIALOG.push({ name: 'tsx:window.alert', body: "window.alert('x');", rule: 'no-restricted-properties', expect: 1, file: TSX });

const failures = [];
for (const c of [...MUST, ...MUST_NOT, ...DIALOG]) {
  let messages;
  try {
    messages = lint(c);
  } catch (error) {
    // 规则在这条写法上抛错(如递归不收敛、碰到没有函数体的节点)也算这条失败,并指明是哪一条
    failures.push(`✗ [${c.rule}] ${c.name}:规则抛错:${String(error?.message).split('\n')[0]}\n    ${c.body}`);
    continue;
  }
  // 解析失败、没有配置命中这个文件(ruleId 为空),或探针代码触发了别的规则,都说明探针本身不成立
  const broken = messages.filter((m) => m.fatal || !m.ruleId || m.ruleId !== c.rule);
  const hits = messages.filter((m) => m.ruleId === c.rule);
  const problems = [];
  if (broken.length) problems.push(`探针触发了别的问题:${broken.map((m) => `${m.ruleId || '(无规则)'} ${m.message}`).join(' | ')}`);
  if (hits.length !== c.expect) problems.push(`应报 ${c.expect} 处,实际 ${hits.length} 处`);
  if (hits.some((m) => m.severity !== 2)) problems.push('级别不是 error');
  if (c.rule === RULE && hits.some((m) => m.message !== STORE_MSG)) problems.push('提示文字与规则文件导出的 STORE_MSG 不一致');
  if (problems.length) failures.push(`✗ [${c.rule}] ${c.name}:${problems.join(';')}\n    ${c.body}`);
}

// 覆盖面。ESLint 默认会检查 .js / .mjs / .cjs:规则块的 files 没列到的这类文件只套默认配置,零条规则生效
// (src/genui/contract.mjs 曾经如此);.ts / .mts 这类默认不查的类型没列到时,Linter 报「没有匹配的配置」。两种都算失败。
// 确实不该检查的文件写进 EXEMPT(相对 client 的路径)并注明原因。
const EXEMPT = new Set([]);
const CODE_FILE = /\.[cm]?[jt]sx?$/;
const TS_FILE = /\.[cm]?tsx?$/;
let tracked;
try {
  tracked = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: CLIENT, encoding: 'utf8' })
    .split('\0').filter((f) => CODE_FILE.test(f) && !EXEMPT.has(f));
} catch (e) {
  console.log(`✗ 覆盖面:git ls-files 失败,无法枚举 client/src 下的文件(${String(e.message).split('\n')[0]})`);
  process.exit(2);
}
if (!tracked.length) {
  console.log('✗ 覆盖面:client/src 下没有枚举到被 git 跟踪的代码文件');
  process.exit(2);
}
// 一处条件里调用的钩子、一个返回新数组的选择器、一次系统确认框;js 系文件再加一个未定义的名字
const COVERAGE_BODY = [
  "import { useEffect } from 'react';",
  'export function Probe({ useStore, cond }) {',
  '  if (cond) useEffect(() => {}, []);',
  '  useStore((s) => s.list || []);',
  "  confirm('x');",
  '  return null;',
  '}',
  '',
].join('\n');
const coverageByExt = {};
for (const file of tracked) {
  const ts = TS_FILE.test(file);
  const expected = ['react-hooks/rules-of-hooks', RULE, 'no-restricted-globals', ...(ts ? [] : ['no-undef'])];
  const messages = linter.verify(COVERAGE_BODY + (ts ? '' : '__lint_probe_undefined__;\n'), config, { filename: join(CLIENT, file) });
  const problems = [];
  const broken = messages.filter((m) => m.fatal || !m.ruleId || !expected.includes(m.ruleId));
  if (broken.length) problems.push(`探针触发了别的问题:${broken.map((m) => `${m.ruleId || '(无规则)'} ${m.message}`).join(' | ')}`);
  for (const rule of expected) {
    const hits = messages.filter((m) => m.ruleId === rule);
    if (hits.length !== 1 || hits[0].severity !== 2) problems.push(`${rule} 应报 1 处 error,实际 ${hits.length} 处`);
  }
  if (problems.length) failures.push(`✗ [覆盖面] ${file}:${problems.join(';')}`);
  const ext = file.slice(file.lastIndexOf('.'));
  coverageByExt[ext] = (coverageByExt[ext] || 0) + 1;
}

const total = MUST.length + MUST_NOT.length + DIALOG.length;
const coverage = Object.entries(coverageByExt).sort().map(([ext, n]) => `${ext} ${n}`).join(' / ');
for (const f of failures.slice(0, 40)) console.log(f);
if (failures.length > 40) console.log(`……另 ${failures.length - 40} 条失败未列出`);
console.log(`check-eslint-store-selector:必须报 ${MUST.length} 条、不许报 ${MUST_NOT.length} 条、系统对话框 ${DIALOG.length} 条,共 ${total} 条;覆盖面 ${tracked.length} 个文件(${coverage});失败 ${failures.length} 条`);
process.exit(failures.length ? 1 : 0);
