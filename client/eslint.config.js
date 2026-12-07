// 最小 ESLint 配置:只开【能防运行时崩溃/白屏】的规则,不开缩进/引号等风格噪音。
// 起因:0.2.244 把 isStreaming 用进了没有该 prop 的 TodoChecklist 组件 → 引用未定义变量 →
// 生产整页白屏,而 vite build 编译不报、dev 版 React 只 warn 不白屏,两层掩盖没提前抓到。
// no-undef 正是静态揪出这类"引用不存在的标识符"的规则。用法:cd client && npx eslint src
import tsParser from '@typescript-eslint/parser';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import stableStoreSelector from './eslint-rules/stable-store-selector.js';

// 系统的确认框 / 提示框 / 输入框在 Tauri 的 WKWebView(mac)与 WebView2(win)里不起作用:confirm 直接返回假值,
// 删除一类按钮「点了没反应」;alert 什么都不显示。确认一律用 utils/confirmDialog.jsx 的 await confirmDialog(msg, { danger: true }),
// 提示用 toast 或行内文案。
const NATIVE_DIALOG_MSG = {
  confirm: '应用里用不了系统确认框:改用 utils/confirmDialog.jsx 的 await confirmDialog(msg)',
  alert: '应用里用不了系统提示框:改用 toast 或行内文案',
  prompt: '应用里用不了系统输入框:改用应用内的输入组件',
};

// 状态选择器每次返回新数组 / 新对象 → 无限重渲染、整页白屏。查法、范围与已知误报见 eslint-rules/stable-store-selector.js。
const localRules = { rules: { 'stable-store-selector': stableStoreSelector } };

// js / jsx / mjs 与 ts / tsx 两个规则块共用的语言选项与规则。
// ESLint 默认会检查 .js / .mjs / .cjs:新增的源码文件类型若不在下面两个块的 files 里,只套默认配置,一条规则都不生效。
// tests/unit/check-eslint-store-selector.mjs 逐个检查 src 下被 git 跟踪的代码文件,有文件没被覆盖就失败。
const LANGUAGE_OPTIONS = {
  ecmaVersion: 2022,
  sourceType: 'module',
  parserOptions: { ecmaFeatures: { jsx: true } },
  globals: {
    ...globals.browser,
    __BUILD_VERSION__: 'readonly', // vite 构建期烤入的全局
    process: 'readonly',
  },
};
const SHARED_RULES = {
  // 系统确认框 / 提示框 / 输入框(说明见文件开头)
  'no-restricted-globals': ['error', ...Object.entries(NATIVE_DIALOG_MSG).map(([name, message]) => ({ name, message }))],
  'no-restricted-properties': ['error', ...['window', 'globalThis', 'self'].flatMap((object) =>
    Object.entries(NATIVE_DIALOG_MSG).map(([property, message]) => ({ object, property, message })))],
  // 状态选择器返回新引用(说明见 eslint-rules/stable-store-selector.js)
  'local/stable-store-selector': 'error',
  // hooks 顺序违规(条件里调 hook / 早 return 在 hook 前)= 运行时崩,值得防。
  'react-hooks/rules-of-hooks': 'error',
};

export default [
  {
    // .mjs 目前只有 src/genui/contract.mjs(给裸 node 调的纯逻辑契约模块),与 js 文件同样检查。
    files: ['src/**/*.{js,jsx,mjs}'],
    // exhaustive-deps 关了 → 那些 `// eslint-disable-next-line react-hooks/exhaustive-deps`
    // 注释变"未使用",不报 warning(它们是刻意保留的,将来若开该规则仍有效)。
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { 'react-hooks': reactHooks, local: localRules },
    languageOptions: LANGUAGE_OPTIONS,
    rules: {
      // ★ 揪未定义变量(白屏根因那类)——这次 TodoChecklist 就是它能抓的。
      'no-undef': 'error',
      // 下面两条【关掉】:噪音,不防崩。
      // - exhaustive-deps:依赖数组建议,本项目大量刻意省略依赖(有 disable 注释),不报。
      // - no-use-before-define:React 里 ref/函数提升后用是常见且安全的写法,误报一堆。
      'react-hooks/exhaustive-deps': 'off',
      ...SHARED_RULES,
    },
  },
  {
    // ts / tsx(目前都在 src/genui):换用 TypeScript 解析器,只开上面共用的规则。
    // no-undef 不开:类型位置的名字(如 React 命名空间)会被误报,这类名字由 TypeScript 自己检查。
    // exhaustive-deps 同样不开;这些文件里的 `// eslint-disable-next-line react-hooks/exhaustive-deps` 注释照旧有效。
    files: ['src/**/*.{ts,tsx}'],
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { 'react-hooks': reactHooks, local: localRules },
    languageOptions: { ...LANGUAGE_OPTIONS, parser: tsParser },
    rules: SHARED_RULES,
  },
];
