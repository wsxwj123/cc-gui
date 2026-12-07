// 最小 ESLint 配置:只开【能防运行时崩溃/白屏】的规则,不开缩进/引号等风格噪音。
// 起因:0.2.244 把 isStreaming 用进了没有该 prop 的 TodoChecklist 组件 → 引用未定义变量 →
// 生产整页白屏,而 vite build 编译不报、dev 版 React 只 warn 不白屏,两层掩盖没提前抓到。
// no-undef 正是静态揪出这类"引用不存在的标识符"的规则。用法:cd client && npx eslint src
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

// 系统的确认框 / 提示框 / 输入框在 Tauri 的 WKWebView(mac)与 WebView2(win)里不起作用:confirm 直接返回假值,
// 删除一类按钮「点了没反应」;alert 什么都不显示。确认一律用 utils/confirmDialog.jsx 的 await confirmDialog(msg, { danger: true }),
// 提示用 toast 或行内文案。
const NATIVE_DIALOG_MSG = {
  confirm: '应用里用不了系统确认框:改用 utils/confirmDialog.jsx 的 await confirmDialog(msg)',
  alert: '应用里用不了系统提示框:改用 toast 或行内文案',
  prompt: '应用里用不了系统输入框:改用应用内的输入组件',
};

// 状态选择器(Zustand 5 的 useStore / useXsStore,以及 useSyncExternalStore 的快照函数)每次返回新数组 / 新对象,
// React 会判定快照不稳定 → 无限重渲染(生产构建报 #185)→ 整页白屏,控制台没有别的线索。
// 改法:选原始值,兜底写在选择器外面,如 useStore((s) => s.x[k]) || EMPTY_ARRAY;组合多个字段用 useShallow 包一层。
const STORE_HOOK = 'CallExpression[callee.name=/^use\\w*Store$/] > ArrowFunctionExpression';
const NEW_REF = '/^(ArrayExpression|ObjectExpression|NewExpression)$/';
const NEW_REF_METHOD = '/^(map|filter|slice|concat|flatMap|toSorted|toReversed|toSpliced|keys|values|entries|from|assign)$/';
const STORE_MSG = '选择器不能每次返回新数组 / 新对象(会无限重渲染、整页白屏):选原始值,兜底写在选择器外,组合多个字段用 useShallow';
// 一个表达式每次求值都得到新引用的几种写法;p 是该表达式在节点上的属性名(表达式体是 body,块体里 return 的是 argument)
const NEW_REF_SHAPES = (p) => [
  `[${p}.type=${NEW_REF}]`, // [..] / {..} / new X()
  `[${p}.type='LogicalExpression'][${p}.right.type=${NEW_REF}]`, // x || [] / x ?? {} / ok && []
  `[${p}.type='LogicalExpression'][${p}.right.type='CallExpression'][${p}.right.callee.property.name=${NEW_REF_METHOD}]`, // x && x.map(..)
  `[${p}.type='LogicalExpression'][${p}.right.type='ChainExpression'][${p}.right.expression.callee.property.name=${NEW_REF_METHOD}]`, // x && x?.map(..)
  `[${p}.type='CallExpression'][${p}.callee.property.name=${NEW_REF_METHOD}]`, // x.map(..) / Object.keys(..)
  `[${p}.type='ChainExpression'][${p}.expression.callee.property.name=${NEW_REF_METHOD}]`, // x?.filter(..)
  `[${p}.type='ConditionalExpression'][${p}.consequent.type=${NEW_REF}]`, // c ? [] : x
  `[${p}.type='ConditionalExpression'][${p}.alternate.type=${NEW_REF}]`, // c ? x : {}
];
const STORE_SELECTORS = [
  ...NEW_REF_SHAPES('body').map((s) => STORE_HOOK + s), // (s) => 表达式
  ...NEW_REF_SHAPES('argument').map((s) => `${STORE_HOOK} > BlockStatement > ReturnStatement${s}`), // (s) => { return 表达式; }
];

export default [
  {
    files: ['src/**/*.{js,jsx}'],
    // exhaustive-deps 关了 → 那些 `// eslint-disable-next-line react-hooks/exhaustive-deps`
    // 注释变"未使用",不报 warning(它们是刻意保留的,将来若开该规则仍有效)。
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { 'react-hooks': reactHooks },
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: {
        ...globals.browser,
        __BUILD_VERSION__: 'readonly', // vite 构建期烤入的全局
        process: 'readonly',
      },
    },
    rules: {
      // ★ 揪未定义变量(白屏根因那类)——这次 TodoChecklist 就是它能抓的。
      'no-undef': 'error',
      // hooks 顺序违规(条件里调 hook / 早 return 在 hook 前)= 运行时崩,值得防。
      'react-hooks/rules-of-hooks': 'error',
      // 下面两条【关掉】:噪音,不防崩。
      // - exhaustive-deps:依赖数组建议,本项目大量刻意省略依赖(有 disable 注释),不报。
      // - no-use-before-define:React 里 ref/函数提升后用是常见且安全的写法,误报一堆。
      'react-hooks/exhaustive-deps': 'off',
      // 系统确认框 / 提示框 / 输入框(说明见文件开头)
      'no-restricted-globals': ['error', ...Object.entries(NATIVE_DIALOG_MSG).map(([name, message]) => ({ name, message }))],
      'no-restricted-properties': ['error', ...['window', 'globalThis', 'self'].flatMap((object) =>
        Object.entries(NATIVE_DIALOG_MSG).map(([property, message]) => ({ object, property, message })))],
      // 状态选择器返回新引用(说明见文件开头;写法清单见 STORE_SELECTORS)
      'no-restricted-syntax': ['error', ...STORE_SELECTORS.map((selector) => ({ selector, message: STORE_MSG }))],
    },
  },
];
