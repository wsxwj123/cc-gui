#!/usr/bin/env node
// r151b T-X0:跨会话通信「总开关关 = 界面无新元素」基线(真组件渲染:esbuild 打包 + react-dom/server)。
// 改动前(master 960965f6,工作树尚未改任何产品代码)录制;实现落地后不得重录。
// 一期要往下面三个宿主组件里加元素(INTERFACE X.3.4):助手回复操作行的转发按钮(TurnBubble)、输入框上方的卡片区
// (ChatInput)、侧栏会话行 / 折叠项目行的待处理条数(UnifiedSidebar)。总开关关着(store 默认状态,没有任何跨会话数据)时,
// 这三个组件渲染出来的 HTML 必须与改动前逐字相同,且不出现任何 xs-* / xsession-* 测试标识。
// 设置页里放总开关的那个块不在本基线内(开关本身必须一直可见,才能被打开)。
// 无 client/node_modules(裸检出)时明确跳过并打印,不静默转绿。
// node tests/unit/check-r151b-baseline-ui.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const clientDir = join(root, 'client');
const requireCjs = createRequire(import.meta.url);

// ── 浏览器全局的最小替身:只为让被打包进来的模块顶层代码能执行;渲染走 react-dom/server,不触发任何副作用 ──
{
  const mem = new Map();
  const storage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => { mem.set(k, String(v)); },
    removeItem: (k) => { mem.delete(k); },
    clear: () => mem.clear(),
  };
  const noop = () => {};
  const el = () => ({
    style: {}, classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, removeAttribute: noop, getAttribute: () => null, appendChild: noop, removeChild: noop,
    addEventListener: noop, removeEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
  });
  globalThis.window = globalThis;
  Object.assign(globalThis, {
    localStorage: storage, sessionStorage: storage,
    addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
    location: { href: 'http://127.0.0.1:6999/', origin: 'http://127.0.0.1:6999', protocol: 'http:', host: '127.0.0.1:6999', hostname: '127.0.0.1', port: '6999', pathname: '/', search: '', hash: '', reload: noop, assign: noop, replace: noop },
    history: { pushState: noop, replaceState: noop, state: null },
    requestAnimationFrame: (f) => setTimeout(f, 0), cancelAnimationFrame: (t) => clearTimeout(t),
    document: { documentElement: el(), body: el(), head: el(), createElement: el, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener: noop, removeEventListener: noop, visibilityState: 'visible', hidden: false, cookie: '', compatMode: 'CSS1Compat' },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  });
  try { Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node', platform: 'MacIntel', language: 'zh-CN', clipboard: { writeText: async () => {} } }, configurable: true }); } catch { /* */ }
  // 渲染期间禁止任何网络请求(SSR 不跑 effect;真有人在渲染路径上发请求就让它显形)
  globalThis.fetch = async (url) => { throw new Error(`check-r151b-baseline-ui:渲染期间不应发请求 ${url}`); };
}

async function loadRenderer() {
  let esbuild;
  try {
    esbuild = requireCjs(join(clientDir, 'node_modules/esbuild'));
    requireCjs(join(clientDir, 'node_modules/react-dom/server'));
  } catch {
    return null;
  }
  const work = mkdtempSync(join(tmpdir(), 'cgui-r151b-ui-'));
  const entry = join(work, 'entry.jsx');
  const src = (p) => JSON.stringify(join(clientDir, 'src', p));
  writeFileSync(entry, [
    "import React from 'react';",
    "import { renderToStaticMarkup } from 'react-dom/server';",
    `import { TurnBubble, ToolCallsGroup } from ${src('components/TurnBubble.jsx')};`,
    `import { ChatInput } from ${src('components/ChatInput.jsx')};`,
    `import { UnifiedSidebar } from ${src('components/UnifiedSidebar.jsx')};`,
    `import { useStore } from ${src('stores/sessionStore.js')};`,
    'export { useStore };',
    'const noop = () => {};',
    'export const renderTurn = (turn) => renderToStaticMarkup(React.createElement(TurnBubble, { turn, onRetry: noop, onRetryTool: noop, onFork: noop }));',
    // r162:聊天模式 / 旧形态数据下的工具分组(ToolCallsGroup)直接渲染,给「折叠行去灰条」补上这个组件的真渲染覆盖
    'export const renderToolGroup = (toolCalls) => renderToStaticMarkup(React.createElement(ToolCallsGroup, { toolCalls, onRetryTool: noop }));',
    'export const renderInput = (props) => renderToStaticMarkup(React.createElement(ChatInput, { onSend: noop, onStop: noop, ...props }));',
    'export const renderSidebar = () => renderToStaticMarkup(React.createElement(UnifiedSidebar));',
  ].join('\n'));
  // vite 的 `?raw` 导入:按文件全文字符串加载(同 helpers/vite-raw-hooks.mjs 的口径)
  const rawPlugin = {
    name: 'r151b-raw',
    setup(build) {
      build.onResolve({ filter: /\?raw$/ }, (a) => ({ path: join(a.resolveDir, a.path.replace(/\?raw$/, '')), namespace: 'r151b-raw' }));
      build.onLoad({ filter: /.*/, namespace: 'r151b-raw' }, (a) => ({ contents: readFileSync(a.path, 'utf8'), loader: 'text' }));
    },
  };
  await esbuild.build({
    entryPoints: [entry], bundle: true, format: 'cjs', platform: 'node', outfile: join(work, 'bundle.cjs'), jsx: 'automatic',
    nodePaths: [join(clientDir, 'node_modules')], plugins: [rawPlugin], logLevel: 'silent',
    loader: { '.js': 'jsx', '.css': 'empty', '.woff': 'empty', '.woff2': 'empty', '.ttf': 'empty', '.svg': 'empty', '.png': 'empty', '.md': 'text' },
  });
  const mod = requireCjs(join(work, 'bundle.cjs'));
  return { ...mod, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

const testids = (html) => [...new Set([...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]))].sort();
const cguiMarks = (html) => [...new Set([...html.matchAll(/data-cgui="([^"]+)"/g)].map((m) => m[1]))].sort();
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const XS_ID = /^(xs-|xsession-)/;

// ── 改动前录下的基线 ──────────────────────────────────────────────────────────────
const RECORD = process.env.R151B_PRINT_OBSERVED === '1'; // 只用于首次录制时打印观测值;录完写死在下面,之后不要再用它重录
const EXPECTED = {
  // r151n:操作行「重做/分叉」标签新增 cgui-action-label class(分屏图标化的 CSS 钩子),纯 class 增加,
  // 文本/testid/cgui 不变;r151n 锁定验收 S1 覆盖真实渲染行为。
  // r325 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① 模块 1/5: TurnBubble 默认无头像极简流 + 紧凑纯文字底行与 turn-actions 操作组 + 外层补齐 data-cgui="message-assistant",
  //      turn-text 3522→2948、turn-tool 4540→3966、tool-group 728→731(rem 字号类);
  //   ② 模块 10: 独立 EffortSelector 合并入复合 ModelSelector 轻菜单第 2 行,常态弹窗未开时 input-idle/input-streaming
  //      cgui 集合不再含独立 effort-selector,渲染长度 5596→4587、6211→5203;
  //   ③ 模块 1/3: UnifiedSidebar 字体迁 rem + 项目名/会话名层级分层 + 行尾新增 session-row-time,
  //      sidebar 11208→11795、sidebar-collapsed 8743→8784。
  // r352 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① M1/M3: TurnBubble 正文/思考/工作组头行统一语义字阶 var(--fs-prose) 与 var(--lh-prose),
  //      工作组摘要支持动作化汇总与 .cgui-fold-summary-fade;
  //   ② M10: ChatInput 底部提示行升级为紧凑只读目录/分支信息行 + 本地运行提示;
  //   ③ M10: UnifiedSidebar 顶栏独立 data-tour="sidebar-wt" 按钮迁入 SidebarViewMenu 菜单,
  //      项目行隔离标识去生僻字符 ⎇ 改 <GitBranch />,sidebar 14883→14396、sidebar-collapsed 8672→8083;
  //      所有场景 testid 与 cgui 集合完全不变且零 xs-*/xsession-* 标识。
  // r352 视觉精修同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① Tailwind v3 `text-[var(--fs-*)]` 迁 `text-[length:var(--fs-*)]`（每处 +7 字节）：
  //      turn-text 2998→3005(+7)、turn-tool 3769→3790(+21)、tool-group 362→369(+7)、
  //      input-idle 5101→5108(+7)、input-streaming 5717→5724(+7)；
  //   ② UnifiedSidebar 2 处 `length:`(+14) 与搜索框占位符精简为「搜索工作区 / 会话 / 消息…」（-10），净 +4：
  //      sidebar 14396→14400、sidebar-collapsed 8083→8087；testid 与 cgui 集合完全不变。
  // r354 M3 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   消息底栏全宽度统一 28×28 纯图标方钮 + 14px 图标（移除文字标签与 ghost slot）+ 四段容器查询外框（-463 字节）:
  //   turn-text 3005→2542、turn-tool 3790→3327；其余 5 场景零字节变动，全部 7 场景 testid/cgui 集合完全不变。
  'turn-text': { testids: ['turn-actions'], cgui: ['message-assistant'], len: 2542, sha: 'cdb44d267adfc947' },
  // r152c 重录:折叠条头行改版——可见文字只剩标题、计数挪进 title、去掉左侧 chevron 与左边线、
  // 新增 data-strip-title / data-strip-caret(实心三角 svg);testid/cgui 不变,r152c 验收 C1–C11 覆盖真实渲染。
  // ui-live-line-v2 重录:过程组折叠行文案改版——含工具的组由「N 次工具调用」改为「<本组最后一次工具调用的标题> · N 次工具调用」;
  // 本场景的工具是 Read a.txt,标题「读取 a.txt」(8 字)加分隔「 · 」(3 字),渲染结果恰好多 11 个字(5764→5775),
  // 其余五个场景的长度与指纹都不变;ui-live-line-v2 验收 L / U 覆盖真实渲染。
  // r157 重录:过程组(WorkGroup)新增观测锚点与几个 class——根元素加 data-work-group / data-work-group-state / data-work-group-live,
  // 头行按钮加 type="button" / data-work-group-head / aria-expanded,按钮 class 加 min-w-0、摘要 span 加 min-w-0 truncate;
  // 共多 164 个字符(5775→5939)。已证明只差这些:把新渲染里的这三处原样还原后,长度 5775、指纹 6890473d8f573d63 与旧基线逐字相同;
  // 其余五个场景的长度与指纹都不变。r157 验收 B1–B15 覆盖真实渲染。
  // r158 重录(用户 2026-11-07 追加「所有折叠行都不要展开箭头」「折叠行和正文靠颜色区分」):
  // 过程条摘要行去掉整个 data-strip-caret 实心三角 span(含 svg),工作组头去掉 Chevron svg;
  // 两个头行按钮 class 加 cg-fold / cursor-pointer,内部图标与文字去掉 text-ink-soft / text-ink-muted(改继承 .cg-fold 淡色)。
  // 渲染结果 5939→5313;testid / cgui 集合不变,其余五个场景的长度与指纹都不变。
  // r158 验收 B4 / B16 与 r152c C5 / C6 / C10 / C11 覆盖真实渲染;源码锁见 check-r158-no-fold-arrows。
  // r159 重录(用户 2026-11-07「回复最上面的工具调用总栏不需要了」):过程条摘要行 <button data-strip="head">…</button>
  // 整个不再渲染。已证明只差这一处:用改动前的 TurnBubble.jsx 渲染同一场景(5313 / 4965e9385e3b6bd9),
  // 把其中那个 757 字符的摘要行按钮原样删掉后,与新渲染结果逐字相同(4556 / 0b260df7978255d7);
  // testid / cgui 集合不变,其余五个场景的长度与指纹都不变。r159 验收 A1–A4 覆盖真实渲染。
  // r162 重录(用户 2026-11-09「折叠行左边的灰色竖条不要」):过程组(WorkGroup)根元素去掉 class="border-l-2 border-canvas-deep/40"
  // (整条 class 属性不再渲染,少 41 个字符),头行按钮 class 的 w-full → w-[calc(100%+0.375rem)]、pl-3 pr-3 → -ml-1.5 pl-1.5 pr-3、
  // rounded-r-md → rounded-md(多 25 个字符),渲染结果 4556→4540(净少 16)。已证明只差这两处:把新渲染里这两处原样还原后,
  // 长度 4556、指纹 0b260df7978255d7 与旧基线逐字相同;testid / cgui 集合不变,其余五个场景的长度与指纹都不变。
  // 源码锁见 check-r162-fold-no-bar,r162 验收 F1–F3(r157-live-line 套件)覆盖真实渲染。
  // r349 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① M6: WorkGroup / ToolCallsGroup 折叠头行去前置 <Wrench /> 图标且字号升至 0.8125rem,
  //      turn-text 逐字不变(2967),turn-tool 3985→3607,tool-group 731→318;
  //   ② M3: ChatInput 升级为 .cgui-cds-card 悬浮一体笺 + 顶缘拖拽柄(composer-height-resizer) + 单行状态胶囊轨
  //      (composer-status-pills) + 向上抽屉栈锚点(upward-drawer-stack),input-idle 4587→4982(+395)、input-streaming 5203→5598(+395);
  //   ③ M4: UnifiedSidebar 「工作区」标题与 4 枚纯 SVG 图标头行置搜索框上方、激活行迁 .cgui-cds-soft,
  //      sidebar 15212→14883、sidebar-collapsed 8921→8672,testid/cgui 集合完全不变。
  // r361b 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   WorkGroup 根容器增挂 .cgui-wg-head-scope 容器查询作用域，头行改 flex 平级承载左侧标题按钮与兄弟行末缩略条；
  //   turn-tool 3327→3419(+92)，其余 6 场景零字节变动，全部 7 场景 testid/cgui 集合完全不变。
  'turn-tool': { testids: ['turn-actions'], cgui: ['message-assistant'], len: 3419, sha: 'b0db70d191078e20' },
  // r354 M1 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ToolCallsGroup / ChatInput / UnifiedSidebar / SessionItem 升级语义字阶 text-[length:var(--fs-*)] + 显式 leading-*
  //   与图标收敛至 14/16px，全部 7 场景 testid/cgui 集合完全不变且零 xs-*/xsession-* 标识。
  'tool-group': { testids: [], cgui: [], len: 404, sha: '231af073c4dbcb6c' },
  // 版式 C 重录(0.2.479;只读渲染,三个场景 turn-text / turn-tool / tool-group 的长度与指纹逐字不变):
  //   ① 输入框上方新增「会话监控」开关(测试标识 session-monitor-toggle);权限模式选择器移到顶栏,只有手机端
  //      (mobileChrome)才留在输入框,故 input-idle / input-streaming 少了 mode-selector 挂点与 permission-mode-selector
  //      测试标识、新增 session-monitor-toggle;渲染长度 3333→3111、4099→3877,指纹按新渲染重录。
  //   ② 侧栏头部按组级原子退化改版(SidebarViewMenu 由图标改为带文字的「平铺/分组」按钮,新增「WT」显示/隐藏 Worktree
  //      按钮,「添加工作区」加「新建」文字),sidebar 8345→9575、sidebar-collapsed 6056→7286;testid / cgui 集合不变。
  // r251 重录(权限模式/思考强度迁回输入框工具行;只读渲染,其余五个场景 turn-text / turn-tool / tool-group / sidebar /
  //   sidebar-collapsed 的长度与指纹逐字不变):桌面输入框恢复恒渲染 PermissionModeSelector(data-cgui="mode-selector",
  //   data-testid="permission-mode-selector")并在其右侧加挂 EffortSelector(data-cgui="effort-selector",仅桌面 !mobileChrome),
  //   故 input-idle / input-streaming 的 testid 与 cgui 集合各增两项,渲染长度 3111→5228、3877→5994,指纹按新渲染重录。
  // 总开关关时的原有守卫(不得出现 xs-* / xsession-* 测试标识)照旧生效。
  // r275/r277 重录(只读渲染,三个场景 turn-text / turn-tool / tool-group 的长度与指纹逐字不变):
  //   ① r275 将 data-cgui="sidebar" 移至外层 <aside> 以统管左侧快捷面板与工作区树,故 UnifiedSidebar 独立渲染少
  //      sidebar 挂点(20 字符:9575→9555、7286→7266);
  //   ② r277 为桌面输入框工具行补充窄屏自适应类 cgui-composer-spacer / cgui-action-label 与模型选择槽位挂载,
  //      input-idle 5228→5249、input-streaming 5994→6051;总开关关时不得出现 xs-* / xsession-* 守卫照旧生效。
  // r295 重录(只读渲染,五个场景 turn-text / turn-tool / tool-group / input-idle / input-streaming 的长度与指纹逐字不变):
  //   左侧栏顶部工具栏新增「多选」批量删除会话切换按钮(data-testid="sidebar-batch-delete-toggle",含 disabled 态样式,共 +791 字符),
  //   sidebar 9555→10346、sidebar-collapsed 7266→8057(差值均为 +791,非多选态下会话行 0 字节变动);
  //   总开关关时不得出现 xs-* / xsession-* 守卫照旧生效。
  // r299 同步(只读渲染,三个场景 turn-text / turn-tool / tool-group 的长度与指纹逐字不变):
  //   ① 合并 r285 侧栏滚动容器新增 `relative `(+9 字节):sidebar 10346→10355、sidebar-collapsed 8057→8066;
  //   ② r299 修复 288px 窄分屏下输入框选择器按钮 SVG 溢出边框,为 PermissionModeSelector(+69 字节)与 EffortSelector(+60 字节)
  //      补齐 min-w-0 / max-w-full / overflow-hidden / shrink-0 / truncate 纯样式类(共 +129 字节):
  //      input-idle 5249→5378、input-streaming 6051→6180;testid / cgui 集合不变,总开关关时不得出现 xs-* / xsession-* 守卫照旧生效。
  // r302 同步(只读渲染,五个场景 turn-text / turn-tool / tool-group / input-idle / input-streaming 的长度与指纹逐字不变):
  //   侧栏视图按钮补充 data-testid="sidebar-view-menu-btn" 与筛选状态徽标容器(+648 字节,sidebar 10355→11003、
  //   sidebar-collapsed 8066→8714,差值完全相等且非置顶态下会话行 0 字节变动;seed 补齐 hiddenProjects:[] 对齐水合后挂载态);
  //   总开关关时不得出现 xs-* / xsession-* 守卫照旧生效。
  // r323/r324/r324b 同步(只读渲染,三个场景 turn-text / turn-tool / tool-group 的长度与指纹逐字不变):
  //   ① r323/r324 通用悬停与高度/圆角样式收敛导致 input-streaming 6180→6211(+31 字节)、sidebar-collapsed 8714→8743(+29 字节);
  //   ② r324b 将 ChatInput send-btn 改为圆角矩形「发送 + 图标」钮并补 type="button"/aria-label/whitespace-nowrap(+187 字节),
  //      叠加 ① 共 +218 字节:input-idle 5378→5596;
  //   ③ r324b 为 SessionItem 的 session-actions 补 md:group-focus-within:opacity-100 及按钮 type/aria-label/aria-expanded(每行 +88 字节 × 2 = +176 字节),
  //      叠加 ① 共 +205 字节:sidebar 11003→11208;testid / cgui 集合完全不变,总开关关时不得出现 xs-* / xsession-* 守卫照旧生效。
  // r325b 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① C6 字体规范: ChatInput 药丸容器与 UnifiedSidebar 徽标去掉非代码 font-mono 改 font-body,
  //      input-idle/input-streaming 指纹更新(长度与 testid/cgui 集合不变);
  //   ② C3/C4 侧栏精修: 项目文件夹名 font-normal + 会话行新增桌面悬停快捷归档/删除钮
  //      (session-quick-archive-btn / session-quick-delete-btn),sidebar 11795→14897、sidebar-collapsed 8784→8780。
  // r342 同步(只读渲染,除 sidebar 外其余 6 场景长度与指纹逐字不变,总开关关时零 xs-*/xsession-* 守卫照旧生效):
  //   会话行快捷归档钮改用细线梯形盒带向下箭头图标 ArchiveBoxDown(含 data-icon="archive-box-down" 与 4 个线框元素)
  //   且 aria-label/title 改为「归档对话」,每行 +87 字节 × 2 = +174 字节:sidebar 15038→15212,testid/cgui 集合不变。
  // r355 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   ① R355-13: ChatInput 向上抽屉栈拆分内层 <aside class="cgui-upward-drawer-scroll"> 并移除外层失效动态 pointer-events-none
  //      (净 +29 字节): input-idle 5198→5227、input-streaming 5842→5871;
  //   ② R355-03: SessionItem 悬停操作组改全行高贴右实底并移除淡入 transition-opacity(2 行 × -19 = -38 字节):
  //      sidebar 14644→14606; 其余 4 场景零字节变动,全部 7 场景 testid/cgui 集合完全不变。
  // r361a 同步(只读渲染,总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效):
  //   P0-QUEUE-01: ChatInput 运行中工具行新增主次双操作按钮（composer-busy-primary-btn / composer-busy-secondary-btn），
  //   支持默认「排队/并入」一键切换；其余 6 场景（turn-text/turn-tool/tool-group/input-idle/sidebar/sidebar-collapsed）零字节变动。
  // r385 重录：F1 收起态胶囊按钮去掉边框/底色类名（input-idle 5227→5186，sha 7205dcd11f07887e 重录）；
  //   B3 去掉运行中「并入/入队」按钮 → input-streaming 不再有 composer-busy-primary-btn/secondary-btn 与 queue-btn（7010→5050，sha 5e3068cb6f3bd6b9 重录）；其余场景零变动。
  // r396 同步（只读渲染，总开关关时零 xs-*/xsession-* 测试标识守卫照旧生效）：
  //   FEAT-02/FEAT-04：session-monitor-toggle 新增 relative 与 aria-label、胶囊条挂 data-prio-* 退化标记（input-idle 5186→5237，input-streaming 5050→5101）；
  //   全部 7 场景 testid / data-cgui 集合不变，其余 5 场景零字节变动。
  'input-idle': { testids: ['composer-height-resizer', 'permission-mode-selector', 'session-monitor-toggle', 'upward-drawer-stack'], cgui: ['attach-btn', 'composer', 'composer-card', 'composer-input', 'composer-status-pills', 'mode-selector', 'send-btn'], len: 5237, sha: 'accddaa92e6f6e2b' },
  'input-streaming': { testids: ['composer-height-resizer', 'permission-mode-selector', 'session-monitor-toggle', 'upward-drawer-stack'], cgui: ['attach-btn', 'composer', 'composer-card', 'composer-input', 'composer-status-pills', 'mode-selector', 'stop-btn'], len: 5101, sha: 'cf8809f5d4f3336b' },
  sidebar: { testids: ['session-actions-btn', 'session-quick-archive-btn', 'session-quick-delete-btn', 'session-row-time', 'sidebar-batch-delete-toggle', 'sidebar-view-menu-btn'], cgui: ['add-project-btn', 'new-session-btn', 'project-row', 'session-actions', 'session-row', 'sidebar-search'], len: 14606, sha: 'f43b7532cef66011' },
  'sidebar-collapsed': { testids: ['sidebar-batch-delete-toggle', 'sidebar-view-menu-btn'], cgui: ['add-project-btn', 'new-session-btn', 'project-row', 'sidebar-search'], len: 8209, sha: '5124257735b1dcc6' },
};

const renderer = await loadRenderer();
if (!renderer) {
  console.log('! 跳过 check-r151b-baseline-ui:未找到 client/node_modules/esbuild 或 react-dom(裸检出环境)');
  process.exit(0);
}
try {
  const { renderTurn, renderToolGroup, renderInput, renderSidebar, useStore } = renderer;
  const SID1 = 'a1a1a1a1-0000-4000-8000-0000000000a1';
  const SID2 = 'a2a2a2a2-0000-4000-8000-0000000000a2';
  const SID3 = 'a3a3a3a3-0000-4000-8000-0000000000a3';
  const OLD = Date.parse('2020-01-02T03:04:05Z'); // 远在过去:相对时间文案多年内不变,渲染结果稳定
  const P1 = { hash: '-r151b-proj-one', path: '/r151b/proj-one', name: 'proj-one', lastActivity: OLD, sessionCount: 2 };
  const P2 = { hash: '-r151b-proj-two', path: '/r151b/proj-two', name: 'proj-two', lastActivity: OLD - 1000, sessionCount: 1 };
  const sess = (sessionId, projectHash, firstPrompt, t) => ({ sessionId, projectHash, firstPrompt, lastActivity: t, modified: t, mtime: t, messageCount: 4, cwd: projectHash === P1.hash ? P1.path : P2.path });

  const observed = {};
  const record = (name, html) => {
    observed[name] = { testids: testids(html), cgui: cguiMarks(html), len: html.length, sha: sha(html) };
    const xs = observed[name].testids.filter((t) => XS_ID.test(t));
    assert.deepEqual(xs, [], `${name}:总开关关时不得出现跨会话的测试标识`);
  };

  // zustand 5 在服务端渲染时读的是 getInitialState()(useSyncExternalStore 的服务端快照),setState 进不去 ——
  // 所以种数据要同时改初始状态对象与当前状态。
  const seed = (patch) => { Object.assign(useStore.getInitialState(), patch); useStore.setState(patch); };

  // ① 助手回复(转发按钮的宿主):旧形态纯文本一条、有序块(文本 + 工具调用)一条
  const turnText = renderTurn({ uuid: 'r151b-turn-1', sessionId: SID1, role: 'assistant', text: 'R151B 回复正文', thinking: '', toolCalls: [] });
  assert.ok(turnText.includes('R151B 回复正文'), '回复正文确实渲染出来了(否则本场景测不到操作行)');
  record('turn-text', turnText);
  const toolCall = { id: 'toolu_r151b', name: 'Read', input: { file_path: '/r151b/proj-one/a.txt' }, result: { content: 'x' } };
  const turnTool = renderTurn({
    uuid: 'r151b-turn-2', sessionId: SID1, role: 'assistant', text: 'R151B 看过了', thinking: '', toolCalls: [toolCall],
    blocks: [{ type: 'tool_use', toolCall }, { type: 'text', content: 'R151B 看过了' }],
  });
  assert.ok(turnTool.includes('R151B 看过了'), '有序块的正文确实渲染出来了');
  record('turn-tool', turnTool);
  // r162 新增场景:工具分组 ToolCallsGroup(聊天模式 / 旧形态数据里的折叠行)直接渲染。没有旧基线可对照,
  // 所以除了记长度 / 指纹,还直接断言结构:头行文字、没有左侧灰条、头行带 -ml-1.5 pl-1.5。
  const groupCall = { id: 'toolu_r162', name: 'mcp__r162__probe', category: 'call', input: { q: 1 }, result: { content: 'x' } };
  const toolGroup = renderToolGroup([groupCall]);
  assert.ok(toolGroup.includes('1 次工具调用'), 'ToolCallsGroup 的头行确实渲染出来了');
  assert.ok(!toolGroup.includes('border-l-2'), 'r162:ToolCallsGroup 不再有左侧灰条(border-l-2)');
  assert.ok(/-ml-1\.5\s+pl-1\.5/.test(toolGroup) && toolGroup.includes('rounded-md'), 'r162:ToolCallsGroup 头行应带 -ml-1.5 pl-1.5 与 rounded-md');
  record('tool-group', toolGroup);
  // ② 输入框(卡片区的宿主):空闲、运行中
  record('input-idle', renderInput({ sessionId: SID1, permKey: SID1 }));
  record('input-streaming', renderInput({ sessionId: SID1, permKey: SID1, isStreaming: true }));
  // ③ 侧栏(待处理条数的宿主):P1 展开、P2 折叠
  seed({
    hiddenProjects: [],
    projects: [P1, P2],
    sessionsByProject: { [P1.hash]: [sess(SID1, P1.hash, 'R151B 会话一', OLD), sess(SID2, P1.hash, 'R151B 会话二', OLD - 500)], [P2.hash]: [sess(SID3, P2.hash, 'R151B 会话三', OLD - 1000)] },
    expandedProjects: [P1.hash],
    selectedProject: P1,
    selectedSession: null,
  });
  const sidebar = renderSidebar();
  assert.ok(sidebar.includes('R151B 会话一') && sidebar.includes('R151B 会话二'), '展开项目的会话行确实渲染出来了');
  assert.ok(!sidebar.includes('R151B 会话三'), '折叠项目的会话行不渲染');
  record('sidebar', sidebar);
  // 全部折叠
  seed({ expandedProjects: [] });
  const sidebarCollapsed = renderSidebar();
  assert.ok(!sidebarCollapsed.includes('R151B 会话一'), '全部折叠时没有会话行');
  record('sidebar-collapsed', sidebarCollapsed);

  if (RECORD) {
    console.log(JSON.stringify(observed, null, 1));
    console.log('R151B_PRINT_OBSERVED:以上为观测值(未与基线比较)');
  } else {
    for (const [name, want] of Object.entries(EXPECTED)) {
      assert.deepEqual(observed[name].testids, want.testids, `${name}:测试标识集合与改动前相同`);
      assert.deepEqual(observed[name].cgui, want.cgui, `${name}:data-cgui 标记集合与改动前相同`);
      assert.equal(observed[name].len, want.len, `${name}:渲染结果长度与改动前相同`);
      assert.equal(observed[name].sha, want.sha, `${name}:渲染结果与改动前逐字相同`);
    }
    assert.deepEqual(Object.keys(observed).sort(), Object.keys(EXPECTED).sort(), '渲染场景与基线一一对应');
    console.log('PASS check-r151b-baseline-ui');
  }
} finally {
  renderer.cleanup();
}
process.exit(0);
