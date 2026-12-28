// r11-③:AI 提示词生成器(纯函数,node 可测)。三清单全部取既有唯一权威源:
// token = skins.js 白名单(减 v1 拒收)、图标语义名 = iconOverrides.js 注册表、
// 锚点 = skinAnchors.js;皮肤 schema/骨架/明暗规范/{name} 说明内联。
import { SKIN_TOKENS_CLIENT, SKIN_TOKENS_REJECTED_CLIENT } from './skins.js';
import { ICON_SEMANTICS } from './iconOverrides.js';
import { SKIN_ANCHORS } from './skinAnchors.js';

export function buildSkinPrompt() {
  const tokens = SKIN_TOKENS_CLIENT.filter((t) => !SKIN_TOKENS_REJECTED_CLIENT.includes(t));
  const icons = Object.values(ICON_SEMANTICS);
  const anchors = SKIN_ANCHORS.map((a) => `${a.id} — ${a.desc}`);
  return [
    '请为 CC-GUI 生成一套可直接手动导入的自定义皮肤包（打包为 .cguiskin 或 .zip 压缩包，或同名文件夹；无需修改 CC-GUI 源码或内置皮肤）。',
    '无论用户需要纯配色主题、带背景图与自定义图标的视觉皮肤，还是带边框质感、排版微调或动效的完整皮肤，都统一生成这一套皮肤包。',
    '',
    '## 一、必需文件：skin.json（及按需附带的背景图 / SVG 图标）',
    'skin.json 骨架：',
    '```json',
    JSON.stringify({
      format: 'cgui-skin/1', name: '皮肤名(≤40字)', author: '你', base: 'default',
      shared: { vars: { '--radius-panel': '10px' } },
      light: { vars: { '--color-accent': '#5E81AC' }, background: { image: 'bg-light.jpg', overlayOpacity: 0.45, fit: 'cover' } },
      dark: { vars: { '--color-accent': '#88C0D0' }, background: { image: 'bg-dark.jpg' } },
      home: { icon: 'home.svg', greeting: '下午好，{name}' },
      icons: { send: 'icon-send.svg' },
    }, null, 2),
    '```',
    `- 变量白名单（仅以下 ${tokens.length} 个可写，COLOR/LENGTH/SHADOW/BACKDROP 文法，禁 url()/var()）：`,
    tokens.join(', '),
    '- home.greeting ≤60 字符，支持 {name} 占位符（用户未设称呼时该段自动降级）。',
    '- icons 语义名白名单（值 = 包内 svg 文件，≤32KB，禁 script/foreignObject/外链）：',
    icons.join(', '),
    '- 背景图支持 png/jpg/webp/gif，单图 ≤20MB 且任一边 ≤8192px；明暗各配一张，overlay 遮罩自动用主题画布色。',
    '- 明暗规范与强对比度（硬性底线）：light/dark 两块都给（可缺一，缺的回落 shared）；每一块文字区域（正文、侧栏工作区/会话名、顶栏、会话标题栏、快捷面板瓷砖、--glass-bar-bg / --glass-thick-bg 浮层与弹窗、输入框与 placeholder、用户气泡 .chat-user-bubble、按钮与次级说明文字）都必须与紧邻背景保持清晰高对比度（正文与主标题对比度 ≥ 7:1，次要文字与占位符 ≥ 4.5:1），严禁出现字色与底色相近、浅底浅字或黑底黑字看不清的情况；light 模式下禁止给标题栏/浮层/面板底色填深暗色（dark 模式下禁止填浅亮色），带背景图时须用合理的 overlayOpacity 或半透明底衬托住文字确保一眼看清。',
    '- 全界面风格统一（防局部割裂）：所有面板与控件（主区融合顶栏 [data-cgui="topbar"]、左栏顶区 [data-cgui="sidebar-header"]、侧栏 [data-cgui="sidebar"]、通栏新建对话按钮 [data-cgui="sidebar-new-chat"]、工作区新建按钮 [data-cgui="new-session-btn"]、侧栏直列快捷导航 [data-cgui="sidebar"] [data-cgui="panel-dock"] button[aria-pressed] 及 [aria-pressed="true"] 选中态、收起态顶栏紧凑工具钮 [data-cgui="topbar"] [data-cgui="panel-dock"]、右侧各功能面板、弹窗与下拉浮层、输入区 [data-cgui="composer"]、消息气泡）必须保持同一视觉语言并成对设置背景色、文字色、边框色（background / color / border-color）；尤其切勿只给侧栏换深色/木纹而把新建对话按钮 [data-cgui="sidebar-new-chat"] / [data-cgui="new-session-btn"] 或快捷导航留成突兀白底配浅字（新建对话按钮 [data-cgui="sidebar-new-chat"] 与 [data-cgui="new-session-btn"] 必须成对设置背景色、文字色、边框色及 :hover 态，保证文字与底色对比度 ≥ 4.5:1，推荐 ≥ 7:1；快捷导航样式请区分 [data-cgui="sidebar"] [data-cgui="panel-dock"] 与收起态 [data-cgui="topbar"] [data-cgui="panel-dock"]，避免把侧栏全宽样式误套到顶栏 28×28 紧凑工具按钮）。',
    '- 注意：skin.json 中仅声明包内真实存在的文件，未提供的背景图或图标字段直接省略。',
    '',
    '### 首页（新建会话页）与图标表意规范（必读）',
    '- 兼顾两种首页形态：设计皮肤与主题时须同时适配「标准首页（含顶部热力图/近期概览 + 问候语 + 输入框）」与「简洁首页（用户可在主题设置开启，隐藏热力图仅保留问候语与输入框）」；禁止在 skin.css 中用 display: none 强行隐藏热力图，以免覆盖用户开关。',
    '- 背景主体避让与首页可读性：若皮肤含人物形象或核心主视觉背景图，避免把主体压在正中央热力图或输入框位置，优先采用偏侧/上下留白构图并合理设置 overlayOpacity，并在皮肤说明中提示用户可开启「简洁首页」无遮挡展示主题形象；首页样式统一通过 [data-cgui="home"]、[data-cgui="home-greeting"]、[data-cgui="home-input"] 编写，复杂背景图下须为问候文字与 [data-cgui="home-input"] 提供清晰底衬与明暗对比度。',
    '- 元素与图标一眼表意且禁用 emoji（强制）：每个自定义 SVG 图标与界面元素（包括 icons 语义映射、home.icon 以及扩展脚本注入的交互控件）必须与所承载的功能强语义对应，让用户一眼就能看出用途（如发送、停止、附件、新建、播控等采用直观表意图形）；禁止用纯抽象装饰纹样、无含义色块或晦涩符号替代功能图标，禁止遮挡或移除按钮原有的 title / aria-label 与文字标签；全套皮肤（含顶栏标题、问候语 home.greeting、按钮与装饰元素）一律不使用 emoji 表达元素，统一用风格一致的干净 SVG 矢量图形替代。',
    '- 创意自由度与运行护栏：皮肤不限于换色与背景贴图，可自由在 skin.css 与 client.js 中加入交互动效、Canvas 粒子/氛围动画、迷你小游戏（如等待回复时的休闲小游戏）、桌面宠物、音乐/计时挂件等任意创意元素；前提是严格遵守安全黑名单（禁外网/禁用 API）、不遮挡原有对话与按钮交互热区、页面隐藏（document.hidden）时暂停动画循环省电，且所有注入的 DOM、Canvas、事件监听与定时器必须在 window.__cguiSkinDispose 中彻底清理还原。',
    '',
    '## 二、可选扩展文件（仅在需要自定义边框、排版或动效时按需放入同一皮肤包）',
    '- 只要皮肤包内附带了 skin.css、client.js 或 a11y.css 任一扩展文件，必须在 skin.json 顶层写入 "tier": 2（纯配色/配图皮肤包可省略），服务端才会自动收录根目录下的扩展文件。',
    '- 包含扩展文件的皮肤导入后，需开启主题设置 → 皮肤底部的「开发者皮肤(本机)」开关后，其中的扩展样式与脚本才会生效。',
    '- skin.css：样式选择器一律用稳定语义锚点 [data-cgui="…"]，禁止挂 Tailwind 类名（重构即碎）。',
    `- 页面锚点清单（${anchors.length} 个）：`,
    ...anchors.map((a) => `  · ${a}`),
    '- client.js：经典脚本（Blob-URL 注入）；禁 fetch/XMLHttpRequest/WebSocket/import()/eval/new Function/sendBeacon（静态校验，命中拒载）；',
    '  静态校验的口径是防误导入，不防恶意代码；只导入你完全信任的皮肤。',
    '  必须注册卸载器：window.__cguiSkinDispose = () => { /* 还原你的全部改动 */ };',
    '- a11y.css：放高对比/焦点可见性补丁；写 :focus-visible 规则时务必排除 :not(textarea):not(input)，勿给会话/首页输入框强加额外边框。',
    '',
    '### 系统媒体与滚动歌词桥接（window.__cguiMedia，可选）',
    '- 宿主已冻结挂载只读对象 window.__cguiMedia（version = 1），皮肤禁止自调 fetch/XHR/WebSocket，需要音乐控制或滚动歌词组件时统一走该对象：',
    '  · 状态读取与订阅：getState()、refresh()、subscribe(fn)（返回 unsub()；仅在有活跃订阅且页面可见时宿主才 3 秒轮询，零订阅零开销）；',
    '  · 状态字段：available、playing、title、artist、album、positionMs、durationMs、hasTimeline、estimatedPositionMs、appId、appName、canControl、platform、updatedAt、lyricOffsetMs；',
    '  · 媒体控制与唤起：toggle()、play()、pause()、next()、prev()、openApp(app?)（app 支持 auto / netease / qqmusic / kugou / kuwo / spotify / apple-music / soda）；',
    '  · 歌词查询与定位：getLyrics(params?)、setLyricOffset(offsetMs)（[-30000, 30000]，正值提前显示）、getLyricOffset()、getCurrentLyricIndex(lines, { positionMs?, offsetMs? })。',
    '- 卸载规范：凡在 client.js 调用过 window.__cguiMedia.subscribe(fn) 或创建了定时器/DOM 挂件，必须在 window.__cguiSkinDispose 中调用 unsub() 并清理全部 DOM 与定时器。',
    '',
    '### 应用尺寸变量 --app-h / --app-w（必读）',
    '- --app-h / --app-w 是根容器的官方尺寸变量：App 以 innerHeight/zoom（及 innerWidth/zoom）实时计算的 zoom 不变量 px，大字体档（html style zoom）下仍然正确。',
    '- 皮肤若要改应用占位（悬浮窗口类效果），必须在 client.js 按同一口径计算并写到 body 作用域的自定义变量，且跟踪 window resize 与 html style(zoom) 变化，卸载器中清理监听与变量。',
    '- 禁止在 CSS 用静态 calc(100dvh - Npx) 自算应用高度：大字体 zoom 档下 dvh 与布局像素不同倍率，必漂。',
    '- 禁止 --app-h: calc(var(--app-h) - N) 这类自引用覆盖：CSS 自定义属性循环引用会整体失效。',
    '',
    '### macOS Overlay 双通顶安全区与拖动区边界',
    '- 桌面端采用双纵列通顶骨架：[data-cgui="sidebar-header"] 与 [data-cgui="topbar"] 必须共享共享变量 --cgui-topbar-h（默认 44px）保持顶边与底边严格齐平，零 1px 台阶。',
    '- macOS 桌面应用非全屏态会在根元素挂 :root[data-cgui-mac-overlay="1"]（进入原生全屏自动移除）：左栏展开时红黄绿灯安全区 calc(78px / var(--ui-zoom, 1)) 位于 [data-cgui="sidebar-header"]；左栏收起时（:root[data-cgui-sidebar-collapsed="1"]）自动切换至主区顶栏 [data-cgui="topbar"]。切勿强行覆盖 padding-left 遮挡原生红黄绿灯。',
    '- 若皮肤注入顶部固定装饰栏（悬浮窗形态），请在 :root[data-cgui-mac-overlay="1"] 下给装饰栏设置 padding-left: calc(78px / var(--ui-zoom, 1))，并将悬浮窗内部 [data-cgui="sidebar-header"] 与 [data-cgui="topbar"] 的 padding-left 复位为 12px 消除双重留白。',
    '- data-tauri-drag-region="" 仅限挂在顶栏/装饰栏的非按钮空白区或纯标题文本上，严禁覆盖交互按钮以免劫持点击。',
    '',
    '## 三、输出与手动导入要求',
    '- 请输出：1) 皮肤包完整目录结构；2) skin.json 以及所含扩展文件（skin.css / client.js / a11y.css）与 SVG/图片资源清单的完整内容；3) 将该目录打包为 .zip（或将后缀重命名为 .cguiskin）的简短方法。',
    '- 手动导入指引：在 CC-GUI 主题设置 → 皮肤 → 导入皮肤中，直接选择打包好的 .cguiskin / .zip 压缩包或同名文件夹手动导入即可。',
  ].join('\n');
}
