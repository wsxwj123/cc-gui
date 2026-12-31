// r16-3 生图面板:自定义生图 provider(与文本 provider 完全分开,配置落
// ~/.claude-gui/image-providers.json,不碰 ~/.claude/settings.json)。
// 上半是出图(选 provider → 填提示词 → 生成 → 预览/落盘),下半是「管理」态的
// provider 表单。保存路径是配置的一部分且必填:Tauri 下走原生文件夹选择器,
// 浏览器访问时退化成手输绝对路径。
// 模态红线:删除走 confirmDialog(Tauri 禁原生 confirm)。
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Plus, Trash2, Pencil, FolderOpen, Loader2, Sparkles, ExternalLink, X, Check, RefreshCw, RotateCcw, Maximize2 } from './Icon.jsx';
import { getLayoutDim, useBoundaryDrag } from '../hooks/useBoundaryDrag.js';
import { confirmDialog } from '../utils/confirmDialog.jsx';
import { pickDirectory, isTauri } from '../utils/pickDirectory.js';
import { ImageLightbox } from './ImageLightbox.jsx';
import { ModelPickModal, replaceModelLines, stripJunkModels } from './ModelPickModal.jsx';
import { UiSelect } from './UiSelect.jsx';
// r56/r87 生图参数能力表(utils/imageSizeCaps.js)。r87 起判据是 (上游方言, 模型) 二元 ——
// apimart 的 size 是宽高比、OpenAI 官方的 size 是像素,同名反义,只看模型名判不了。
import {
  SIZE_OPTIONS, sizeCapFor, sizeOptionsFor, imageDialect, dialectForBaseURL, APIMART_RATIOS,
} from '../utils/imageSizeCaps.js';
// r123:最终请求地址预览 / 「/v数字」段判定 —— 与服务端 buildImageRequest 同一份规则(server/utils/image-url.js)。
import { previewImageRequestURL, hasVersionSegment, stripBaseURL } from '../utils/imageRequestUrl.js';
// r353: 9 项官方/常用生图一键预设模板（唯一权威定义在 server/utils/image-presets.js）
import { IMAGE_PRESET_GROUPS, IMAGE_PRESETS, applyImagePreset } from '../utils/imagePresets.js';
import { copyText } from '../utils/clipboard.js';
// r94 MJ 参数编译层与动作语汇(utils/mjParams.js 再导出服务端的唯一副本)。控件显隐、
// 「将要发送」预览、动作按钮全部由它派生 —— 界面自己再写一份版本表就会与下发口径漂移。
import {
  compileMjFlags, mjCapsFor, mjEffectiveSpeed, mjRefModeFor, MJ_REF_MODES,
  mjActionsFor, MJ_ACTION_LABELS, MJ_NO_UPSCALE_NOTE, MJ_RENDERED_KINDS,
} from '../utils/mjParams.js';
// r84 多图条目:一个任务可能出多张图(MJ 一次 4 张),单图操作一律作用于【选中的那张】。
// r95 序列三函数:把任务列表拍平成一条可浏览序列,供放大层左右切图。
import {
  entryFiles, pickedIndex, pickedFile, entryPreviewUrl, pickedPreviewUrl,
  flattenBrowsable, shotPos, neighbor,
} from '../utils/imageEntry.js';
// r58 上传参考图的 MIME:File.type 为空(Win 缺注册表映射)时按扩展名认,别一律说成 png。
import { refMime } from '../utils/refMime.js';
// r59 程序化写入走撤销通道,否则「恢复」覆盖掉的提示词 ⌘Z 撤不回。
import { applyProgrammaticText } from '../utils/inputUndo.js';

const inputCls = 'w-full bg-canvas-warm border border-canvas-deep rounded-md px-2.5 py-1.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body focus:outline-none focus:border-accent/50';
const labelCls = 'text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body';

const PROTOCOLS = [
  { id: 'openai', label: 'OpenAI 系（/images/generations）' },
  { id: 'gemini', label: 'Gemini 系（:generateContent）' },
  { id: 'imagen', label: 'Google Imagen（:predict）' },
  { id: 'chat', label: '对话接口出图（/chat/completions）' },
  // r82:任务制上游 —— 提交只返回任务号，服务端轮询到出图为止（见下方协议说明）。
  { id: 'mj', label: 'Midjourney（/midjourney/generations，任务制轮询）' },
  // r94:第二种 Midjourney 形态。midjourney-proxy 及其分支（one-api / new-api 原样代理）
  // 的路径与请求体与上面那种完全不同，故单列一个协议而不是塞进 mj 里做分支。
  { id: 'mj-proxy', label: 'Midjourney（midjourney-proxy，/mj/submit/imagine）' },
];
const IMAGEN_RATIOS = [
  ['1:1', '方图'],
  ['3:4', '竖图'],
  ['4:3', '横图'],
  ['9:16', '手机竖屏'],
  ['16:9', '宽屏横图'],
];
const IMAGEN_RATIO_VALUES = IMAGEN_RATIOS.map(([r]) => r);
// r94:两种 Midjourney 形态共用同一套参数控件、动作入口与「将要发送」预览。
const isMjProtocol = (p) => p === 'mj' || p === 'mj-proxy';

// r54:图生图形态,仅 openai 协议有意义(其余协议的参考图形态是唯一的,没得选)。
const I2I_MODES = [
  { id: 'edits', label: 'OpenAI 官方（/images/edits）' },
  { id: 'generations-image', label: 'Seedream · 方舟（generations 带 image 字段）' },
];

// r52:models = 用户勾选的模型白名单(落盘在 provider 上),「模型」输入框的候选列表读它。
// r56:proxyUrl = 本 provider 的正向代理地址(可选,留空直连)。
// r84:mjVersion / mjSpeed = Midjourney 的具名结构化参数(仅 mj 协议下发,空 = 不指定)。
// r87:dialect = 上游方言(openai 官方语义 / apimart);其余是 OpenAI 系的结构化参数,
// 空 = 不下发该键。存量 provider 没有这些字段,服务端回显时补成同样的缺省值。
const EMPTY_FORM = {
  id: '', name: '', protocol: 'openai', baseURL: '', apiKey: '', model: '', models: [], size: '',
  savePath: '', extra: '', i2iMode: 'edits', proxyUrl: '', mjVersion: '', mjSpeed: '',
  // r94:mjParams = MJ 标量参数的默认值(每次生成还能在生图区覆盖);mjRefMode = 垫图传法。
  mjParams: {}, mjRefMode: '',
  dialect: 'openai', resolution: '', quality: '', outputFormat: '', background: '', moderation: '',
  n: '', nsfwCheck: false,
};

// 已有 provider → 编辑表单初值。r125 抽成一处:下拉旁的「编辑」(编辑当前选中的 provider)与配置
// 列表每行的「编辑」共用,回填口径不许漂(此前只有列表行一个入口,内联写在按钮上)。
const editFormOf = (p) => ({
  ...EMPTY_FORM, id: p.id, name: p.name, protocol: p.protocol, baseURL: p.baseURL,
  model: p.model, models: p.models || [], size: p.size, savePath: p.savePath,
  extra: p.extra ? JSON.stringify(p.extra, null, 2) : '', i2iMode: p.i2iMode || 'edits',
  proxyUrl: p.proxyUrl || '',
  // r94:速度回填【存的原值】—— 存 turbo 就显示 turbo,不因版本是 8.x 而显示 fast。
  mjVersion: p.mjVersion || '', mjSpeed: p.mjSpeed || '',
  mjParams: p.mjParams || {}, mjRefMode: p.mjRefMode || '',
  // r87:服务端回显已把存量条目补成缺省值(方言 openai / 其余空),原样回填。
  dialect: p.dialect || 'openai', resolution: p.resolution || '', quality: p.quality || '',
  outputFormat: p.outputFormat || '', background: p.background || '',
  moderation: p.moderation || '', n: p.n === 0 || p.n ? p.n : '', nsfwCheck: p.nsfwCheck === true,
});

// ─────────────────── r87 OpenAI 系参数的界面文案(取值与服务端白名单同源) ───────────────────
// 服务端权威清单在 server/utils/image-protocols.js(IMAGE_QUALITIES / IMAGE_OUTPUT_FORMATS /
// IMAGE_BACKGROUNDS / IMAGE_MODERATIONS / IMAGE_RESOLUTIONS),那里才是校验闸;界面这份只负责
// 把值翻成人话,可选项本身按 (方言, 模型) 从能力表取,不同模型看到的档位不同。
// 默认档一律写成空串 = 不下发该键,由上游取默认。
const IMG_DIALECTS = [
  { id: 'openai', label: 'OpenAI 官方语义（size 为像素，如 1536x1024）' },
  { id: 'apimart', label: 'apimart（size 为宽高比，如 16:9；像素档位由分辨率字段控制）' },
];
const IMG_QUALITY_LABELS = {
  low: 'low（速度最快，成本最低）', medium: 'medium', high: 'high（精度最高；4k + high 出图可能超过 120 秒）',
};
const IMG_FORMAT_LABELS = { png: 'png（支持透明背景）', jpeg: 'jpeg（不支持透明背景）', webp: 'webp（支持透明背景）' };
const IMG_BACKGROUNDS = [['opaque', 'opaque（不透明）'], ['transparent', 'transparent（透明）']];
const IMG_MODERATIONS = [['low', 'low（更宽松的审核强度）']];
const IMG_COUNTS = [1, 2, 3, 4];
// 折叠条摘要用:字段名 → 摘要里的短标签,顺序即摘要里的顺序(只列真正渲染出来的那几项)。
const ADVANCED_FIELD_LABELS = [
  ['quality', '质量'], ['outputFormat', '输出格式'], ['background', '背景'],
  ['moderation', '审核强度'], ['nsfwCheck', '提交前预审'],
];

// ─────────────────────── r84 Midjourney 参数的界面取值(与服务端清单同源) ───────────────────────
// 服务端权威清单在 server/utils/image-protocols.js 的 MJ_VERSIONS / MJ_SPEEDS,那里才是校验闸;
// 这里是同一份值的界面副本(前端不 import 服务端代码)。tests/unit/check-r84-mj-actions.mjs
// 比对两处:版本【一一对应】,速度是【子集】—— 界面把默认档写成空串(= 不下发 speed 键)
// 而不是字面量 'relax',所以前端只有 fast / turbo 两个真值。
// 版本清单出自 apimart 文档 imagine.md 原文「线上已验证可用版本:8.2、8.1、7、6.1、5.2、5.1、
// niji 7、niji 6」;niji 不是"另一种版本号",是 niji:true + version:"7"/"6" 的搭配,
// 故界面按【写实 / 动漫】两档分组,存储仍是一个字符串(niji 档在协议层拆回两个字段)。
// 注意键名与方括号之间的换行不是格式失手:r94 源码锁禁止面板里出现"键名后面直接跟一个空格
// 再跟方括号"的那种版本表写法(版本能力表只许落 mj-params.js),而 r84 的既有断言仍要从本
// 文件读出版本候选与服务端清单比对。两把锁一起只留下这一种写法 —— 别把它折回一行。
const MJ_VERSION_GROUPS = [
  { id: 'mj', label: '写实', hint: 'Midjourney 主线版本', versions:
    ['8.2', '8.1', '7', '6.1', '5.2', '5.1'] },
  { id: 'niji', label: '动漫', hint: 'Niji 版本，动漫 / 插画风格', versions:
    ['niji7', 'niji6'] },
];
const MJ_VERSION_LABEL = { niji7: 'niji 7', niji6: 'niji 6' };
const MJ_SPEEDS = [
  { id: '', label: '默认（relax）' },
  { id: 'fast', label: 'fast（快，计费更高）' },
  { id: 'turbo', label: 'turbo（最快，计费最高）' },
];
// 宽高比预设。MJ 的 size 就是 --ar,不是像素 —— 用途标签只为说明该比例常用于什么，
// 比例值本身可任填(下面还有自定义两格)。
const MJ_RATIOS = [
  ['1:1', '头像'], ['3:2', '文章配图'], ['3:4', '社交媒体'],
  ['4:3', '公众号配图'], ['9:16', '海报图'], ['16:9', '电脑壁纸'],
];
// ─────────────────── r94 MJ 标量参数的界面文案(取值范围一律来自 mjCapsFor) ───────────────────
// [标签, 控件形态, 小字说明]。控件显隐与禁用由 mjCapsFor(版本) 决定,这里只负责把字段翻成人话。
// 一等公民只收【文档或真机确认过的参数】;--dref / --dw 这类未证实的写进「附加 flag」逃生口。
const MJ_FIELD_META = {
  stylize: ['风格化（--s）', 'num', '越高越偏 Midjourney 的默认审美，0 = 尽量只按提示词画'],
  chaos: ['混乱度（--c）', 'num', '一次四张之间的差异程度'],
  seed: ['随机种子（--seed）', 'num', '同种子 + 同提示词可复现同一批构图'],
  negative: ['负向提示词（--no）', 'text', '不想出现的元素，多个用英文逗号分隔'],
  quality: ['质量（--q）', 'enum', '渲染时长倍率，直接影响计费'],
  hd: ['高清（HD，2 倍像素，不额外计费）', 'bool',
    '实测 2026-09-02：同一提示词开 HD 出 2048×2048、关 HD 出 1024×1024，两单计费逐位相同。官方口径下开 HD 会把最大比例收紧到 4:1、且 HD 图不能再放大（这两条本轮未实测）。'],
  weird: ['怪异度（--weird）', 'num', '追求非常规构图时使用'],
  stop: ['提前停止（--stop）', 'num', '在渲染进度的百分之几处停下，出图更粗糙'],
  tile: ['无缝平铺（--tile）', 'bool', '输出可四方连续拼接的图案'],
  styleRaw: ['原始风格（--style raw）', 'bool', '减少 Midjourney 的默认审美加工'],
  draft: ['草稿（--draft）', 'bool', '更快更省，画质更低'],
  repeat: ['重复出图（--r）', 'num', '一次提交跑多批，按批计费'],
  profile: ['个性化配置（--p）', 'text', '你的 Midjourney 个性化 / moodboard 编码'],
  extraFlags: ['附加 flag（原样追加）', 'text', '写完整的 flag，如 --sv 4 --exp 20。本 GUI 不校验含义，上游不认就会报错。'],
};
// 首屏一组(每次都可能改)+ 折叠一组(冷门)。HD 刻意留在首屏:它是 8.x 上唯一能直接把像素
// 翻倍且不加钱的开关,埋进折叠区等于没有。
const MJ_COMMON_FIELDS = ['stylize', 'chaos', 'seed', 'quality', 'hd', 'negative'];
const MJ_ADVANCED_FIELDS = ['weird', 'stop', 'tile', 'styleRaw', 'draft', 'repeat', 'profile', 'extraFlags'];
// 8.x + turbo。这句陈述的是【本 GUI 的实际行为】,不是转述上游文档:真机实测该档位上游
// 照 turbo 收 2.22 倍的钱、耗时却和 fast 没差,所以下发时改发 fast。
const MJ_TURBO_NOTE = '该版本不支持 turbo：提交时按 fast 下发并按 fast 计费。provider 里存的值不变，版本切回 7 时仍是 turbo。';
// 编译层丢弃原因 → 人话。文案只陈述事实与出路,不写"请稍后重试"这类无关处置。
const MJ_DROP_REASONS = {
  'unsupported-version': '当前版本不支持该参数',
  'out-of-range': '取值超出该版本的允许范围',
  'already-in-prompt': '提示词里已手写同名参数，以提示词为准',
  'illegal-chars': '含不允许的字符（双连字符、换行或控制字符）',
  'needs-fast-speed': '需要速度为 fast 或 turbo',
  'too-long': '参数总长超出上限，已从末尾丢弃',
};
// 走结构化字段(而不是提示词 flag)的那几项,在预览里标出承载方式 —— 不标的话用户会以为它没发。
const MJ_VIA_BODY_LABEL = { ar: '比例', version: '版本', niji: 'niji 档', speed: '速度' };
// 参考图与比例这些不在 MJ_FIELD_META 里的字段,被丢弃时也要说得出是哪一项。
const MJ_REF_FIELD_LABEL = {
  ar: '比例（--ar）', iw: '垫图权重（--iw）', cref: '角色参考（--cref）', cw: '角色权重（--cw）',
  oref: '角色参考（--oref）', ow: '角色权重（--ow）', sref: '风格参考（--sref）', sw: '风格权重（--sw）',
};
const mjFieldLabel = (f) => (MJ_FIELD_META[f] ? MJ_FIELD_META[f][0] : (MJ_REF_FIELD_LABEL[f] || f));
// r94 垫图传法(仅 apimart 形态的 mj 协议有意义)。每项一句如实说明,含费用与已知风险。
const MJ_REF_MODE_META = {
  upload: ['先上传换链接（upload）',
    '先上传换链接再提交，每张约 $0.05、链接 72 小时有效；apimart 公告不再接受生成接口直传 base64，该站建议用这项。'],
  inline: ['随请求直传（inline）',
    '图片以 base64 直接随请求提交，不额外收费；部分站点（含 apimart 的公告口径）可能拒收，被拒时按上游原文显示错误。实测 2026-09-02 在 apimart 仍可用，公告称不支持，可能随时失效。'],
  url: ['只收公网链接（url）',
    '只接受公网图片链接，本地文件会被拒绝：需要先自行传到图床再把链接填进来。'],
};
// r94 参考图用途。垫图恒可用;角色 / 风格参考按当前版本的能力显隐(--cref 只在 6.1 与 niji6、
// --oref 只在 7),权重分别编译成 --iw / --cw / --ow / --sw。
const MJ_REF_ROLES = [
  ['image', '垫图（--iw）'],
  ['cref', '角色参考（--cref）'],
  ['oref', '角色参考（--oref）'],
  ['sref', '风格参考（--sref）'],
];
const MJ_REF_WEIGHT_FIELD = { image: 'iw', cref: 'cw', oref: 'ow', sref: 'sw' };
const refRole = (r) => (r && r.role ? r.role : 'image');
// 上传换来的临时链接有效期(服务端按 72 小时自算并回 expiresAt,这里只用于显示)。
const REF_URL_TTL_NOTE = '上传换来的链接 72 小时有效，过期后需重新上传。';

// r84:MJ 四宫格里"第几张"的人话说法。上游的 index 是 1–4,顺序即返回的 image_urls 顺序,
// 对应四宫格的【左上=1、右上=2、左下=3、右下=4】—— 这个映射被单测钉住,别改顺序。
const MJ_GRID_POSITIONS = ['左上', '右上', '左下', '右下'];
// r84 二次操作,r94 起动作名一律取 mj-actions.js 的 MJ_ACTION_LABELS —— U 按钮做的是
// 「取出单图」(从四宫格里取这一张,像素不变),把它叫「放大」是误导用户去点一个不会变清晰的按钮。
// 存量记录里 r84 写下的 mjAction 'upscale' 其实就是 U 按钮:按 mjIndex 在不在认回 pick,
// 否则老记录会被标成它从来没做过的「真放大」。
const MJ_ACTION_TAG = { pick: 'U', variation: 'V' };
const mjActionKind = (h) => (h.mjAction === 'upscale' && h.mjIndex ? 'pick' : h.mjAction);
// 动作端点仍是 r84 的那两个:取出单图与真放大打的都是 upscale(上游那个端点本来做的就是
// "从四宫格取出这一张";按钮形态另由服务端按 customId 分类),变体打 variation。
const legacyMjAction = (kind) => (kind === 'variation' ? 'variation' : 'upscale');
// 「取出单图」按钮的说明:如实写它做了什么、没做什么,并指出真想要更大的图该走哪条路。
const MJ_PICK_NOTE = '从四宫格取出这一张，像素不变、不放大；要更大的图请在 8.1 / 8.2 版本下勾选「高清（HD）」。';

// 提示词草稿:出图是后台任务,面板关掉再打开输入框里的内容必须还在。
const PROMPT_DRAFT_KEY = 'cgui-image-prompt-draft';
const TASK_VIEW_KEY = 'cgui-image-tasklist-view'; // grid | list,重开面板保留
const POLL_MS = 1500; // 有任务在跑时的历史轮询间隔
const STATUS_LABEL = { running: '生成中', done: '已完成', error: '失败', interrupted: '已中断', cancelled: '已取消' };
// r123 R3:失败分类(服务端 errorInfo.kind 十类)的中文名,只在诊断详情的折叠标题里用。
const ERROR_KIND_LABEL = {
  'base-url': '基址或路径', auth: '鉴权', balance: '余额', 'rate-limit': '限流', moderation: '内容审核',
  'task-failed': '任务失败', timeout: '超时', 'no-image': '没有图片', network: '网络', other: '其它',
};
// 取消只停止本机这一侧的等待与下载：上游任务（任务制协议尤其如此）仍在生成，费用照算。
// 不写清楚会被理解成"已经把任务撤掉了"。
const CANCEL_NOTE = '已停止等待（上游任务可能仍在生成并计费）';
// 取消提示的行内形态。r95 起预览区也要显示它(新任务被取消时不许回退显示上一轮的图,
// 只剩这一行状态),列表条目与预览区共用这一处 —— 文案抄成两份早晚会各改各的。
const cancelNote = (h) => (h.status === 'cancelled' ? ` · ${CANCEL_NOTE}` : '');
// r54 参考图:张数与单张体积上限,与服务端 MAX_REFS / MAX_REF_BYTES 同值(前端先拦,
// 省一次大 body 往返;真正的闸在服务端)。
const MAX_REFS = 6;
const MAX_REF_BYTES = 15 * 1024 * 1024;
const REF_ACCEPT = 'image/png,image/jpeg,image/webp';
// r58: upload 参考图的 preview 是 objectURL(见 addRefFiles),移除/卸载时必须 revoke,
// 否则那张图的内存一直挂在文档上;history 参考图的 preview 是服务端 URL,撤它没有意义。
const revokeRefPreview = (r) => { if (r?.kind === 'upload' && r.preview) URL.revokeObjectURL(r.preview); };
function readPromptDraft() {
  try { return localStorage.getItem(PROMPT_DRAFT_KEY) || ''; } catch { return ''; }
}
const LAST_PROVIDER_KEY = 'cgui-image-last-provider-id';
function readLastProviderId() {
  try { return localStorage.getItem(LAST_PROVIDER_KEY) || ''; } catch { return ''; }
}
function writeLastProviderId(id) {
  try {
    if (id) localStorage.setItem(LAST_PROVIDER_KEY, id);
    else localStorage.removeItem(LAST_PROVIDER_KEY);
  } catch { /* 记不住就只在内存里记 */ }
}
function pickDefaultProviderId(list, {
  preferId = '', currentId = '', userPicked = false, historyList = [],
} = {}) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return '';
  const has = (id) => Boolean(id && items.some((p) => p.id === id));
  const lastId = readLastProviderId();
  if (has(preferId)) return preferId;
  // 仅当用户手动选过或当前值与本地记忆一致时保留 currentId，避免首屏竞态抢在 history 返回前锁死 list[0]。
  if (has(currentId) && (userPicked || (lastId && currentId === lastId))) return currentId;
  if (has(lastId)) return lastId;
  const histMatch = (Array.isArray(historyList) ? historyList : []).find((h) => has(h?.providerId));
  if (histMatch?.providerId) return histMatch.providerId;
  return items[0]?.id || '';
}
function readTaskView() {
  try { return localStorage.getItem(TASK_VIEW_KEY) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}
const shortTime = (ms) => (ms ? new Date(ms).toLocaleString() : '');
// r87 费用:实付取上游任务响应里的 credits_cost / cost(权威值,不是本机估的)。
// 小额居多(实测 0.0479),固定 4 位小数再去掉尾随 0;拿不到就返回空串,由调用方不显示。
const fmtAmount = (n) => (typeof n === 'number' && Number.isFinite(n)
  ? String(Number(n.toFixed(4))) : '');
// 只在真的扣了钱时显示:上游对失败任务常回 cost 0,写一句「实付 0」既没信息量又占位置。
const paidNote = (h) => {
  const positive = (n) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? fmtAmount(n) : '');
  const credits = positive(h?.creditsCost);
  if (credits) return `实付 ${credits} credits`;
  const usd = positive(h?.cost);
  return usd ? `实付 ${usd}` : '';
};
// 已耗时:轮询每 1.5s 换一次 history 引用 → 重渲染时自然走秒,不额外起计时器。
const elapsedSec = (h) => Math.max(0, Math.round((Date.now() - (h.startedAt || Date.now())) / 1000));

// 拉取失败的三类可行动文案(与服务端 type 一一对应)。
const FETCH_HINTS = {
  auth: '鉴权失败：密钥无效或该接口不接受此密钥，请检查密钥后重试。',
  network: '网络不通：请求未能到达该地址，请检查接口地址、本机网络与代理设置。',
  unsupported: '该服务未提供模型列表接口，请在「模型」框手动填写模型名。',
  // r181:上游 3xx 被拒(跨主机 / 同主机连跳)。详情在后面的报错文字里,不引导改填跳转目标。
  redirect: '上游要求跳转，已停止拉取。',
};

/**
 * r94 MJ 标量参数控件。两处共用同一份渲染:provider 表单里编的是【默认值】,生图区
 * 「本次参数」编的是【这一单的覆盖值】—— 两边显隐规则必须一致,抄两份早晚会各改各的。
 * 显隐与禁用完全由 mjCapsFor(版本) 决定:该版本没有的字段不渲染(填了也只会被丢弃),
 * 有但被上游限制的(8.x 的 --q)渲染成禁用态并写明原因 —— 直接藏掉会让用户以为参数丢了。
 */
function MjParamFields({ caps, values, onChange, speed }) {
  const v = values || {};
  const shown = (f) => caps.fields.includes(f) || !!caps.disabled[f];
  const range = (f) => (Array.isArray(caps.ranges[f]) ? caps.ranges[f] : null);
  const field = (f) => {
    if (!shown(f)) return null;
    const [label, kind, hint] = MJ_FIELD_META[f];
    const off = caps.disabled[f] || '';
    // --r 在默认(relax)档下上游不执行:控件照旧可填,但当场标出它不会生效。
    const idle = f === 'repeat' && !['fast', 'turbo'].includes(speed || '')
      ? '当前速度是默认（relax），该参数不会生效：请把速度改成 fast 或 turbo。' : '';
    const lim = range(f);
    if (kind === 'bool') {
      return (
        <label key={f} className={`flex items-start gap-1.5 col-span-2 ${off ? 'opacity-50' : 'cursor-pointer'}`}>
          <input
            type="checkbox"
            disabled={!!off}
            checked={v[f] === true}
            onChange={(e) => onChange(f, e.target.checked)}
            className="mt-0.5 accent-accent shrink-0"
          />
          <span className="space-y-0.5">
            <span className={`${labelCls} block`}>{label}</span>
            <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">{off || hint}</span>
          </span>
        </label>
      );
    }
    return (
      <label key={f} className="space-y-1"><span className={labelCls}>{label}</span>
        {kind === 'enum' ? (
          <UiSelect
            className="w-full"
            disabled={!!off}
            value={v[f] ?? ''}
            onChange={(val) => onChange(f, val)}
            options={[
              { value: '', label: '默认（不指定）' },
              ...(lim || []).map((q) => ({ value: q, label: String(q) })),
            ]}
          />
        ) : (
          <input
            className={inputCls}
            disabled={!!off}
            inputMode={kind === 'num' ? 'numeric' : undefined}
            value={v[f] ?? ''}
            onChange={(e) => onChange(f, e.target.value)}
            placeholder={kind === 'num' && lim ? `${lim[0]}–${lim[1]}，留空不发送` : '留空不发送'}
          />
        )}
        <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">{off || idle || hint}</span>
      </label>
    );
  };
  const advanced = MJ_ADVANCED_FIELDS.filter(shown);
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">{MJ_COMMON_FIELDS.map(field)}</div>
      {advanced.length > 0 && (
        <details className="rounded-md border border-canvas-deep px-2 py-1.5">
          <summary className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body cursor-pointer select-none">
            高级参数（{advanced.map((f) => MJ_FIELD_META[f][0].replace(/（.*$/, '')).join(' / ')}）
          </summary>
          <div className="grid grid-cols-2 gap-2 pt-2">{advanced.map(field)}</div>
        </details>
      )}
    </div>
  );
}

function ProviderForm({ initial, onDone, onCancel }) {
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [pickCandidates, setPickCandidates] = useState(null); // r52:非空 = 勾选弹窗打开
  const [browsing, setBrowsing] = useState(false); // r87:「浏览」打开的单选弹窗
  // r87:方言按 baseURL 预选,用户手改过之后就不再跟着地址变(否则改个错字就把选择覆盖掉)。
  const [dialectTouched, setDialectTouched] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelsMsg, setModelsMsg] = useState('');
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const setVal = (k) => (val) => setForm((f) => ({ ...f, [k]: val }));
  // r56/r87:命中能力表才有小字说明(未命中 = 走全量候选,不提示)。随「方言 + 模型」实时变。
  const dialect = imageDialect(form);
  const sizeCap = sizeCapFor(dialect, form.model);
  // apimart 方言下 size 是宽高比 → 换成芯片网格(与 r84 的 mj 同款写法);官方方言仍是像素输入框。
  const ratioMode = form.protocol === 'openai' && dialect === 'apimart';
  const has = (f) => !!sizeCap?.fields?.includes(f);
  // 保存时用:能力表没放开的字段一律存空串(= 不下发)；imagen 协议额外保留张数 n(sampleCount)。见下面 body 里的注释。
  const keep = (f, v) => (has(f) || (form.protocol === 'imagen' && f === 'n') ? (v ?? '') : '');
  // 透明背景与 jpeg 互斥(官方与 apimart 文档都写明);只提示不硬拦 —— 上游枚举将来可能放宽。
  // 冲突提示只在【两个控件都真的渲染出来】时才有意义:该模型没放开这两个键时,这两个值
  // 根本不会下发(imageParams 门掉),界面上也没有控件可改 —— 再弹一条红字就是让用户看着
  // 一个他修不了、也不会发生的错误。存量残值(transparent + jpeg)切到中转渠道就是这形态。
  const bgConflict = has('background') && has('outputFormat')
    && form.background === 'transparent' && form.outputFormat === 'jpeg';
  // r84 mj:版本分档由已存的值反推(空 = 写实档的"默认")—— 存的仍是一个字符串,
  // 不引入第二个字段,省掉"两个控件必须配对填对"的一整类 bug。
  const mjGroup = MJ_VERSION_GROUPS.find((g) => g.versions.includes(form.mjVersion)) || MJ_VERSION_GROUPS[0];
  // r94:两种 MJ 形态共用同一套版本 / 速度 / 参数控件;能力(哪些字段有、哪些被上游禁)全部
  // 由 mjCapsFor 派生,面板不自己维护第二张版本表。
  const mjProto = isMjProtocol(form.protocol);
  const imagenProto = form.protocol === 'imagen';
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const selectedPreset = IMAGE_PRESETS.find((p) => p.presetId === selectedPresetId) || null;
  const mjCaps = mjCapsFor(form.mjVersion);
  const mjParams = form.mjParams || {};
  // 空值 = 不发送该键(编译层的口径),所以清空一个格子就是把它从默认值里删掉。
  const setMjParam = (f, val) => setForm((prev) => {
    const next = { ...(prev.mjParams || {}) };
    if (val === '' || val === false || val === null || val === undefined) delete next[f];
    else next[f] = val;
    return { ...prev, mjParams: next };
  });
  // 垫图传法:mj 有默认值(upload),mj-proxy 恒空串(该协议固定走 base64Array,控件不显示)。
  const refMode = mjRefModeFor(form);
  // 自定义比例的两格必须有自己的状态:只填了宽时 form.size 还不成立(写进去就是半截值),
  // 靠 form.size 反推会让刚敲进去的数字立刻消失。
  const [customWH, setCustomWH] = useState(() => (/^\d+:\d+$/.test(initial.size || '') ? String(initial.size).split(':') : ['', '']));
  const [customW, customH] = customWH;
  const setCustomRatio = (w, h) => {
    setCustomWH([w, h]);
    // 两格都有值才成一个比例;缺一格时把 size 清空,避免把 "16:" 这种半截值发上去。
    setForm((f) => ({ ...f, size: w && h ? `${w}:${h}` : '' }));
  };

  // 拉模型(r179):两态都把表单里的地址与代理发过去,编辑态另带 id。取值只由服务端判断:
  // 填了密钥 → 按表单里的地址 / 代理 / 协议拉取;密钥留空 → 用已保存的密钥,且只发往已保存的
  // 地址(表单地址改过就被拒,提示区原样显示服务端那句话)。密钥留空也发 —— 部分中转站的模型
  // 列表接口不鉴权。地址为空时按钮不可点;这里再挡一次,防止空地址被服务端当成「没带地址」。
  const loadModels = async () => {
    if (!form.baseURL.trim()) { setModelsMsg('请先填写接口地址（baseURL）'); return; }
    setFetchingModels(true);
    setModelsMsg('');
    try {
      const body = form.id
        ? { id: form.id, protocol: form.protocol, baseURL: form.baseURL.trim(), proxyUrl: (form.proxyUrl || '').trim() }
        : { baseURL: form.baseURL.trim(), protocol: form.protocol, proxyUrl: (form.proxyUrl || '').trim() };
      if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
      const r = await fetch('/api/image-providers/fetch-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      // 借已保存密钥而地址改了:服务端那句说明原样显示,不加任何前缀。
      if (d.type === 'needs_key') { setModelsMsg(d.message); return; }
      if (!r.ok || !d.ok) {
        setModelsMsg(`${FETCH_HINTS[d.type] || `拉取失败（HTTP ${r.status}）。`}${d.message ? `\n${d.message}` : ''}`);
        return;
      }
      // r52:拉取结果是候选,不是配置 —— 过滤掉嵌入/语音/视频/重排类噪音后开勾选弹窗,
      // 勾中的才 merge 进 form.models(保存时随 provider 落盘)。
      const list = stripJunkModels(d.models || [], 'image');
      // 拉取成功 = 地址与密钥这条链路通了(拉列表不计费,可当免费的连通性检查)。
      if (list.length) {
        setPickCandidates(list);
        setModelsMsg(`连接正常，拉到 ${list.length} 个模型，请勾选要添加的模型；保存后候选列表持久生效。`);
      } else {
        setModelsMsg('连接正常，但该服务返回了空的模型列表，请在「模型」框手动填写模型名。');
      }
    } catch (e) {
      setModelsMsg(`拉取失败：${e.message}`);
    } finally {
      setFetchingModels(false);
    }
  };

  const choosePath = async () => {
    setErr('');
    try {
      const { path } = await pickDirectory({ prompt: '选择生成图片的保存目录', startDir: form.savePath || undefined });
      if (path) setForm((f) => ({ ...f, savePath: path }));
    } catch {
      setErr('无法打开文件夹选择器，请直接在输入框里填写绝对路径');
    }
  };

  const save = async () => {
    setErr('');
    let extra = null;
    if (form.extra.trim()) {
      try { extra = JSON.parse(form.extra); }
      catch { setErr('附加参数必须是合法 JSON 对象'); return; }
    }
    setSaving(true);
    try {
      const body = {
        name: form.name, protocol: form.protocol, baseURL: form.baseURL, model: form.model,
        models: form.models || [], size: form.size, savePath: form.savePath, extra,
        i2iMode: form.i2iMode || 'edits',
        proxyUrl: (form.proxyUrl || '').trim(), // 空串 = 清除(改回直连)
        // r84:仅两种 Midjourney 协议有意义;换成别的协议时一并清空,避免存量脏值在切回来时突然生效。
        // r94:速度按【用户填的原值】存 —— 8.x + turbo 的降级只发生在下发与预览那一步,
        // 存回 fast 等于替他改了配置,版本切回 7 时 turbo 再也回不来。
        mjVersion: mjProto ? (form.mjVersion || '') : '',
        mjSpeed: mjProto ? (form.mjSpeed || '') : '',
        // r94:标量默认值(服务端按白名单过滤;cref/sref 这类参考图字段不在白名单里,只能 per-request 给)。
        mjParams: mjProto ? mjParams : {},
        // 垫图传法只对 mj 有意义:mj-proxy 固定 base64Array,存什么都被忽略,故一律存空串。
        mjRefMode: form.protocol === 'mj' ? (form.mjRefMode || '') : '',
        // r87:方言描述的是【上游本身】不是某个协议的参数,所以换协议不清空(换回来时它仍然
        // 是对的)。其余结构化参数按【当前 (方言, 模型) 的能力表】过滤后再存:控件是按能力表
        // 显隐的,换个模型控件就消失但值还在 —— 不清的话下次保存又把它写回去,而界面上根本
        // 没有控件能清掉它。协议层同样有这道门(imageParams),这里是双保险,顺带让存量残值
        // 在用户下一次保存时被清掉。要发能力表没列的键,写「附加参数」。
        dialect: form.dialect || 'openai',
        resolution: keep('resolution', form.resolution),
        quality: keep('quality', form.quality),
        outputFormat: keep('outputFormat', form.outputFormat),
        background: keep('background', form.background),
        moderation: keep('moderation', form.moderation),
        n: keep('n', form.n) === '' ? '' : Number(form.n),
        nsfwCheck: has('nsfwCheck') && form.nsfwCheck === true,
      };
      // apiKey 留空 = 保留服务端已存的 key(前端从不持有 key,不能被空字段抹掉)。
      if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
      const r = await fetch(form.id ? `/api/image-providers/${form.id}` : '/api/image-providers', {
        method: form.id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `保存失败（${r.status}）`);
      onDone(d.id || form.id);
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-panel border border-canvas-deep bg-canvas-warm/40 p-3 space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink font-body flex-1">{form.id ? '编辑生图 provider' : '新增生图 provider'}</span>
        <button type="button" onClick={onCancel} className="p-1 rounded hover:bg-canvas-deep/60"><X size={14} className="text-ink-faint" /></button>
      </div>
      {/* r353 M4: 分组一键官方/常用生图预设（点选自动回填名称/协议/基址/模型/尺寸等，完整保留已填密钥与保存目录） */}
      {!form.id && (
        <div
          data-testid="image-preset-picker"
          className="rounded-md border border-canvas-deep bg-canvas p-2.5 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[length:var(--fs-meta)] leading-[1.2] font-medium text-ink font-body">一键常用预设（保留已填密钥与保存目录）</span>
            <span className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">{IMAGE_PRESETS.length} 项预设</span>
          </div>
          <div className="space-y-2">
            {IMAGE_PRESET_GROUPS.map((grp) => {
              const items = IMAGE_PRESETS.filter((p) => p.group === grp.id);
              return (
                <div key={grp.id} className="space-y-1">
                  <div className="text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint font-body">{grp.label}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {items.map((preset) => {
                      const active = selectedPresetId === preset.presetId;
                      return (
                        <button
                          key={preset.presetId}
                          type="button"
                          data-testid="image-preset-btn"
                          data-preset-id={preset.presetId}
                          title={preset.note}
                          onClick={() => {
                            setSelectedPresetId(preset.presetId);
                            setDialectTouched(true);
                            setForm((prev) => applyImagePreset(prev, preset));
                          }}
                          className={`px-2 py-1 rounded-md border text-[length:var(--fs-meta)] leading-[1.2] font-body transition-colors ${
                            active
                              ? 'border-accent bg-accent/10 text-ink font-medium'
                              : 'border-canvas-deep bg-canvas-warm text-ink-soft hover:text-ink hover:bg-canvas-deep/50'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
          {selectedPreset?.note && (
            <div className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug pt-0.5 border-t border-canvas-deep/60">
              {selectedPreset.note}
            </div>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        <label className="space-y-1"><span className={labelCls}>名称</span>
          <input className={inputCls} name="name" value={form.name} onChange={set('name')} placeholder="如 OpenAI 生图 / 火山 Seedream" />
        </label>
        <label className="space-y-1"><span className={labelCls}>协议</span>
          <UiSelect
            data-testid="image-protocol-select"
            className="w-full"
            value={form.protocol}
            onChange={(nextProto) => {
              setForm((f) => {
                const next = { ...f, protocol: nextProto };
                if (nextProto === 'imagen' && !IMAGEN_RATIO_VALUES.includes(String(f.size || '').trim())) {
                  next.size = '1:1';
                }
                return next;
              });
            }}
            options={PROTOCOLS.map((p) => ({ value: p.id, label: p.label }))}
          />
        </label>
      </div>
      {form.protocol === 'imagen' && (
        <div className="text-[length:var(--fs-meta)] text-ink-faint font-body leading-snug">
          Google Imagen 官方 :predict 接口（默认基址 https://generativelanguage.googleapis.com/v1beta）。尺寸映射为 aspectRatio（仅支持 1:1 / 3:4 / 4:3 / 9:16 / 16:9），图像数量映射为 sampleCount（1–4 张）；当前仅支持纯文生图，不支持参考图。
        </div>
      )}
      {/* r82:任务制协议与三种同步协议的下发内容不同，选中时把差异写清楚（不写的话
          用户会按同步协议的直觉去填尺寸与参考图，然后得到一个"填了没生效"的结果）。 */}
      {form.protocol === 'mj' && (
        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
          请求发往「接口地址」+ /midjourney/generations，请求体包含提示词、宽高比、版本、速度与附加参数（extra）；模型名不发送，由该路由自动注入。下方设置的标量参数编译成提示词末尾的 --flag 一并发送。参考图按该 provider 的「垫图传法」提交：垫图进 image_urls，角色 / 风格参考编译成 --cref / --oref / --sref。提交后服务端每 5 秒查询一次任务状态，单次生成通常需要 1–2 分钟，一次返回 4 张图并分别落盘；超过 15 分钟未出结果记为失败，此时平台侧任务可能仍在继续。
        </div>
      )}
      {/* r94:第二种 Midjourney 形态（midjourney-proxy 及其分支）。路径、请求体与鉴权头都与
          上面那种不同，说明另起一块写，不与 mj 的说明混在一起。 */}
      {form.protocol === 'mj-proxy' && (
        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
          请求发往「接口地址」+ /mj/submit/imagine，鉴权同时发送 mj-api-secret 与 Authorization 两个头。接口地址填站点根地址（如 https://mj.example.com 或 https://mj.example.com/mj）；末尾的 /mj 会被去掉后保存，避免拼成 /mj/mj/submit/imagine。比例、版本与标量参数编译成提示词末尾的 --flag 发送，速度经账号筛选（accountFilter.modes）发送。垫图固定以 base64 随请求提交（base64Array），该协议没有「垫图传法」可选；角色 / 风格参考仍需公网图片链接。提交后服务端轮询 /mj/task/&#123;id&#125;/fetch 直到出图；原版（非 plus）不提供真放大等按钮操作。
        </div>
      )}
      <label className="space-y-1 block"><span className={labelCls}>接口地址（baseURL，不含 /images/generations 等路径后缀）</span>
        <input
          className={inputCls}
          value={form.baseURL}
          onChange={(e) => {
            const baseURL = e.target.value;
            // r87:未手改过方言时按 host 预选(api.apimart.ai → apimart，其余官方语义)。
            setForm((f) => ({ ...f, baseURL, ...(dialectTouched ? {} : { dialect: dialectForBaseURL(baseURL) }) }));
          }}
          placeholder="https://api.example.com/v1"
        />
      </label>
      {/* r123 R2-4:实时显示这份配置真正会打到的地址(随协议 / 基址 / 模型变化),规则与服务端同源。
          new-api 系中转站对不带 /v1 的路径回 200 + 网站首页,用户在这里就能看出基址少了一层;
          openai / chat 且基址里没有任何 /v数字 段时给一键补 /v1 的按钮 —— 只改表单值,不静默改写。 */}
      {form.baseURL.trim() && (
        <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug flex flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="shrink-0">最终请求地址：</span>
          {(form.protocol === 'gemini' || form.protocol === 'imagen') && !form.model.trim() ? (
            <span>填写模型后显示</span>
          ) : (
            <span data-testid="image-final-url" className="font-mono break-all text-ink-soft">
              {previewImageRequestURL(form.protocol, form.baseURL, form.model)}
            </span>
          )}
          {(form.protocol === 'openai' || form.protocol === 'chat') && !hasVersionSegment(form.baseURL) && (
            <button
              type="button"
              data-testid="image-add-v1"
              onClick={() => setForm((f) => ({ ...f, baseURL: `${stripBaseURL(f.baseURL)}/v1` }))}
              title="在接口地址末尾补上 /v1（OpenAI 兼容中转站的接口通常在 /v1 之下；不带 /v1 时多半会打到网站页面）"
              className="shrink-0 px-1.5 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60"
            >补 /v1</button>
          )}
        </div>
      )}
      <label className="space-y-1 block"><span className={labelCls}>密钥{form.id ? '（留空保留原密钥）' : ''}</span>
        <input className={inputCls} name="apiKey" type="password" value={form.apiKey} onChange={set('apiKey')} placeholder="sk-…" autoComplete="off" />
      </label>
      {/* r94:「模型」独占一整行。与密钥挤在两栏里时，右半栏被「浏览」「拉取模型」两枚按钮
          吃掉，输入框只剩十几像素宽，中转站常见的长模型名（openai/gpt-image-2-vip-…）
          一个字都看不见。min-w-0 是配套：flex 子项默认 min-width:auto，不给 0 下限时
          输入框拒绝收缩，两枚按钮反被挤出容器。 */}
      <div className="space-y-1"><span className={labelCls}>模型</span>
        <div className="flex gap-1.5">
          <input className={`${inputCls} min-w-0`} name="model" list="cgui-image-model-options" value={form.model} onChange={set('model')} placeholder="gpt-image-2" />
          <datalist id="cgui-image-model-options">
            {(form.models || []).map((m) => <option key={m} value={m} />)}
          </datalist>
          <button
            type="button"
            onClick={() => setBrowsing(true)}
            disabled={!(form.models || []).length}
            title={(form.models || []).length ? '浏览全部候选模型（带搜索）' : '候选列表为空，请先「拉取模型」或直接在左侧输入模型名'}
            className="shrink-0 px-2 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50"
          >浏览</button>
          <button
            type="button"
            onClick={loadModels}
            disabled={fetchingModels || !form.baseURL.trim()}
            title={!form.baseURL.trim() ? '先填写接口地址（baseURL）' : form.id ? '按表单中的接口地址拉取；密钥留空时使用已保存的密钥，且只发往已保存的地址' : '按接口地址与密钥拉取可用模型'}
            className="shrink-0 px-2 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50 flex items-center gap-1"
          >
            {fetchingModels ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}拉取模型
          </button>
        </div>
      </div>
      {modelsMsg && <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug whitespace-pre-wrap break-all">{modelsMsg}</div>}
      {/* r87:同一个 size 键在两边同名反义(官方 = 像素、apimart = 宽高比),同一个模型名
          在两个上游上语义相反,所以参数面板与请求组装都必须按方言分叉。默认按接口地址预选。 */}
      {form.protocol === 'openai' && (
        <label className="space-y-1 block"><span className={labelCls}>上游方言</span>
          <UiSelect
            data-testid="image-dialect-select"
            className="w-full"
            value={form.dialect || 'openai'}
            onChange={(val) => { setDialectTouched(true); setForm((f) => ({ ...f, dialect: val })); }}
            options={IMG_DIALECTS.map((d) => ({ value: d.id, label: d.label }))}
          />
          <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
            按接口地址自动预选，可手动改。选错会让尺寸按另一种语义解析：官方语义下填 16:9 不是该上游期望的形态（官方只收像素串）。apimart 以比例为主，同时也接受像素串。
          </span>
        </label>
      )}
      {/* r84:mj 的 size 语义与其余协议不同(宽高比而非像素),故整块换掉 —— 沿用像素输入框
          会让用户按 3840x2160 的直觉去填,上游把它当比例解析。 */}
      {ratioMode ? (
        <div className="space-y-1"><span className={labelCls}>宽高比（apimart 的 size 字段）</span>
          <div className="flex flex-wrap gap-1">
            {APIMART_RATIOS.filter(([r]) => sizeCap.options.includes(r)).map(([r, use]) => (
              <button
                type="button"
                key={r}
                onClick={() => setForm((f) => ({ ...f, size: f.size === r ? '' : r }))}
                className={`px-2 py-1 rounded-md border text-[length:var(--fs-ui)] font-body leading-tight ${form.size === r ? 'border-accent bg-accent/10 text-ink' : 'border-canvas-deep text-ink-soft hover:bg-canvas-deep/60'}`}
              >
                <span className="block font-mono">{r}</span>
                <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">{use}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">自定义</span>
            <input
              className={`${inputCls} w-16 text-center`}
              inputMode="numeric"
              value={customW}
              onChange={(e) => setCustomRatio(e.target.value.replace(/\D/g, ''), customH)}
              placeholder="宽"
            />
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono">:</span>
            <input
              className={`${inputCls} w-16 text-center`}
              inputMode="numeric"
              value={customH}
              onChange={(e) => setCustomRatio(customW, e.target.value.replace(/\D/g, ''))}
              placeholder="高"
            />
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{form.size ? `当前 ${form.size}` : '未指定，由上游取默认比例'}</span>
          </div>
          <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
            该上游的 size 是比例不是像素{has('resolution') ? '，实际输出像素由比例与「分辨率档」共同决定' : '，该模型没有分辨率档，输出像素由上游按比例决定'}。也可直接填像素串（如 1881x836），该上游同时接受这种形态。候选按 {sizeCap.family} 的文档范围列出，手动输入不受限制。
          </span>
        </div>
      ) : imagenProto ? (
        <div className="space-y-2">
          <div className="space-y-1"><span className={labelCls}>宽高比（Imagen aspectRatio）</span>
            <div className="flex flex-wrap gap-1">
              {IMAGEN_RATIOS.map(([r, use]) => (
                <button
                  type="button"
                  key={r}
                  onClick={() => setForm((f) => ({ ...f, size: r }))}
                  className={`px-2 py-1 rounded-md border text-[length:var(--fs-meta)] font-body leading-tight ${(form.size || '1:1') === r ? 'border-accent bg-accent/10 text-ink' : 'border-canvas-deep text-ink-soft hover:bg-canvas-deep/60'}`}
                >
                  <span className="block font-mono">{r}</span>
                  <span className="block text-[length:var(--fs-meta)] leading-[1.2] text-ink-faint">{use}</span>
                </button>
              ))}
            </div>
          </div>
          <label className="space-y-1 block"><span className={labelCls}>图像数量（sampleCount，1–4 张）</span>
            <UiSelect
              className="w-full"
              value={form.n === '' || form.n === null || form.n === undefined ? '' : String(form.n)}
              onChange={(val) => setForm((f) => ({ ...f, n: val === '' ? '' : Number(val) }))}
              options={[
                { value: '', label: '默认（1 张）' },
                ...IMG_COUNTS.map((c) => ({ value: String(c), label: `${c} 张` })),
              ]}
            />
          </label>
        </div>
      ) : mjProto ? (
        <div className="space-y-1"><span className={labelCls}>宽高比（对应 Midjourney 的 --ar）</span>
          <div className="flex flex-wrap gap-1">
            {MJ_RATIOS.map(([r, use]) => (
              <button
                type="button"
                key={r}
                onClick={() => setForm((f) => ({ ...f, size: f.size === r ? '' : r }))}
                className={`px-2 py-1 rounded-md border text-[length:var(--fs-ui)] font-body leading-tight ${form.size === r ? 'border-accent bg-accent/10 text-ink' : 'border-canvas-deep text-ink-soft hover:bg-canvas-deep/60'}`}
              >
                <span className="block font-mono">{r}</span>
                <span className="block text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint">{use}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-body">自定义</span>
            <input
              className={`${inputCls} w-16 text-center`}
              inputMode="numeric"
              value={customW}
              onChange={(e) => setCustomRatio(e.target.value.replace(/\D/g, ''), customH)}
              placeholder="宽"
            />
            <span className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono">:</span>
            <input
              className={`${inputCls} w-16 text-center`}
              inputMode="numeric"
              value={customH}
              onChange={(e) => setCustomRatio(customW, e.target.value.replace(/\D/g, ''))}
              placeholder="高"
            />
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">{form.size ? `当前 ${form.size}` : '未指定，由服务端取默认比例'}</span>
          </div>
          {/* 存量条目可能存着像素值(r82 时该字段不下发,填什么都不影响);现在它会真发出去。 */}
          {form.size && !/^\d+:\d+$/.test(form.size) && (
            <span className="text-[length:var(--fs-ui)] text-error font-body leading-snug block">
              当前值不是宽高比格式，会被上游按宽高比解析。请选择上面的预设或填写两格自定义值。
            </span>
          )}
          <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
            这里填的是比例不是像素。出图像素由上游按该比例决定，提交时无法指定；需要更大的图，在 8.1 / 8.2 版本下勾选「高清（HD）」，或使用上游按钮里的「真放大」（多数中转站不提供该按钮）。
          </span>
        </div>
      ) : (
        <label className="space-y-1 block"><span className={labelCls}>尺寸 / 分辨率</span>
          <input className={inputCls} name="size" list="cgui-image-size-options" value={form.size} onChange={set('size')} placeholder="1024x1024" />
          {/* r56:候选随「模型」输入实时收窄 —— 命中已知家族用其官方支持范围,未知模型回落全量。
              只影响候选显示,手输的值一律照发(发送逻辑零改动)。 */}
          <datalist id="cgui-image-size-options">
            {(sizeOptionsFor(dialect, form.model) ?? SIZE_OPTIONS).map((s) => <option key={s} value={s} />)}
          </datalist>
          <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
            {form.protocol === 'openai'
              ? '随请求发送；服务不支持所选尺寸时会报错。'
              : '该协议无原生尺寸字段，此值不发送；需在附加参数（extra）中按服务文档设置。'}
          </span>
          {/* r94:未登记模型走的是"放开全部候选"的兜底条目,再说"已按 X 过滤"就是撒谎。
              判据取 cap.unknown 而不是 family 文案 —— 文案改一个字判据就失效。 */}
          {sizeCap && (sizeCap.unknown ? null : (
            <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
              候选已按 {sizeCap.family} 的官方支持范围过滤；手动输入不受限制。
            </span>
          ))}
        </label>
      )}
      {/* r87 首屏:每次都可能要改的两项(分辨率档 / 张数)。字段按 (方言, 模型) 能力表显隐 ——
          文档没写该模型收这个键就不显示,别让用户填出一个必然被忽略或 400 的值。 */}
      {form.protocol === 'openai' && (sizeCap?.resolutions || has('n')) && (
        <div className="grid grid-cols-2 gap-2">
          {sizeCap?.resolutions && (
            <div className="space-y-1"><span className={labelCls}>分辨率档（resolution）</span>
              <div className="flex items-center gap-0.5 p-0.5 rounded-md bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] font-body w-max">
                {['', ...sizeCap.resolutions].map((r) => (
                  <button
                    type="button"
                    key={r || 'default'}
                    onClick={() => setForm((f) => ({ ...f, resolution: r }))}
                    className={`px-3 py-0.5 rounded transition-colors ${(form.resolution || '') === r ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}
                  >{r || '默认'}</button>
                ))}
              </div>
              <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                与宽高比共同决定输出像素。选「默认」不发送该字段，由上游按 1k 出图。
              </span>
            </div>
          )}
          {has('n') && (
            <label className="space-y-1"><span className={labelCls}>图像数量（n）</span>
              <UiSelect
                className="w-full"
                value={form.n === '' || form.n === null || form.n === undefined ? '' : String(form.n)}
                onChange={(val) => setForm((f) => ({ ...f, n: val === '' ? '' : Number(val) }))}
                options={[
                  { value: '', label: '默认（1 张）' },
                  ...IMG_COUNTS.map((c) => ({ value: String(c), label: `${c} 张` })),
                ]}
              />
              <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                一次任务出几张图，费用随张数变化，以出图后的实付为准。多张图分别落盘到保存目录，条目里可逐张切换。
              </span>
            </label>
          )}
        </div>
      )}
      {/* r87 高级参数:首屏只留必填与常改项,其余折叠(与 r84 的 mj 同款)。 */}
      {form.protocol === 'openai' && (has('quality') || has('outputFormat') || has('background') || has('moderation') || has('nsfwCheck')) && (
        <details className="rounded-md border border-canvas-deep px-2 py-1.5">
          {/* 摘要按【实际渲染出来的字段】拼:能力表按 (方言, 模型) 显隐,写死四项的话
              apimart 中转渠道(只放开 nsfw_check)的折叠条会承诺三个里面根本没有的控件。 */}
          <summary className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body cursor-pointer select-none">
            高级参数（{ADVANCED_FIELD_LABELS.filter(([f]) => has(f)).map(([, l]) => l).join(' / ')}）
          </summary>
          <div className="pt-2 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              {has('quality') && (
                <label className="space-y-1"><span className={labelCls}>质量（quality）</span>
                  <UiSelect
                    className="w-full"
                    value={form.quality || ''}
                    onChange={setVal('quality')}
                    options={[
                      { value: '', label: '默认（不指定）' },
                      ...(sizeCap.qualities || []).map((q) => ({ value: q, label: IMG_QUALITY_LABELS[q] || q })),
                    ]}
                  />
                </label>
              )}
              {has('outputFormat') && (
                <label className="space-y-1"><span className={labelCls}>输出格式（output_format）</span>
                  <UiSelect
                    className="w-full"
                    value={form.outputFormat || ''}
                    onChange={setVal('outputFormat')}
                    options={[
                      { value: '', label: '默认（png）' },
                      ...(sizeCap.formats || []).map((f) => ({ value: f, label: IMG_FORMAT_LABELS[f] || f })),
                    ]}
                  />
                </label>
              )}
              {has('background') && (
                <label className="space-y-1"><span className={labelCls}>背景（background）</span>
                  <UiSelect
                    className="w-full"
                    value={form.background || ''}
                    onChange={setVal('background')}
                    options={[
                      { value: '', label: '默认（不指定）' },
                      ...IMG_BACKGROUNDS.map(([v, l]) => ({ value: v, label: l })),
                    ]}
                  />
                </label>
              )}
              {has('moderation') && (
                <label className="space-y-1"><span className={labelCls}>审核强度（moderation）</span>
                  <UiSelect
                    className="w-full"
                    value={form.moderation || ''}
                    onChange={setVal('moderation')}
                    options={[
                      { value: '', label: '默认（不指定）' },
                      ...IMG_MODERATIONS.map(([v, l]) => ({ value: v, label: l })),
                    ]}
                  />
                  <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                    出图时上游模型的内容过滤松紧{has('nsfwCheck') ? '，与「提交前预审」是两件不同的事' : ''}。
                  </span>
                </label>
              )}
            </div>
            {bgConflict && (
              <span className="text-[length:var(--fs-ui)] text-error font-body leading-snug block">
                背景选择透明时，输出格式必须是 png 或 webp；当前的 jpeg 不支持透明通道，上游会返回错误。
              </span>
            )}
            {has('nsfwCheck') && (
              <label className="flex items-start gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.nsfwCheck === true}
                  onChange={(e) => setForm((f) => ({ ...f, nsfwCheck: e.target.checked }))}
                  className="mt-0.5 accent-accent shrink-0"
                />
                <span className="space-y-0.5">
                  <span className={`${labelCls} block`}>提交前预审（nsfw_check）</span>
                  <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                    提交前先用 omni-moderation-latest 审核提示词与输入图片，会额外增加成本与延迟。{has('moderation') ? '与「审核强度」是两件不同的事：本项发生在提交前，审核强度作用于出图时的内容过滤。' : ''}
                  </span>
                </span>
              </label>
            )}
          </div>
        </details>
      )}
      {/* r84:版本 / 速度是文档明列取值的具名参数,做成下拉;冷门参数(stylize / chaos / seed …)
          仍走附加参数 JSON,但给一份可直接复制的样例 —— 用户原话是「不会写」。
          默认折叠:首屏留给地址 / 密钥 / 模型 / 比例这些必填项。 */}
      {mjProto && (
        <div className="rounded-md border border-canvas-deep px-2 py-1.5">
          <div className="pt-0 space-y-2">
            <div className="space-y-1"><span className={labelCls}>风格分档</span>
              <div className="flex items-center gap-0.5 p-0.5 rounded-md bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] font-body w-max">
                {MJ_VERSION_GROUPS.map((g) => (
                  <button
                    type="button"
                    key={g.id}
                    title={g.hint}
                    onClick={() => setForm((f) => ({ ...f, mjVersion: g.id === 'niji' ? g.versions[0] : '' }))}
                    className={`px-3 py-0.5 rounded transition-colors ${g.id === mjGroup.id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}
                  >{g.label}</button>
                ))}
              </div>
              <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">{mjGroup.hint}</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1"><span className={labelCls}>版本</span>
                <UiSelect
                  className="w-full"
                  value={form.mjVersion || ''}
                  onChange={setVal('mjVersion')}
                  options={[
                    ...(mjGroup.id === 'mj' ? [{ value: '', label: '默认（不指定版本）' }] : []),
                    ...mjGroup.versions.map((v) => ({ value: v, label: MJ_VERSION_LABEL[v] || `v${v}` })),
                  ]}
                />
              </label>
              <label className="space-y-1"><span className={labelCls}>速度</span>
                {/* 8.x 上 turbo 那一项禁选:上游照 turbo 收 2.22 倍的钱、耗时却和 fast 没差。
                    已存 turbo 的 provider 仍原样回填(下面 value 用的就是存的原值)。 */}
                <UiSelect
                  className="w-full"
                  value={form.mjSpeed || ''}
                  onChange={setVal('mjSpeed')}
                  options={MJ_SPEEDS.map((s) => ({
                    value: s.id,
                    label: s.label,
                    disabled: s.id === 'turbo' && !!mjCaps.disabled.speedTurbo,
                  }))}
                />
                {mjCaps.disabled.speedTurbo && (
                  <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">{MJ_TURBO_NOTE}</span>
                )}
              </label>
            </div>
            {/* r94 标量参数默认值。控件按当前版本显隐/禁用;生图区还能对单次生成做覆盖。 */}
            <MjParamFields caps={mjCaps} values={mjParams} onChange={setMjParam} speed={form.mjSpeed} />
            {/* r94 垫图传法(第三段:参考图)。只有 apimart 形态的 mj 有这个选择 ——
                mj-proxy 固定以 base64 随请求提交,给个选择框只会让人以为能改。 */}
            {form.protocol === 'mj' ? (
              <div className="space-y-1"><span className={labelCls}>垫图传法（本地图片怎么发给上游）</span>
                <div className="space-y-1">
                  {MJ_REF_MODES.map((m) => (
                    <label key={m} className="flex items-start gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="cgui-mj-ref-mode"
                        checked={refMode === m}
                        onChange={() => setForm((f) => ({ ...f, mjRefMode: m }))}
                        className="mt-0.5 accent-accent shrink-0"
                      />
                      <span className="space-y-0.5">
                        <span className={`${labelCls} block`}>{MJ_REF_MODE_META[m][0]}</span>
                        <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">{MJ_REF_MODE_META[m][1]}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                  只影响「垫图」这一类参考图。角色 / 风格参考（--cref / --oref / --sref）的值在任何传法下都只能是公网图片链接。
                </span>
              </div>
            ) : (
              <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
                该协议固定以 base64 随请求提交垫图，没有「垫图传法」可选。
              </span>
            )}
          </div>
        </div>
      )}
      {/* r54:图生图形态。两种协议形态官方不兼容 —— OpenAI 有 /images/edits 端点,
          方舟(Seedream)没有,图生图靠 generations 的 image 字段。选错则上游 404/400。 */}
      {form.protocol === 'openai' && (
        <label className="space-y-1 block"><span className={labelCls}>图生图形态（带参考图时使用）</span>
          <UiSelect
            className="w-full"
            value={form.i2iMode || 'edits'}
            onChange={setVal('i2iMode')}
            options={I2I_MODES.map((m) => ({ value: m.id, label: m.label }))}
          />
          <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
            OpenAI 官方形态发往 /images/edits，参考图以 multipart 上传；方舟形态仍发往 /images/generations，参考图以 image 字段随请求体发送。不带参考图时两者请求一致。
          </span>
        </label>
      )}
      <div className="space-y-1">
        <span className={labelCls}>保存路径（必填，出图后自动落盘到此目录）</span>
        <div className="flex gap-1.5">
          <input className={inputCls} name="savePath" value={form.savePath} onChange={set('savePath')} placeholder="/Users/you/Pictures/ai" />
          <button type="button" onClick={choosePath} className="shrink-0 px-2 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 flex items-center gap-1">
            <FolderOpen size={14} />选择
          </button>
        </div>
        {!isTauri() && (
          <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
            浏览器访问时没有原生文件夹选择器：「选择」会在运行 GUI 的那台机器上弹出对话框，也可直接手动填写绝对路径。
          </div>
        )}
      </div>
      {/* r56:按 provider 的正向代理。生图链路(生成 / 拉取模型 / 图片下载)是服务端发起的,
          不读系统代理设置,被墙的域名只能靠这个字段指定出口。 */}
      <label className="space-y-1 block"><span className={labelCls}>代理地址（可选）</span>
        <input className={inputCls} value={form.proxyUrl || ''} onChange={set('proxyUrl')} placeholder="http://127.0.0.1:7897" autoComplete="off" />
        <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug block">
          留空直连。填写后本 provider 的生成、拉取模型、图片下载均经此代理（如 Clash 本机端口）；地址不支持内嵌账号密码。
        </span>
      </label>
      <label className="space-y-1 block"><span className={labelCls}>附加参数（可选，JSON 对象，原样并入请求体）</span>
        <textarea className={`${inputCls} font-mono text-[length:var(--fs-ui)] leading-[var(--lh-ui)] resize-y min-h-[52px]`} value={form.extra} onChange={set('extra')} placeholder='{"quality": "high"}' />
      </label>
      {err && <div className="text-[length:var(--fs-ui)] leading-[1.2] text-error font-body">{err}</div>}
      <div className="flex gap-2">
        <button type="button" disabled={saving} onClick={save} className="px-3 py-1.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body disabled:opacity-50 flex items-center gap-1">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}保存
        </button>
        <button type="button" onClick={onCancel} className="px-3 py-1.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body">取消</button>
      </div>
      {/* r52:拉取结果的勾选弹窗。确认后并进白名单(原有项一律保留),随「保存」落盘。 */}
      {/* r87:「浏览」= 全量候选 + 搜索,选中回填输入框。刻意用【模态】不用锚定浮层 ——
          本表单在滚动容器里,浮层在 WKWebView 下的定位与 sticky 都踩过坑(r83 已就此改过)。 */}
      {browsing && (
        <ModelPickModal
          candidates={form.models || []}
          existing={form.model ? [form.model] : []}
          title="选择模型"
          onClose={() => setBrowsing(false)}
          onPick={(id) => { setForm((f) => ({ ...f, model: id })); setBrowsing(false); }}
        />
      )}
      {pickCandidates && (
        <ModelPickModal
          candidates={pickCandidates}
          existing={form.models || []}
          onClose={() => setPickCandidates(null)}
          onConfirm={(ids) => {
            // r125:以勾选为准 —— 勾掉的候选移除、新勾的加入;不在本次目录里的既有候选原样保留。
            const catalog = pickCandidates || [];
            setForm((f) => ({ ...f, models: replaceModelLines(f.models || [], catalog, ids) }));
            setPickCandidates(null);
            setModelsMsg('已按勾选更新候选列表，点击「模型」输入框即可选择；点「保存」后持久生效。');
          }}
        />
      )}
    </div>
  );
}

// r102 的「清空收起预览」原本是一个组件内布尔,而切面板会整块卸载重挂这个组件(r106 复现:
// 布尔回到 false,loadHistory 又把 currentId 落到最近一张完成图 → 预览又冒出来)。
// 改成记「被清掉的那条任务 id」:渲染判据变成 id 对不上才显示,语义天然自洽 —— 用户重新
// 选一张(pickShot)或受理新任务时 currentId 本来就变了,不必在各处手动清标志。
// 模块级变量活过面板卸载(单窗口内同一时刻只有一个生图面板,面板无 per-pane 语义)。
// r123 R5(用户 2026-09-21:「每次清空预览后,下次打开仍然显示」):r102/r106 刻意不落盘,刷新页面或重开
// 应用后记号丢失,历史加载又把最近一张完成图当当前图显示出来 —— 本轮改为落 localStorage
// (键 cgui-image-dismissed-preview,值 = 被清掉的任务 id;空串或无键 = 没收起)。撤回点不变:受理新任务、
// 用户重新选一张时写空;被清掉的那条记录已被删除时(loadHistory 里发现它不在历史里)也清掉,不留脏记号。
// 读写包 try/catch(隐私模式 / 配额满时退化成只在内存里记,与 PROMPT_DRAFT_KEY 同款)。
const DISMISSED_PREVIEW_KEY = 'cgui-image-dismissed-preview';
function readDismissedPreview() {
  try { return localStorage.getItem(DISMISSED_PREVIEW_KEY) || ''; } catch { return ''; }
}
function writeDismissedPreview(id) {
  try { if (id) localStorage.setItem(DISMISSED_PREVIEW_KEY, id); else localStorage.removeItem(DISMISSED_PREVIEW_KEY); } catch { /* 记不住就只在内存里记 */ }
}
let dismissedPreviewId = readDismissedPreview();

export default function ImagePanel() {
  const [providers, setProviders] = useState([]);
  const [selId, setSelId] = useState('');
  const [prompt, setPrompt] = useState(readPromptDraft);
  const [submitting, setSubmitting] = useState(false); // 只是"受理请求"这一瞬,生成态看历史
  const [err, setErr] = useState('');
  const [history, setHistory] = useState([]); // 服务端持久化历史(≤100 条,新在前)
  const [currentId, setCurrentId] = useState('');
  // r95:放大层当前这张 = { id, index }(哪条任务的第几张),src/name/path 全部现算。
  // 刻意不存 src 快照:轮询每 1.5s 换一遍 history,快照会过期,也没法在序列里左右移动。
  const [zoom, setZoom] = useState(null);
  // r102:「清空」后隐藏上一轮的预览,直到受理新任务或用户在任务列表重新选一张。
  // 不动 currentId(loadHistory 的回落规则被 r95 锁死),只记「哪条被清掉了」(见模块级
  // dismissedPreviewId 的说明)。state 只是给本组件一次重渲染,模块变量才是跨挂载的记忆。
  const [dismissedId, setDismissedId] = useState(dismissedPreviewId);
  const dismissPreview = (id) => { dismissedPreviewId = id; writeDismissedPreview(id); setDismissedId(id); };
  // r94 像素尺寸:图片本身是唯一可靠来源(比例/版本只是请求参数,开 HD 或真放大后实际像素
  // 与它们对不上)。按图片 URL 记一份 naturalWidth×naturalHeight;预览区与放大层看的永远
  // 是同一个 URL(方向键切图会把预览区一起带过去),所以只在预览区测一次,两处都有值。
  const [dims, setDims] = useState({});
  // r94 1:1 原始像素查看:放大层是哑组件(r95 锁死不许有 state),开关只能放在这里。
  const [actualSize, setActualSize] = useState(false);
  const [tab, setTab] = useState('gen'); // gen | jobs —— 局部态,切 tab 不重挂面板,轮询照跑
  const [taskView, setTaskView] = useState(readTaskView); // grid | list
  const [form, setForm] = useState(null); // null = 不在表单态
  // r54 参考图(图生图)。刻意【不进 localStorage 草稿】:一张图就能把 5MB 配额撑爆,
  // 重开面板参考图清空可接受(提示词照旧保留)。
  const [refs, setRefs] = useState([]);
  // r94:参考图链接输入框(Tauri 下没有 window.prompt 可用)与"正在上传第几条"。
  const [refUrlDraft, setRefUrlDraft] = useState('');
  const [uploadingRef, setUploadingRef] = useState(-1);
  // r94「本次参数」:只覆盖这一单,不写回 provider(换个 stylize 试一版不该去改配置)。
  const [mjOverrides, setMjOverrides] = useState({});
  // r84 多图:条目 id → 选中的第几张。没有记录 = 第 0 张(单图条目永远走这条)。
  // 刻意不持久化:它是"我现在在看哪张",不是配置。
  const [picked, setPicked] = useState({});
  // r54 删除:selectMode = 批量选择开关,selectedIds = 勾中的 jobId 集合。
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const promptRef = useRef(null);
  const refFileRef = useRef(null);
  const userPickedProviderRef = useRef(false);
  const providerPickVersionRef = useRef(0);
  const historyRef = useRef([]);
  const providersRef = useRef([]);
  // r58: 关面板时把还挂着的 objectURL 撤掉。用 ref 镜像 refs 是为了让卸载 effect 的依赖
  // 数组保持空 —— 依赖 refs 的话每次增删都会跑一遍清理,把当前正在显示的预览撤没。
  const refsRef = useRef([]);
  useEffect(() => { refsRef.current = refs; }, [refs]);
  useEffect(() => () => { refsRef.current.forEach(revokeRefPreview); }, []);

  // r87 预估价:仅 apimart 方言有(官方 Images API 没有报价接口)。服务端算好直接给数,
  // 拿不到一律 null → 不显示。刻意不做重试/不报错:预估是锦上添花,不该干扰出图。
  const [estCredits, setEstCredits] = useState(null);
  const [estN, setEstN] = useState(1); // 预估对应的张数(服务端按能力表门控后的 n)

  const load = useCallback(async (preferId) => {
    try {
      const r = await fetch('/api/image-providers');
      const d = await r.json();
      const list = d.providers || [];
      providersRef.current = list;
      if (preferId && list.some((p) => p.id === preferId)) {
        userPickedProviderRef.current = true;
        providerPickVersionRef.current += 1;
      } else if (list.length) {
        const lastId = readLastProviderId();
        if (lastId && !list.some((p) => p.id === lastId)) {
          writeLastProviderId('');
        }
      }
      setProviders(list);
      setSelId((cur) => pickDefaultProviderId(list, {
        preferId,
        currentId: cur,
        userPicked: userPickedProviderRef.current,
        historyList: historyRef.current,
      }));
    } catch { /* 面板打开时后端未就绪:留空列表,用户点刷新即可 */ }
  }, []);
  useEffect(() => { load(); }, [load]);

  // 切 provider(或保存后重载配置)时重新问一次预估;组件卸载/再切走时丢弃迟到的响应。
  useEffect(() => {
    if (!selId) { setEstCredits(null); return undefined; }
    let alive = true;
    setEstCredits(null);
    fetch(`/api/image/pricing?providerId=${encodeURIComponent(selId)}`)
      .then((r) => r.json())
      .then((d) => {
        if (!alive) return;
        setEstCredits(typeof d?.credits === 'number' ? d.credits : null);
        setEstN(Number.isInteger(d?.n) && d.n >= 1 ? d.n : 1);
      })
      .catch(() => { if (alive) setEstCredits(null); });
    return () => { alive = false; };
  }, [selId, providers]);

  // 提示词草稿:每次输入即写 localStorage,重开面板/刷新都填回原文(用户要求生成后也不清空)。
  const setPromptDraft = useCallback((v) => {
    setPrompt(v);
    try { localStorage.setItem(PROMPT_DRAFT_KEY, v); } catch { /* 隐私模式/配额满:草稿丢了不影响出图 */ }
  }, []);

  // r59:点「恢复」是程序化写入 —— 纯 setState 不产生 input 事件,被覆盖掉的原提示词
  // ⌘Z 撤不回。经 applyProgrammaticText 写(旧值先入栈 + 派发 input 带动 onChange →
  // setPromptDraft 照常写草稿)。框未挂载时退回直接 setState,不丢回填。
  const restorePrompt = useCallback((v) => {
    const el = promptRef.current;
    if (el) applyProgrammaticText(el, v);
    else setPromptDraft(v);
  }, [setPromptDraft]);

  const setTaskViewPref = useCallback((v) => {
    setTaskView(v);
    try { localStorage.setItem(TASK_VIEW_KEY, v); } catch { /* 存不下就只在本次会话生效 */ }
  }, []);

  // 输入框随内容长高(上限 240px,再多则框内滚动)。挂载恢复草稿、点「恢复」回填都会
  // 改 prompt → 这个 effect 一并覆盖,不必各处手动调。
  const fitPrompt = useCallback(() => {
    const el = promptRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // 判官r51必修:display:none(在任务列表页点「恢复」时)下 scrollHeight 恒 0,写 0px
    // 会让切回生图页后输入框塌成一条缝 —— 隐藏时不测高,交给 deps 里的 tab 切回补跑。
    if (el.value && el.scrollHeight === 0) { el.style.height = ''; return; }
    el.style.height = (el.value ? Math.min(el.scrollHeight, 240) : 64) + 'px';
  }, []);
  useEffect(() => { fitPrompt(); }, [prompt, tab, fitPrompt]);

  const loadHistory = useCallback(async () => {
    try {
      const r = await fetch('/api/image/history');
      const d = await r.json();
      const list = Array.isArray(d.history) ? d.history : [];
      historyRef.current = list;
      setHistory(list);
      const provList = providersRef.current;
      // 冷启动竞态兜底：若 localStorage 无有效记忆且用户未手选，load() 先返回设了 list[0]，
      // 这里按历史最近任务补切回对应且仍存在的 provider。
      if (provList.length && !userPickedProviderRef.current) {
        const lastId = readLastProviderId();
        const hasValidLast = Boolean(lastId && provList.some((p) => p.id === lastId));
        if (!hasValidLast) {
          const histProvId = list.find((h) => h?.providerId && provList.some((p) => p.id === h.providerId))?.providerId || '';
          if (histProvId) setSelId((cur) => (cur === histProvId ? cur : histProvId));
        }
      }
      // r123 R5-3:被清掉的那条已不在历史里(被删除)→ 记号作废,免得 localStorage 里留一个指向不存在记录的脏值。
      if (dismissedPreviewId && !list.some((h) => h.id === dismissedPreviewId)) {
        dismissedPreviewId = ''; writeDismissedPreview(''); setDismissedId('');
      }
      // 面板重开时的当前预览:优先保持已选中那条,否则取最近一条已完成的。
      setCurrentId((cur) => (list.some((h) => h.id === cur) ? cur : (list.find((h) => h.status === 'done')?.id || '')));
    } catch { /* 后端未就绪:下次轮询/重开面板再拉 */ }
  }, []);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const running = history.filter((h) => h.status === 'running');
  const hasRunning = running.length > 0;
  // 轮询:有任务在跑就 1.5s 拉一次,全部落终态自动停。卸载只清 interval —— 任务在服务端
  // 跑,关面板不影响它。
  useEffect(() => {
    if (!hasRunning) return undefined;
    const timer = setInterval(loadHistory, POLL_MS);
    return () => clearInterval(timer);
  }, [hasRunning, loadHistory]);

  const selected = providers.find((p) => p.id === selId) || null;
  // r94 Midjourney 派生态:能力按版本(哪些参考图用途可用)、垫图传法,以及三条
  // 「点了要么花钱、要么必然被上游拒」的判据 —— 三条都在 generate 之前当场拦下。
  const mjSelected = isMjProtocol(selected?.protocol);
  const mjCapsSel = mjCapsFor(selected?.mjVersion);
  const mjRefRoles = MJ_REF_ROLES.filter(([id]) => id === 'image' || mjCapsSel.fields.includes(id));
  const isLocalRef = (r) => r.kind !== 'url';
  const needRefUpload = mjRefModeFor(selected) === 'upload' && refs.some((r) => refRole(r) === 'image' && isLocalRef(r));
  const refModeUrlOnly = mjRefModeFor(selected) === 'url' && refs.some((r) => refRole(r) === 'image' && isLocalRef(r));
  const localNonImageRef = mjSelected && refs.some((r) => refRole(r) !== 'image' && isLocalRef(r));
  // 三条同步协议(openai / gemini / chat)发的是图片内容本身,不接受图片链接 —— 服务端会
  // 当场 400,这里同样先说清楚,别让用户以为链接生效了。
  const urlRefOnNonMj = !!selected && !mjSelected && refs.some((r) => r.kind === 'url');
  // r94「将要发送」:与服务端【同一个函数】编译,所以这里显示的串就是条目里的 mjPromptSent。
  // 速度先过 mjEffectiveSpeed:8.x 上的 turbo 会按 fast 下发(provider 里存的值不变)。
  const mjSpeedEff = mjEffectiveSpeed(selected?.mjVersion, selected?.mjSpeed);
  const mjRefOf = (role) => refs.find((r) => refRole(r) === role) || null;
  const mjRefUrl = (role) => mjRefOf(role)?.url || '';
  const mjRefWeight = (role) => { const hit = mjRefOf(role); return hit && hit.weight !== undefined ? hit.weight : ''; };
  const mjCompiled = compileMjFlags({
    ...(selected?.mjParams || {}), ...mjOverrides,
    ar: selected?.size || '',
    iw: mjRefOf('image') ? mjRefWeight('image') : '',
    cref: mjRefUrl('cref'), cw: mjRefWeight('cref'),
    oref: mjRefUrl('oref'), ow: mjRefWeight('oref'),
    sref: mjRefUrl('sref'), sw: mjRefWeight('sref'),
  }, {
    version: selected?.mjVersion, speed: mjSpeedEff.speed, carrier: selected?.protocol, prompt: prompt.trim(),
  });
  // mj-proxy 的版本 flag 由方言层拼在提示词末尾(apimart 走结构化字段),预览按同一口径补上;
  // 提示词里已手写 --v / --niji 时不再补第二个。
  const mjHasFlag = (flag) => new RegExp(`(^|\\s)${flag}(\\s|$)`).test(mjCompiled.prompt);
  const mjVersionFlag = selected?.protocol !== 'mj-proxy' || !selected?.mjVersion ? ''
    : mjCapsSel.niji
      ? (mjHasFlag('--niji') ? '' : `--niji ${mjCapsSel.base}`)
      : (mjHasFlag('--v') ? '' : `--v ${mjCapsSel.base}`);
  const mjPromptSent = [mjCompiled.prompt, mjVersionFlag].filter(Boolean).join(' ');
  // mj-proxy 只在 fast / turbo 时真发 accountFilter.modes(§4.1),relax 什么都不发 ——
  // 预览再写"由账号筛选发送"就是撒谎:那一档实际由上游账号自己决定。
  const mjProxyRelax = selected?.protocol === 'mj-proxy' && !['fast', 'turbo'].includes(mjSpeedEff.speed);
  const mjViaBody = mjCompiled.viaBody.filter((v) => !(mjProxyRelax && v.field === 'speed'));
  // 本次覆盖:空串 = 清掉这次的覆盖(回到 provider 默认值);布尔的 false 要留下 —— 那是
  // "这一单不要这个开关",删掉就变成了"跟随默认"。
  const setMjOverride = (f, val) => setMjOverrides((cur) => {
    const next = { ...cur };
    if (val === '' || val === null || val === undefined) delete next[f];
    else next[f] = val;
    return next;
  });
  // 有任务在跑【不】禁用生成:服务端支持并发(上限 3),点一次就多一个任务。
  // submitting 只挡请求发出的那一瞬(防双击重复提交)。
  const canGenerate = !!selected && !!selected.savePath && !!prompt.trim() && !submitting;
  const current = history.find((h) => h.id === currentId) || null;
  // 「清空」收起预览的判据（r106：判据是"当前这张就是被清掉的那张"，不再是"用户清空过"这个
  // 状态位 —— 后者存在组件里，面板切走重挂就丢了，预览会复现）。派生成一个名字，渲染门与
  // 「清空」按钮的禁用条件同口径，免得两处各写一遍比较。
  const previewHidden = !!current && current.id === dismissedId;
  // 任务列表:running 排最上,其余保持时间倒序(sort 稳定,组内次序不变)。
  const ordered = [...history].sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1));
  // r84:条目上"当前这张"的三件套。单图条目(无 files)与改动前逐字等价。
  const shotIdx = (h) => pickedIndex(h, picked[h.id]);
  const shotFile = (h) => pickedFile(h, picked[h.id]);
  const shotUrl = (h) => pickedPreviewUrl(h, picked[h.id]) || h.previewUrl || '';
  // 重新选一张(可能就是被清掉的那条,currentId 不变)→ 显式撤回清空标记。
  const pickShot = (h, i) => { setCurrentId(h.id); setPicked((m) => ({ ...m, [h.id]: i })); dismissPreview(''); };
  // r94:图片加载完成时把真实像素记下来(键取 src 属性原文,el.src 会被浏览器补成绝对地址,
  // 与 shotUrl() 给的相对路径对不上)。同尺寸不写 state,免得每次轮询重渲染都换一个新对象。
  const measureShot = (e) => {
    const el = e.currentTarget;
    const key = el.getAttribute('src') || '';
    const w = el.naturalWidth;
    const h = el.naturalHeight;
    if (!key || !w || !h) return;
    setDims((m) => (m[key]?.w === w && m[key]?.h === h ? m : { ...m, [key]: { w, h } }));
  };
  const dimText = (url) => { const d = dims[url]; return d ? `${d.w}×${d.h}` : ''; };
  // r95 方向键切图:把任务列表拍平成一条可浏览序列 —— 顺序与用户在列表里看到的逐字一致,
  // 所以序列取自 ordered 而不是 history。Lightbox 只管发方向,序列与位置都在这里算。
  const shots = flattenBrowsable(ordered);
  const zoomPos = shotPos(shots, zoom);
  const zoomEntry = zoom ? history.find((h) => h.id === zoom.id) : null;
  // 放大层这张图的 URL:与预览区 shotUrl(current) 同口径同一个串(切图时 goShot 会把
  // 预览区一并带到同一张),所以 dims 里查得到它的像素。
  const zoomSrc = zoomEntry ? (pickedPreviewUrl(zoomEntry, zoom.index) || zoomEntry.previewUrl || '') : '';
  const goShot = (dir) => {
    const next = neighbor(shots, zoom, dir);
    if (!next) return; // 到头停住,不循环
    // 只取坐标存进 state:next 还带着 file / prompt,存下来就又成了会过期的快照。
    const { id, index } = next;
    setZoom({ id, index });
    // 选中态跟着走:关掉放大层后预览区与单图操作对着刚看的那张(next 带 id,pickShot 只读 h.id)。
    pickShot(next, index);
  };
  // r84 可追溯:二次操作产生的条目标出"从哪个任务的第几张来的"。
  const originNote = (h) => {
    const kind = mjActionKind(h);
    const tag = `${MJ_ACTION_TAG[kind] || ''}${h.mjIndex || ''}`;
    // 父记录还在列表里才说"来自…":被删掉之后再说"来自上一任务"是找不到的指路。
    const hasParent = history.some((x) => x.id === h.parentId);
    // 按钮形态(真放大等)没有"第几张"这个概念,只说来自上一任务,不编一个 undefined 出来。
    const from = hasParent && h.mjIndex ? ` · 来自上一任务第 ${h.mjIndex} 张` : (hasParent ? ' · 来自上一任务' : '');
    return `${MJ_ACTION_LABELS[kind] || kind} ${tag}${from}`;
  };

  // 参考图选择:单张与张数都先在前端拦一道(超限直接报错不发),真正的闸在服务端。
  const addRefFiles = async (files) => {
    setErr('');
    const picked = Array.from(files || []);
    if (!picked.length) return;
    if (refs.length + picked.length > MAX_REFS) {
      setErr(`参考图最多 ${MAX_REFS} 张，当前已有 ${refs.length} 张`);
      return;
    }
    const next = [];
    for (const f of picked) {
      if (f.size > MAX_REF_BYTES) {
        setErr(`「${f.name}」超过单张上限 ${MAX_REF_BYTES / 1048576}MB，请换用更小的图片`);
        next.forEach(revokeRefPreview); // 半路失败:这一批已建的 objectURL 谁也用不到了
        return;
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ''));
        fr.onerror = () => reject(new Error(`读取「${f.name}」失败`));
        fr.readAsDataURL(f);
      }).catch((e) => { setErr(e.message); return ''; });
      if (!dataUrl) { next.forEach(revokeRefPreview); return; }
      next.push({
        kind: 'upload',
        name: f.name,
        mime: refMime(f),
        dataB64: dataUrl.slice(dataUrl.indexOf(',') + 1),
        // preview 用 objectURL 而不是整份 dataURL:后者与 dataB64 是同一份 base64 的两个
        // 副本,6×15MB 时渲染进程凭空多背 ~240MB(Win 上 OOM 白屏,wry 还没接 ProcessFailed
        // 不会自愈)。objectURL 只是个句柄,代价是生命周期得自己管 → revokeRefPreview。
        preview: URL.createObjectURL(f),
      });
    }
    setRefs((cur) => [...cur, ...next].slice(0, MAX_REFS));
  };

  // r94 参考图链接:URL 型参考图不下载、不预览缩略图 —— 面板一旦渲染 <img> 就等于替用户
  // 向那个第三方地址发了一次请求。链接原样转给上游,是否可达由上游说了算。
  const addRefUrl = () => {
    const url = refUrlDraft.trim();
    setErr('');
    if (!url) return;
    if (!/^https:\/\/\S+$/i.test(url)) {
      setErr('参考图链接必须是 https 公网图片地址（不接受 http 与含空格的链接）');
      return;
    }
    if (refs.length >= MAX_REFS) { setErr(`参考图最多 ${MAX_REFS} 张`); return; }
    setRefs((cur) => [...cur, { kind: 'url', url, name: url.split('/').pop() || url, role: 'image' }]);
    setRefUrlDraft('');
  };
  const setRefField = (i, patch) => setRefs((cur) => cur.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  /**
   * r94:把一张本地参考图上传到上游换公网链接(唯一会产生上传费用的动作,每张约 $0.05)。
   * 必须是【用户显式点】的 —— 生成链路在任何垫图传法下都不隐式走这里。
   */
  const uploadRef = async (i) => {
    const r = refs[i];
    if (!r || r.kind === 'url' || !selected) return;
    setErr('');
    setUploadingRef(i);
    try {
      const ref = r.kind === 'history'
        ? { kind: 'history', file: r.file }
        : { kind: 'upload', name: r.name, mime: r.mime, dataB64: r.dataB64 };
      const res = await fetch('/api/image/upload-ref', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: selId, ref }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.ok || !d.url) throw new Error(d.error || `上传失败（${res.status}）`);
      revokeRefPreview(r); // 换成链接之后那张 objectURL 再没人用
      setRefField(i, {
        kind: 'url', url: d.url, preview: '', file: undefined, dataB64: undefined, expiresAt: d.expiresAt,
      });
    } catch (e) {
      setErr(e.message);
    } finally {
      setUploadingRef(-1);
    }
  };

  // 「以此图修改」:引用已生成的图 —— 只传 file 路径,不把图片内容回传一遍。
  // r84:作用于【当前选中那张】—— 多图任务里恒取第一张的话,后 3 张永远改不了。
  const addHistoryRef = (h) => {
    setErr('');
    setTab('gen');
    const file = shotFile(h);
    if (!file) return;
    setRefs((cur) => {
      if (cur.some((r) => r.kind === 'history' && r.file === file)) return cur;
      if (cur.length >= MAX_REFS) { setErr(`参考图最多 ${MAX_REFS} 张`); return cur; }
      return [...cur, { kind: 'history', file, name: file.split(/[/\\]/).pop(), preview: entryPreviewUrl(file) }];
    });
  };

  // r84「清空」:一键清掉提示词与参考图,准备下一张。刻意【不弹确认】——
  // 它是随手要用的动作,且提示词经 restorePrompt 写入(走撤销通道,⌘Z 能撤回),
  // 参考图重新选也就几秒。restorePrompt('') 同时会把 localStorage 草稿写空 ——
  // 只清内存的话刷新一下提示词又回来了(草稿是刻意持久的)。
  const clearInputs = () => {
    // r102:清空也收起上一轮的图片预览(r106:记的是「哪条被清掉」,所以面板切走再挂回来
    // 预览仍不复现)。此刻没显示任何图时记空串 = 无可收起。
    dismissPreview(current?.id || '');
    setErr('');
    restorePrompt('');
    refs.forEach(revokeRefPreview); // objectURL 不撤就一直挂在文档上
    setRefs([]);
  };

  const generate = async () => {
    if (!canGenerate) return;
    // r94:三条【要么花钱、要么必然被上游拒】的情况在这里当场拦下,不发请求。
    // 尤其是 upload 档:generate 永不隐式上传,否则点一次生成就背着用户产生上传费用。
    if (needRefUpload) {
      setErr('当前 provider 的垫图传法是「先上传换链接」：请先点该参考图上的「上传换链接」（每张约 $0.05，链接 72 小时有效），或把垫图传法改成 inline（base64 直传）');
      return;
    }
    if (refModeUrlOnly) {
      setErr('当前 provider 的垫图传法只接受公网图片链接：请把垫图传法改成 upload 或 inline，或先自行把图片传到图床后用「添加图片链接」填进来');
      return;
    }
    if (urlRefOnNonMj) {
      setErr('该 provider 的协议不接受图片链接形式的参考图：请改用「添加参考图」选择本地文件，或用任务列表里的「以此图修改」引用已生成的图');
      return;
    }
    if (localNonImageRef) {
      setErr('角色 / 风格参考（--cref / --oref / --sref）的值只能是公网图片链接：请对该图先「上传换链接」，或直接用「添加图片链接」填一个链接');
      return;
    }
    const submitProviderId = selId;
    const submitPickVersion = providerPickVersionRef.current;
    userPickedProviderRef.current = true;
    setSubmitting(true); setErr('');
    try {
      const payload = { providerId: submitProviderId, prompt };
      // r94:本次参数与 provider 默认值在服务端浅合并(本次值优先);没覆盖就不发这个键。
      if (mjSelected && Object.keys(mjOverrides).length) payload.mjParams = mjOverrides;
      if (refs.length) {
        // r94:role 决定这张图是垫图还是某个 flag 的值,weight 编译成 --iw / --cw / --ow / --sw。
        // 两者都是 per-request 的 —— 换张参考图不该去改 provider 配置。
        payload.refs = refs.map((r) => {
          const w = r.weight === '' || r.weight === undefined || r.weight === null ? {} : { weight: Number(r.weight) };
          if (r.kind === 'history') return { kind: 'history', file: r.file, role: refRole(r), ...w };
          if (r.kind === 'url') return { kind: 'url', url: r.url, role: refRole(r), ...w };
          return { kind: 'upload', name: r.name, mime: r.mime, dataB64: r.dataB64, role: refRole(r), ...w };
        });
      }
      const r = await fetch('/api/image/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      // 413 来自请求体解析层(参考图总体积超过 25MB),响应不是 JSON,得单独给人话。
      if (r.status === 413) throw new Error('参考图总体积过大，请减少参考图数量或换用更小的图片');
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `生成失败（${r.status}）`);
      if (!d.jobId) throw new Error('服务端未返回任务标识');
      if (providerPickVersionRef.current === submitPickVersion) {
        writeLastProviderId(submitProviderId);
      }
      // r95:受理成功就把预览区指向新任务 —— 否则新任务跑着,预览区还挂着上一轮的图。
      // 新任务不是 done,下面的预览区 done 门控自然就不渲染旧图了,不必另加"清预览"开关。
      setCurrentId(d.jobId);
      dismissPreview(''); // r102:新任务受理 → 预览区重新可见(撤回清空标记)
      await loadHistory(); // 拿到 running 条目 → 轮询自动起
    } catch (e) {
      setErr(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (p) => {
    const ok = await confirmDialog(`删除生图 provider「${p.name}」？只删配置，已生成的图片不动。`, { danger: true, confirmText: '删除' });
    if (!ok) return;
    // r126:删除被拒(如 image-providers.json 损坏 → 409 CONFIG_CORRUPT)要让用户看到原因,不再吞掉。
    try {
      const r = await fetch(`/api/image-providers/${p.id}`, { method: 'DELETE' });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || `删除失败（${r.status}）`); }
    } catch (e) { confirmDialog(`删除失败：${e.message}`); }
    load();
  };

  const [revealErr, setRevealErr] = useState('');
  // r84:二次操作(放大 / 变体)的报错。与 revealErr 分开 —— 两者的成因与处置完全不同。
  const [actionErr, setActionErr] = useState('');
  const [actionBusy, setActionBusy] = useState(''); // 提交中的 `${jobId}:${action}:${index}`

  // r26-J6:系统打开失败(非 2xx / 网络异常)要内联提示 —— 原先 catch 静默吞掉,
  // 用户点了「在文件夹中显示」毫无反应,分不清是没点上还是失败了。非阻断操作,
  // 不弹 confirmDialog,在按钮旁给固定文案。
  const reveal = async (file) => {
    setRevealErr('');
    try {
      const r = await fetch('/api/image/reveal', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
    } catch {
      setRevealErr('打开失败：无法在系统文件管理器中显示该文件');
    }
  };

  // r368: 灯箱内「打开所在路径」复用既有 /api/image/reveal（带 savePath 白名单，支持非 $HOME 生图目录）
  const revealInLightbox = useCallback(async (file) => {
    try {
      const r = await fetch('/api/image/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data?.ok) return { ok: true };
      const errText = (typeof data?.error === 'string' && data.error.trim())
        ? data.error.trim()
        : `定位文件失败（HTTP ${r.status}）`;
      return { ok: false, error: errText };
    } catch {
      return { ok: false, error: '定位文件失败：网络异常' };
    }
  }, []);

  // 取消生成中的任务:只作用于点名的那一个 jobId。不弹确认 —— 取消可重发,不是破坏性操作。
  /**
   * r84/r94:对某条已完成的 Midjourney 任务发起二次操作。
   * action 是 mjActionsFor 产出的 Action 对象,两种形态并存:
   *  · customId 形态 —— 上游按钮原样带回(绝不自己拼 hash,拼的上游必拒且可能计费);
   *  · index 形态 —— 四宫格的第 1–4 张,请求体与 r84 逐字相同。
   * 服务端复用同一条流水线(提交 → 轮询 → 落盘),这里只管发起与报错。
   */
  const submitAction = async (h, action) => {
    const busyKey = `${h.id}:${action.id}`;
    if (actionBusy) return; // 双击防重:提交那一瞬只允许一个
    setActionErr('');
    setActionBusy(busyKey);
    try {
      const r = await fetch('/api/image/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: h.id, ...(action.customId ? { customId: action.customId } : { action: legacyMjAction(action.kind), index: action.index }) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `提交失败（${r.status}）`);
      if (d.jobId) setCurrentId(d.jobId); // r95:与「生成」同口径,预览区跟到新任务上
      if (d.jobId) dismissPreview(''); // r102:与「生成」同口径
      loadHistory();
    } catch (e) {
      setActionErr(`${action.label || action.kind}失败：${e.message}`);
    } finally {
      setActionBusy('');
    }
  };

  const cancelJob = async (id) => {
    setErr('');
    try {
      const r = await fetch(`/api/image/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!d.ok && d.error) setErr(d.error);
    } catch {
      setErr('取消失败：请求未能到达后端');
    }
    loadHistory();
  };

  // 删除记录(单删与批量同一条路径)。确认框带「同时删除本地图片文件」勾选框,默认不勾 ——
  // 删记录与删磁盘上的图是两件事,后者不可撤销,必须用户显式勾选。
  const deleteEntries = async (ids) => {
    if (!ids.length) return;
    const runningCount = history.filter((h) => ids.includes(h.id) && h.status === 'running').length;
    const answer = await confirmDialog(
      `删除 ${ids.length} 条生成记录？${runningCount ? `\n其中 ${runningCount} 条仍在生成中，将先取消再删除。` : ''}`,
      { danger: true, confirmText: '删除', checkbox: { label: '同时删除本地图片文件（不可恢复）' } },
    );
    if (!answer?.confirmed) return;
    setErr('');
    try {
      const r = await fetch('/api/image/history/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, deleteFile: !!answer.checked }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || `删除失败（${r.status}）`);
      // 两种"没删掉"成因与解法完全不同,必须分开说:守卫拒 = 去改配置(保存路径),
      // unlink 抛错 = 去关掉占着文件的程序(Windows 上看图程序/缩略图缓存常占着)。
      const notes = [];
      if (d.skipped?.length) notes.push(`${d.skipped.length} 个图片文件未删除：文件路径不在生图 provider 的保存目录之内。`);
      if (d.failed?.length) notes.push(`${d.failed.length} 个图片文件删除失败：文件可能正被其他程序占用，请关闭后重试。`);
      if (notes.length) setErr(notes.join(' '));
    } catch (e) {
      setErr(e.message);
    }
    setSelectedIds(new Set());
    setSelectMode(false);
    // 当前预览若指向被删条目,loadHistory 会自动回退到最近一条已完成的(或清空)。
    await loadHistory();
  };

  const toggleSelected = (id) => setSelectedIds((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // r94:条目上不存协议,只能按 providerId 反查 —— provider 被删或改了协议时返回空串,
  // 动作入口随之消失。
  const protocolOf = (h) => providers.find((p) => p.id === h.providerId)?.protocol || '';
  /**
   * r94 单文件条目的动作条。四宫格(多文件)走缩略条,这里管两种单文件条目:
   *  · 上游给了按钮 —— 逐个渲染,「真放大」(upsample_v*)只可能出现在这里,四宫格父任务的
   *    按钮里从来没有它;
   *  · midjourney-proxy 原版拿不到按钮 —— 但它的一张图【本身就是四宫格】,退化成按第几张
   *    操作(action+index 走 /mj/submit/change),否则这条路在界面上根本点不到。
   * 由 pick / upscale 动作产生的单图条目不给 index 回落:那张图不是四宫格,按第几张操作
   * 要么无意义要么白花钱。
   */
  const mjSoloBar = (h) => {
    if (h.status !== 'done' || entryFiles(h).length > 1) return null;
    if (!h.taskId || !isMjProtocol(protocolOf(h))) return null;
    const fromButtons = mjActionsFor({ buttons: h.mjButtons, protocol: protocolOf(h), imageCount: 1 })
      .filter((a) => a.mode === 'customId' && MJ_RENDERED_KINDS.includes(a.kind));
    // 一张图就是一整个四宫格 = 该协议的 imagine 结果(动作产物不算)。
    const isProxyGrid = protocolOf(h) === 'mj-proxy' && !h.mjAction;
    const acts = fromButtons.length
      ? fromButtons
      : (isProxyGrid ? mjActionsFor({ buttons: [], protocol: protocolOf(h), imageCount: MJ_GRID_POSITIONS.length }) : []);
    if (!acts.length) {
      return <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{MJ_NO_UPSCALE_NOTE}</div>;
    }
    return (
      <div className="space-y-1">
        <div className="flex flex-wrap gap-1">
          {acts.map((act) => (
            <button
              type="button"
              key={act.id}
              disabled={!!actionBusy}
              onClick={() => submitAction(h, act)}
              title={act.mode === 'index'
                ? `${act.label}：作用于四宫格的第 ${act.index} 张（${MJ_GRID_POSITIONS[act.index - 1] || ''}）。${act.kind === 'pick' ? MJ_PICK_NOTE : ''}结果记为新任务（要计费）`
                : (act.kind === 'upscale'
                  ? `${act.label}：由上游按原图重绘出更大的图，结果记为新任务（要计费）`
                  : `${act.label}：结果记为新任务（要计费）`)}
              className="px-1.5 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft font-body hover:bg-accent hover:text-on-accent disabled:opacity-50"
            >{act.label}{act.mode === 'index' ? ` ${MJ_ACTION_TAG[act.kind] || ''}${act.index}` : ''}</button>
          ))}
        </div>
        {!acts.some((a) => a.kind === 'upscale') && (
          <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{MJ_NO_UPSCALE_NOTE}</div>
        )}
      </div>
    );
  };

  // r84 多图缩略条:一个任务出多张时才出现(单图条目返回 null,渲染与改动前一致)。
  // 点某张 = 选中它,上面的大图、放大、以此图修改、在文件夹中显示随之切过去 ——
  // 悬停虽然也能看,但"作用于哪一张"必须由一次明确的点击决定,不能靠鼠标停在哪。
  const imageStrip = (h) => {
    const list = entryFiles(h);
    if (h.status !== 'done' || list.length < 2) return null;
    const cur = shotIdx(h);
    // 二次操作只对两种 Midjourney 协议、且记了上游任务号的条目开放(r84 之前的老记录没有
    // taskId,provider 被删或改了协议时同样不给入口 —— 点了必然失败的按钮不该存在)。
    const canAct = !!h.taskId && ['mj', 'mj-proxy'].includes(providers.find((p) => p.id === h.providerId)?.protocol);
    // 缩略条是按"第几张"操作的:上游按钮里的 U/V 也是每张一个,但序号藏在 customId 的 hash
    // 段里、动作层刻意不解析(拆错就会把两段式按钮读成命令),所以这里恒用 index 形态 ——
    // 真机实测 index 与 custom_id 取出的单图逐字节相同。第 i 格(0 起)对应的 Action 是
    // index: i + 1(上游序号 1 起)。
    const acts = mjActionsFor({ buttons: [], protocol: protocolOf(h), imageCount: list.length });
    return (
      <div className="grid grid-cols-4 gap-1">
        {list.map((f, i) => (
          <div key={f} className={`relative rounded overflow-hidden border ${i === cur ? 'border-accent' : 'border-canvas-deep hover:border-ink-faint'}`}>
            <button
              type="button"
              onClick={() => pickShot(h, i)}
              title={canAct ? `第 ${i + 1} 张（${MJ_GRID_POSITIONS[i] || ''}）：点击选中，大图与单图操作都作用于它；选中后这张下方出现取出单图 / 变体` : `第 ${i + 1} 张：点击选中，大图与单图操作都作用于它`}
              className="block w-full"
            >
              <img src={entryPreviewUrl(f)} alt={`第 ${i + 1} 张`} className="w-full aspect-square object-cover" />
            </button>
            {canAct && i === cur && (
              // 【只给选中那张渲染】动作条,不用 opacity 藏 —— computed opacity:0 的按钮仍然
              // 命中 elementFromPoint,它盖住缩略图底部约 1/4:在没有 hover 的触屏上,
              // "点一下选中"的第一下就会落在隐藏按钮上直接提交一个【要计费】的任务。
              // 隐藏态加 pointer-events-none 也能挡,但少一个"两个类必须同时对"的失效面。
              <div className="absolute inset-x-0 bottom-0 flex gap-px">
                {acts.filter((a) => a.index === i + 1).map((act) => (
                  <button
                    type="button"
                    key={act.id}
                    disabled={!!actionBusy}
                    onClick={() => submitAction(h, act)}
                    title={act.kind === 'pick'
                      ? `${act.label}：取出四宫格里的第 ${i + 1} 张（${MJ_GRID_POSITIONS[i] || ''}）。${MJ_PICK_NOTE}结果记为新任务`
                      : `${act.label}：以第 ${i + 1} 张（${MJ_GRID_POSITIONS[i] || ''}）为基础重新生成一组，结果记为新任务`}
                    className="flex-1 py-0.5 bg-canvas-deep/85 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body hover:bg-accent hover:text-on-accent disabled:opacity-50"
                  >{act.label}</button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  };

  // 两种视图共用的条目操作,避免两处各写一份走样。
  // r123 R3-3:失败条目的诊断详情(默认收起,<details> 不写 open)。人话原因与建议动作已在 h.error 里
  // (服务端 error = summary + 「。」+ action),这里只放展开才需要看的:最终请求地址 / HTTP 状态 /
  // content-type / 上游正文前 300 字 / 任务号(可复制)。老条目没有 errorInfo → 不渲染,保持旧样式。
  const errorDetail = (h) => {
    const info = h?.errorInfo;
    if (!info || h.status === 'done') return null;
    const d = info.detail || {};
    return (
      <details data-testid="image-error-detail" className="rounded-md border border-canvas-deep px-2 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
        <summary className="text-ink-soft cursor-pointer select-none">诊断详情（{ERROR_KIND_LABEL[info.kind] || info.kind}）</summary>
        <div className="pt-1 space-y-0.5">
          {d.url ? <div><span className="text-ink-faint">请求地址 </span><span className="font-mono break-all text-ink-soft">{d.url}</span></div> : null}
          <div>
            <span className="text-ink-faint">HTTP 状态 </span>
            <span className="font-mono text-ink-soft">{d.status == null ? '无（请求未到达上游）' : d.status}</span>
            {d.contentType ? <span className="text-ink-faint"> · {d.contentType}</span> : null}
          </div>
          {d.taskId ? (
            <div className="flex items-center gap-1">
              <span className="text-ink-faint">任务号 </span>
              <span className="font-mono break-all text-ink-soft">{d.taskId}</span>
              <button
                type="button"
                onClick={() => copyText(d.taskId)}
                title="复制任务号（到该服务的控制台按它查任务）"
                className="shrink-0 px-1.5 py-0.5 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60"
              >复制</button>
            </div>
          ) : null}
          {d.bodyHead ? (
            <div>
              <span className="text-ink-faint">上游正文（前 300 字）</span>
              <pre className="whitespace-pre-wrap break-all font-mono text-ink-soft max-h-32 overflow-auto">{d.bodyHead}</pre>
            </div>
          ) : null}
        </div>
      </details>
    );
  };

  const taskActions = (h) => (
    <>
      {h.status === 'running' && (
        <button
          type="button"
          onClick={() => cancelJob(h.id)}
          title="取消：停止该生成任务"
          className="px-1.5 py-1 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 flex items-center"
        ><X size={14} /></button>
      )}
      {/* r123 R5:任务列表里点缩略图改为「选中」(被清空收起的预览由此恢复,见 pickShot);放大层从这里进。
          放大同时选中这张 —— 与放大层里方向键切图(goShot → pickShot)同口径。 */}
      {h.status === 'done' && shotUrl(h) && (
        <button
          type="button"
          onClick={() => { pickShot(h, shotIdx(h)); setZoom({ id: h.id, index: shotIdx(h) }); }}
          title="放大：在放大层查看这张图（← → 可切换到其它任务的图）"
          className="px-1.5 py-1 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 flex items-center"
        ><Maximize2 size={14} /></button>
      )}
      {h.status === 'done' && shotFile(h) && (
        <button
          type="button"
          onClick={() => addHistoryRef(h)}
          title="以此图修改：把这张图作为参考图，在它的基础上继续修改"
          className="px-1.5 py-1 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 flex items-center"
        ><Image size={14} /></button>
      )}
      {h.status === 'done' && shotFile(h) && (
        <button
          type="button"
          onClick={() => reveal(shotFile(h))}
          title="在文件夹中显示"
          className="px-1.5 py-1 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 flex items-center"
        ><ExternalLink size={14} /></button>
      )}
      <button
        type="button"
        onClick={() => { restorePrompt(h.prompt || ''); setTab('gen'); }}
        title="恢复：把该条提示词填回输入框并切到生图页"
        className="px-1.5 py-1 rounded border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 flex items-center"
      ><RotateCcw size={14} /></button>
      <button
        type="button"
        onClick={() => deleteEntries([h.id])}
        title="删除：删除这条记录"
        className="px-1.5 py-1 rounded border border-canvas-deep text-error hover:bg-canvas-deep/60 flex items-center"
      ><Trash2 size={14} /></button>
    </>
  );

  // r349 M8: 宽态右侧快捷历史侧栏可拖拽调宽（subImgHistW，120–360px，双击复位 176px）
  const imgRootRef = useRef(null);
  const [imgPanelW, setImgPanelW] = useState(0);
  const [imgHistW, setImgHistW] = useState(() => getLayoutDim('subImgHistW', 176));
  useEffect(() => {
    const el = imgRootRef.current;
    if (!el) return undefined;
    const measure = () => {
      if (document.documentElement?.hasAttribute('data-cgui-resizing')) return;
      const w = Math.round(el.clientWidth || 0);
      if (w > 0) setImgPanelW((prev) => (prev === w ? prev : w));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('cgui:resize-end', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('cgui:resize-end', measure);
    };
  }, []);
  useEffect(() => {
    const onReset = () => {
      setImgHistW(176);
      imgRootRef.current?.style?.setProperty('--cgui-dim-sub-img-hist-w', '176px');
    };
    window.addEventListener('cgui:layout-dims-reset', onReset);
    return () => window.removeEventListener('cgui:layout-dims-reset', onReset);
  }, []);
  const imgHistDrag = useBoundaryDrag({
    axis: 'x',
    dimKey: 'subImgHistW',
    cssVar: '--cgui-dim-sub-img-hist-w',
    targetRef: imgRootRef,
    min: 120,
    max: 360,
    defaultValue: 176,
    scaleX: -1,
    getStartValue: () => imgHistW,
    onCommit: (nextW) => setImgHistW(nextW),
    onReset: (defW) => setImgHistW(defW),
  });
  const showSideHistory = imgPanelW >= 540 && tab === 'gen' && history.length > 0;

  return (
    <div
      ref={imgRootRef}
      style={{ '--cgui-dim-sub-img-hist-w': `${imgHistW}px` }}
      className={showSideHistory ? 'h-full flex min-w-0 overflow-hidden' : 'h-full overflow-y-auto px-4 py-4 space-y-4'}
    >
      <div className={showSideHistory ? 'flex-1 min-w-0 h-full overflow-y-auto px-4 py-4 space-y-4' : 'space-y-4'}>
      {/* 选项卡:生图 / 任务列表(切换只是前端局部态,轮询与后台任务都不受影响) */}
      <div className="flex items-center gap-1 p-0.5 rounded-panel bg-canvas-warm text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body">
        {[['gen', '生图'], ['jobs', `任务列表${hasRunning ? ` ·${running.length}` : ''}`]].map(([id, label]) => (
          <button
            type="button"
            key={id}
            onClick={() => setTab(id)}
            className={`flex-1 py-1.5 rounded-md transition-colors ${tab === id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}
          >{label}</button>
        ))}
      </div>

      {/* 出图区 */}
      <div className={`space-y-2 ${tab === 'gen' ? '' : 'hidden'}`}>
        <div className="flex items-center gap-2">
          <UiSelect
            data-testid="image-provider-select"
            aria-label="生图 Provider"
            className="flex-1"
            value={selId}
            onChange={(nextId) => {
              userPickedProviderRef.current = true;
              providerPickVersionRef.current += 1;
              writeLastProviderId(nextId);
              setSelId(nextId);
            }}
            disabled={!providers.length}
            placeholder="还没有生图 provider"
            options={providers.length
              ? providers.map((p) => ({ value: p.id, label: p.name }))
              : [{ value: '', label: '还没有生图 provider' }]}
          />
          {/* r125:编辑【当前选中】的 provider。此前只能去下方配置列表逐行找铅笔 —— 条目一多,
              "选中的是哪一条 / 编辑的是哪一条"两处对不上(列表按存储序,与下拉选中无关)。 */}
          <button
            type="button"
            onClick={() => { const p = providers.find((x) => x.id === selId); if (p) setForm(editFormOf(p)); }}
            disabled={!selId || !providers.some((x) => x.id === selId)}
            title="编辑"
            className="shrink-0 p-1.5 rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60 disabled:opacity-40"
          ><Pencil size={14} /></button>
          <button
            type="button"
            onClick={() => setForm({ ...EMPTY_FORM })}
            title="新增生图 provider"
            className="shrink-0 p-1.5 rounded-md border border-canvas-deep text-ink-soft hover:bg-canvas-deep/60"
          ><Plus size={14} /></button>
        </div>
        {/* r54 参考图条:有参考图时按图生图形态发请求,提示词描述的是「要改成什么样」。 */}
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className={labelCls}>参考图（可选，最多 {MAX_REFS} 张，单张 {MAX_REF_BYTES / 1048576}MB 以内）</span>
            <button
              type="button"
              onClick={() => refFileRef.current?.click()}
              disabled={refs.length >= MAX_REFS}
              className="px-1.5 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50 flex items-center gap-1"
            ><Plus size={14} />添加参考图</button>
            <input
              ref={refFileRef}
              type="file"
              accept={REF_ACCEPT}
              multiple
              className="hidden"
              onChange={(e) => { addRefFiles(e.target.files); e.target.value = ''; }}
            />
          </div>
          {/* r94:参考图的第二种来源 —— 公网图片链接。角色 / 风格参考(--cref / --oref /
              --sref)的值只能是链接,垫图在 url 传法下也只收链接,所以这个入口一直可用。 */}
          <div className="flex items-center gap-1">
            <input
              className={`${inputCls} flex-1 min-w-0 py-0.5`}
              value={refUrlDraft}
              onChange={(e) => setRefUrlDraft(e.target.value)}
              placeholder="https://…/ref.png（公网图片链接）"
            />
            <button
              type="button"
              onClick={addRefUrl}
              disabled={!refUrlDraft.trim() || refs.length >= MAX_REFS || (!!selected && !mjSelected)}
              title={selected && !mjSelected ? '该协议不接受图片链接形式的参考图，请用「添加参考图」选择本地文件' : '把公网图片链接加为参考图'}
              className="shrink-0 px-1.5 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50"
            >添加图片链接</button>
          </div>
          {refs.length > 0 && (
            <div className={mjSelected ? 'space-y-1' : 'flex flex-wrap items-center gap-1.5'}>
              {refs.map((r, i) => (
                <span
                  key={`${r.kind}-${r.file || r.url || r.name}-${i}`}
                  className={`flex items-center gap-1 pl-1 pr-1.5 py-0.5 rounded-md border border-canvas-deep bg-canvas-warm/60 ${mjSelected ? '' : ''}`}
                >
                  {/* URL 型参考图不画缩略图:渲染 <img> 等于替用户向那个第三方地址发一次请求。 */}
                  {r.kind === 'url'
                    ? <ExternalLink size={14} className="shrink-0 text-ink-faint" />
                    : <img src={r.preview} alt={r.name} className="w-6 h-6 rounded object-cover" />}
                  <span className={`text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body truncate ${mjSelected ? 'flex-1 min-w-0' : 'max-w-[110px]'}`} title={r.url || r.name}>{r.url || r.name}</span>
                  {/* r94 参考图三类:垫图 / 角色参考 / 风格参考,类型与权重都是【这一单】的,
                      不写回 provider —— 换张参考图不该去改配置。类型按当前版本的能力显隐。 */}
                  {mjSelected && (
                    <>
                      <UiSelect
                        size="sm"
                        aria-label="参考图用途"
                        className="w-[104px] shrink-0"
                        value={refRole(r)}
                        onChange={(val) => setRefField(i, { role: val })}
                        options={mjRefRoles.map(([id, label]) => ({ value: id, label }))}
                        title="这张图的用途：垫图随请求发送，角色 / 风格参考编译成 --cref / --oref / --sref"
                      />
                      <input
                        className={`${inputCls} w-16 shrink-0 py-0.5 text-center`}
                        inputMode="numeric"
                        value={r.weight ?? ''}
                        onChange={(e) => setRefField(i, { weight: e.target.value })}
                        placeholder="权重"
                        title={`权重（--${MJ_REF_WEIGHT_FIELD[refRole(r)]}），留空不发送；当前版本允许 ${(mjCapsSel.ranges[MJ_REF_WEIGHT_FIELD[refRole(r)]] || []).join('–')}`}
                      />
                      {r.kind !== 'url' && (
                        <button
                          type="button"
                          onClick={() => uploadRef(i)}
                          disabled={uploadingRef >= 0 || selected?.protocol !== 'mj'}
                          title={selected?.protocol === 'mj'
                            ? '上传换链接：把这张图上传到上游换一个公网链接（每张约 $0.05，链接 72 小时有效）'
                            : '该协议没有上传端点：请用下方「添加图片链接」直接填一个公网图片链接'}
                          className="shrink-0 px-1.5 py-0.5 rounded border border-canvas-deep text-[length:var(--fs-meta)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50 flex items-center gap-1"
                        >
                          {uploadingRef === i ? <Loader2 size={14} className="animate-spin" /> : null}上传换链接
                        </button>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => { revokeRefPreview(r); setRefs((cur) => cur.filter((_, j) => j !== i)); }}
                    title="移除该参考图"
                    className="p-0.5 rounded hover:bg-canvas-deep/60 text-ink-faint"
                  ><X size={14} /></button>
                </span>
              ))}
            </div>
          )}
          {/* r94:上传换来的链接是【有期限】的,过期后上游取不到图,任务会失败在一个看不懂的地方。 */}
          {refs.some((r) => r.expiresAt) && (
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              {refs.some((r) => r.expiresAt && r.expiresAt <= Date.now())
                ? '有参考图链接已过期，请对该图重新「上传换链接」。'
                : `${REF_URL_TTL_NOTE}最早一条到期时间：${shortTime(Math.min(...refs.filter((r) => r.expiresAt).map((r) => r.expiresAt)))}`}
            </div>
          )}
          {/* r94 E14:参考图按该 provider 的「垫图传法」提交 —— upload 档下本地图片必须先显式
              换成链接,generate 绝不隐式上传(那是背着用户花钱)。 */}
          {mjRefModeFor(selected) === 'upload' && refs.some((r) => refRole(r) === 'image' && isLocalRef(r)) && (
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              当前 provider 的垫图传法是「先上传换链接」：请先对每张垫图点「上传换链接」（每张约 $0.05，链接 72 小时有效），或在 provider 里把垫图传法改成 inline（base64 直传）。
            </div>
          )}
          {refModeUrlOnly && (
            <div className="text-[length:var(--fs-ui)] text-error font-body leading-snug">
              当前 provider 的垫图传法只接受公网图片链接：本地图片会被拒绝。请把垫图传法改成 upload 或 inline，或先自行把图片传到图床后用「添加图片链接」填进来。
            </div>
          )}
          {localNonImageRef && (
            <div className="text-[length:var(--fs-ui)] text-error font-body leading-snug">
              角色 / 风格参考（--cref / --oref / --sref）的值只能是公网图片链接：请对该图先「上传换链接」（仅 apimart 形态的 mj 协议提供上传端点），或直接用「添加图片链接」填链接。
            </div>
          )}
          {urlRefOnNonMj && (
            <div className="text-[length:var(--fs-ui)] text-error font-body leading-snug">
              该 provider 的协议（{selected.protocol}）发送的是图片内容本身，不接受图片链接：请移除链接型参考图，改用「添加参考图」选择本地文件。
            </div>
          )}
          {selected?.protocol === 'mj-proxy' && refs.length > 0 && (
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              该协议的垫图固定以 base64 随请求提交，本地图片可直接使用；角色 / 风格参考仍只能填公网图片链接。
            </div>
          )}
        </div>
        <textarea
          ref={promptRef}
          className={`${inputCls} resize-none overflow-y-auto`}
          style={{ height: 64 }}
          value={prompt}
          onChange={(e) => setPromptDraft(e.target.value)}
          placeholder="描述你想要的画面…"
        />
        {/* r94:本次参数 +「将要发送」。比例 / 版本 / 速度是 provider 级的,这里只读展示;
            标量参数可对这一单覆盖。预览与真正发上游的提示词是同一个函数编出来的。 */}
        {mjSelected && (
          <div className="space-y-1">
            <details className="rounded-md border border-canvas-deep px-2 py-1.5">
              <summary className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body cursor-pointer select-none">
                本次参数（默认值来自 provider，改动只作用于这一次生成{Object.keys(mjOverrides).length ? ` · 已覆盖 ${Object.keys(mjOverrides).length} 项` : ''}）
              </summary>
              <div className="pt-2 space-y-2">
                <MjParamFields
                  caps={mjCapsSel}
                  values={{ ...(selected?.mjParams || {}), ...mjOverrides }}
                  onChange={setMjOverride}
                  speed={mjSpeedEff.speed}
                />
                <button
                  type="button"
                  onClick={() => setMjOverrides({})}
                  disabled={!Object.keys(mjOverrides).length}
                  className="px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50"
                >还原为 provider 默认值</button>
              </div>
            </details>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug break-all">
              将要发送：<span className="font-mono text-ink-soft">{mjPromptSent || '（先填提示词）'}</span>
            </div>
            <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
              比例 {selected.size || '未指定'} · 版本 {selected.mjVersion || '未指定'} · 速度 {mjSpeedEff.speed || '默认（relax）'}
              {mjViaBody.length > 0 && `（${mjViaBody.map((v) => MJ_VIA_BODY_LABEL[v.field] || v.field).join(' / ')} 由${selected.protocol === 'mj' ? '结构化字段' : '账号筛选（accountFilter）'}发送，不进提示词）`}
              ，三项在 provider 里改。
            </div>
            {mjProxyRelax && selected.mjSpeed && (
              <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
                该协议只在 fast / turbo 时按账号筛选（accountFilter）挑账号，relax 不随请求发送：实际档位由上游账号决定。
              </div>
            )}
            {mjSpeedEff.note && (
              <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{mjSpeedEff.note}</div>
            )}
            {mjCompiled.dropped.length > 0 && (
              <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">
                未发送：{mjCompiled.dropped.map((d) => `${mjFieldLabel(d.field)}（${MJ_DROP_REASONS[d.reason] || d.reason}）`).join('；')}
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!canGenerate}
            onClick={generate}
            className="px-3 py-1.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-ui)] leading-[1.2] font-body disabled:opacity-50 flex items-center gap-1"
          >
            {submitting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
            生成
          </button>
          <button
            type="button"
            onClick={clearInputs}
            disabled={!prompt && !refs.length && !(current && current.status === 'done' && !previewHidden)}
            title="清空提示词、参考图与预览图；提示词可用撤销（⌘Z / Ctrl+Z）恢复"
            className="px-3 py-1.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body hover:bg-canvas-deep/60 disabled:opacity-50"
          >清空</button>
          {refs.length > 0 && (
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">图生图（{refs.length} 张参考）</span>
          )}
          {/* r87:仅 apimart 方言、且报价接口给得出这一档的价格时才显示。展示价按平台的
              default 分组算，实际扣费可能低于它，故只说"约"；出图后以任务列表里的实付为准。 */}
          {estCredits !== null && (
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">预估约 {fmtAmount(estCredits)} credits（按 {estN} 张、平台展示价估算，以出图后的实付为准）</span>
          )}
          {hasRunning && (
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
              {running.length} 个任务在后台运行，可继续发起新任务（同时最多 3 个）；关闭面板不影响，进度在「任务列表」页。
            </span>
          )}
          {selected && !selected.savePath && (
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">该 provider 未设置保存路径，请先编辑并选择保存目录。</span>
          )}
          {!providers.length && (
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">先用右上角 + 添加一个生图 provider（地址 / 密钥 / 模型 / 尺寸 / 保存路径均由你填写）。</span>
          )}
        </div>
        {err && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">{err}</div>}
      </div>

      {/* 预览区(当前已完成的那张)。不显示提示词全文:长提示词会把面板顶爆,
          识别靠任务列表里的截断显示,全文在 Lightbox 标题或「恢复」回输入框看。 */}
      {current && current.status === 'done' && !previewHidden && (
        <div className={`space-y-1.5 ${tab === 'gen' ? '' : 'hidden'}`}>
          <img
            data-testid="image-preview-shot"
            src={shotUrl(current)}
            alt={current.prompt}
            onLoad={measureShot}
            onClick={() => setZoom({ id: current.id, index: shotIdx(current) })}
            className="w-full rounded-panel border border-canvas-deep cursor-zoom-in"
          />
          {imageStrip(current)}
          {mjSoloBar(current)}
          <div className="flex items-center gap-2">
            <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono break-all flex-1">{shotFile(current)}</span>
            {/* r94:实际像素。上游按比例出图,同一比例在不同版本/HD 档下像素不同,只有图片本身说了算。 */}
            {dimText(shotUrl(current)) && (
              <span className="shrink-0 text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono" title="图片实际像素">{dimText(shotUrl(current))}</span>
            )}
            <button
              type="button"
              onClick={() => reveal(shotFile(current))}
              className="shrink-0 px-2 py-1 rounded border border-canvas-deep text-[length:var(--fs-ui)] leading-[1.2] text-ink-soft font-body hover:bg-canvas-deep/60 flex items-center gap-1"
            ><ExternalLink size={14} />在文件夹中显示</button>
          </div>
          {revealErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{revealErr}</div>}
          {actionErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">{actionErr}</div>}
        </div>
      )}

      {/* r95:受理新任务后 currentId 指向它,上面的 done 门控自然就不渲染上一轮的图了。
          这里补一行状态 —— 预览区凭空变空会被当成 bug。文案与任务列表逐字同源,
          秒数靠 1.5s 轮询重渲染自然跳动,不另起计时器。 */}
      {current && current.status !== 'done' && (
        <div className={`flex items-center gap-2 rounded-panel border border-canvas-deep px-3 py-4 ${tab === 'gen' ? '' : 'hidden'}`}>
          {current.status === 'running' ? (
            <>
              <Loader2 size={14} className="animate-spin text-ink-faint" />
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">生成中 · {elapsedSec(current)}s{current.progress == null ? '' : ` · ${current.progress}%`}</span>
            </>
          ) : (
            <div className="min-w-0 flex-1 space-y-1">
              <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">
                {STATUS_LABEL[current.status] || current.status}{current.error ? ` · ${current.error}` : ''}{cancelNote(current)}
              </span>
              {errorDetail(current)}
            </div>
          )}
        </div>
      )}

      {/* 任务列表页:持久化历史(≤100 条)。running 排最上,error/interrupted 的报错写在图块里。 */}
      <div className={`space-y-2 ${tab === 'jobs' ? '' : 'hidden'}`}>
        <div className="flex items-center gap-2 flex-wrap">
          <div className={`${labelCls} flex-1`}>共 {history.length} 条，最多保留 100 条</div>
          {/* r54 批量删除:「选择」开关 → 每条出现勾选框 + 全选 + 删除所选(选中 0 条时禁用)。 */}
          <button
            type="button"
            onClick={() => { setSelectMode((v) => !v); setSelectedIds(new Set()); }}
            disabled={!history.length}
            className={`px-2 py-0.5 rounded-md border text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body disabled:opacity-50 ${selectMode ? 'border-accent text-ink' : 'border-canvas-deep text-ink-soft hover:bg-canvas-deep/60'}`}
          >{selectMode ? '退出选择' : '选择'}</button>
          {selectMode && (
            <>
              <button
                type="button"
                onClick={() => setSelectedIds((cur) => (cur.size === history.length ? new Set() : new Set(history.map((h) => h.id))))}
                className="px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body hover:bg-canvas-deep/60"
              >{selectedIds.size === history.length && history.length ? '取消全选' : '全选'}</button>
              <button
                type="button"
                onClick={() => deleteEntries([...selectedIds])}
                disabled={!selectedIds.size}
                className="px-2 py-0.5 rounded-md border border-canvas-deep text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body hover:bg-canvas-deep/60 disabled:opacity-50 flex items-center gap-1"
              ><Trash2 size={14} />删除所选（{selectedIds.size}）</button>
            </>
          )}
          <div className="flex items-center gap-0.5 p-0.5 rounded-md bg-canvas-warm text-[length:var(--fs-ui)] leading-[1.2] font-body">
            {[['grid', '网格'], ['list', '列表']].map(([id, label]) => (
              <button
                type="button"
                key={id}
                onClick={() => setTaskViewPref(id)}
                className={`px-2 py-0.5 rounded transition-colors ${taskView === id ? 'bg-accent text-on-accent' : 'text-ink-muted hover:text-ink'}`}
              >{label}</button>
            ))}
          </div>
        </div>
        {!history.length && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">还没有生成记录。</div>}
        {revealErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body">{revealErr}</div>}
        {actionErr && <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all">{actionErr}</div>}
        <div className={taskView === 'grid' ? 'grid grid-cols-2 gap-2' : 'space-y-1.5'}>
          {ordered.map((h) => (taskView === 'grid' ? (
            <div key={h.id} className={`rounded-panel border overflow-hidden ${h.id === currentId ? 'border-accent' : 'border-canvas-deep'}`}>
              {h.status === 'done' && shotUrl(h) ? (
                <img
                  src={shotUrl(h)}
                  alt={h.prompt}
                  onClick={() => pickShot(h, shotIdx(h))}
                  title="点击选中：生图页的预览与单图操作作用于它（被「清空」收起的预览随之恢复）；放大看图用下方的「放大」按钮"
                  className="w-full aspect-square object-cover cursor-pointer"
                />
              ) : (
                <div className="w-full aspect-square bg-canvas-warm flex flex-col items-center justify-center gap-1 px-2 text-center">
                  {h.status === 'running' ? (
                    <>
                      <Loader2 size={16} className="animate-spin text-ink-faint" />
                      {/* r82:任务制上游会回报进度,有就显示(同步协议没有,保持原样只显示耗时)。 */}
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">生成中 · {elapsedSec(h)}s{h.progress == null ? '' : ` · ${h.progress}%`}</span>
                    </>
                  ) : (
                    <>
                      <span className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-error font-body break-all line-clamp-5">{h.error || STATUS_LABEL[h.status] || h.status}</span>
                      {h.status === 'cancelled' && <span className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug break-all">{CANCEL_NOTE}</span>}
                    </>
                  )}
                </div>
              )}
              <div className="px-1.5 py-1 space-y-1">
                {h.speedNote ? <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{h.speedNote}</div> : null}
                {imageStrip(h)}
                {mjSoloBar(h)}
                <div className="flex items-start gap-1">
                  {selectMode && (
                    <input
                      type="checkbox"
                      checked={selectedIds.has(h.id)}
                      onChange={() => toggleSelected(h.id)}
                      title="选中以批量删除"
                      className="mt-0.5 shrink-0 accent-red-600"
                    />
                  )}
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate flex-1" title={h.prompt}>{h.prompt}</div>
                </div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body truncate">
                  {h.refs?.length ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">图生图</span> : null}
                  {/* r82:一个任务可能出多张图,预览只显示第一张 —— 张数写出来,否则用户
                      不知道保存目录里还多了几个文件。 */}
                  {h.files?.length > 1 ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">第 {shotIdx(h) + 1}/{h.files.length} 张</span> : null}
                  {h.mjAction ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">{originNote(h)}</span> : null}
                  {STATUS_LABEL[h.status] || h.status} · {shortTime(h.startedAt)}
                  {paidNote(h) ? ` · ${paidNote(h)}` : ''}
                </div>
                <div className="flex items-center gap-1">{taskActions(h)}</div>
              </div>
              {h.status !== 'done' && h.errorInfo ? <div className="px-1.5 pb-1.5">{errorDetail(h)}</div> : null}
            </div>
          ) : (
            <div key={h.id} className={`flex items-center gap-2 rounded-md border px-2 py-1.5 ${h.id === currentId ? 'border-accent' : 'border-canvas-deep'}`}>
              {selectMode && (
                <input
                  type="checkbox"
                  checked={selectedIds.has(h.id)}
                  onChange={() => toggleSelected(h.id)}
                  title="选中以批量删除"
                  className="shrink-0 accent-red-600"
                />
              )}
              {h.status === 'done' && shotUrl(h) ? (
                <img
                  src={shotUrl(h)}
                  alt={h.prompt}
                  onClick={() => pickShot(h, shotIdx(h))}
                  title="点击选中：生图页的预览与单图操作作用于它（被「清空」收起的预览随之恢复）；放大看图用右侧的「放大」按钮"
                  className="shrink-0 w-9 h-9 rounded object-cover border border-canvas-deep cursor-pointer"
                />
              ) : (
                <div className="shrink-0 w-9 h-9 rounded border border-canvas-deep flex items-center justify-center">
                  {h.status === 'running'
                    ? <Loader2 size={14} className="animate-spin text-ink-faint" />
                    : <Image size={14} className="text-ink-faint" />}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate" title={h.prompt}>{h.prompt}</div>
                <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body truncate">
                  {h.refs?.length ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">图生图</span> : null}
                  {h.files?.length > 1 ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">第 {shotIdx(h) + 1}/{h.files.length} 张</span> : null}
                  {h.mjAction ? <span className="mr-1 px-1 rounded bg-canvas-deep/60 text-ink-soft">{originNote(h)}</span> : null}
                  {h.status === 'running' ? `生成中 · ${elapsedSec(h)}s${h.progress == null ? '' : ` · ${h.progress}%`}` : (STATUS_LABEL[h.status] || h.status)}
                  {cancelNote(h)}
                  {h.status !== 'done' && h.error ? ` · ${h.error}` : ''}
                  {paidNote(h) ? ` · ${paidNote(h)}` : ''}
                  {h.startedAt ? ` · ${shortTime(h.startedAt)}` : ''}
                </div>
                {errorDetail(h)}
                {h.speedNote ? <div className="text-[length:var(--fs-ui)] text-ink-faint font-body leading-snug">{h.speedNote}</div> : null}
                {imageStrip(h)}
                {mjSoloBar(h)}
              </div>
              <div className="shrink-0 flex items-center gap-1">{taskActions(h)}</div>
            </div>
          )))}
        </div>
      </div>

      {/* r95:src/name/path 现算(与 shotUrl / shotFile 同口径,只是下标取自 zoom);
          到头那侧传 null → 放大层不画那枚按钮。序列只剩 1 张时不显示计数。 */}
      <ImageLightbox
        src={zoomSrc}
        name={zoomEntry?.prompt || ''}
        path={zoomEntry ? pickedFile(zoomEntry, zoom.index) : ''}
        onReveal={revealInLightbox}
        onClose={() => { setZoom(null); setActualSize(false); }}
        onPrev={zoomPos > 0 ? () => goShot(-1) : null}
        onNext={zoomPos >= 0 && zoomPos < shots.length - 1 ? () => goShot(1) : null}
        counter={zoomPos >= 0 && shots.length > 1 ? `${zoomPos + 1} / ${shots.length}` : ''}
        meta={dimText(zoomSrc)}
        actualSize={actualSize}
        onToggleActualSize={() => setActualSize((v) => !v)}
      />

      {/* 管理态(属「生图」页)。r54:用 hidden 类切换而非条件渲染 —— 条件渲染会在切到
          任务列表时卸载表单,编辑到一半的未保存字段全丢(与上面双 tab 同法)。 */}
      <div className={tab === 'gen' ? '' : 'hidden'}>{(form
        ? <ProviderForm key={form.id || 'new'} initial={form} onCancel={() => setForm(null)} onDone={(id) => { setForm(null); load(id); }} />
        : providers.length > 0 && (
          <div className="space-y-1">
            <div className={labelCls}>生图 provider（配置独立存放，不写入 ~/.claude/settings.json）</div>
            {providers.map((p) => (
              <div key={p.id} className="flex items-center gap-2 rounded-md border border-canvas-deep px-2 py-1.5">
                <Image size={14} className="text-ink-faint shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink font-body truncate">{p.name}</div>
                  <div className="text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-mono truncate">
                    {p.protocol} · {p.model}{p.size ? ` · ${p.size}` : ''}{p.hasKey ? ' · 已存密钥' : ' · 无密钥'}
                  </div>
                  <div className="text-[length:var(--fs-ui)] leading-[1.2] text-ink-faint font-mono truncate" title={p.savePath}>{p.savePath || '未设置保存路径'}</div>
                </div>
                <button
                  type="button"
                  title="编辑"
                  onClick={() => setForm(editFormOf(p))}
                  className="shrink-0 p-1 rounded hover:bg-canvas-deep/60 text-ink-soft"
                ><Pencil size={14} /></button>
                <button
                  type="button"
                  title="删除"
                  onClick={() => remove(p)}
                  className="shrink-0 p-1 rounded hover:bg-canvas-deep/60 text-error"
                ><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
        ))}
      </div>
      </div>
      {showSideHistory && (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            data-testid="sub-panel-resizer"
            title="拖动调整生图历史栏宽度（双击复位）"
            className="cgui-sub-resizer-v"
            {...imgHistDrag.handleProps}
          />
          <div
            style={{ width: 'var(--cgui-dim-sub-img-hist-w, 176px)' }}
            className="shrink-0 min-w-0 h-full overflow-y-auto border-l border-canvas-deep/60 bg-canvas-warm/25 p-2 space-y-2"
          >
            <div className="text-[length:var(--fs-ui)] leading-[1.2] font-body text-ink-faint px-1">历史画廊（{history.length}）</div>
            {ordered.slice(0, 24).map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => { setCurrentId(h.id); dismissPreview(''); }}
                className={`w-full text-left rounded-lg border overflow-hidden transition-colors ${
                  h.id === currentId ? 'border-accent bg-accent/8' : 'border-canvas-deep/70 hover:bg-canvas-warm'
                }`}
              >
                {h.status === 'done' && shotUrl(h) ? (
                  <img src={shotUrl(h)} alt={h.prompt} className="w-full aspect-square object-cover" />
                ) : (
                  <div className="w-full py-4 text-center text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-faint font-body">
                    {STATUS_LABEL[h.status] || h.status}
                  </div>
                )}
                <div className="px-1.5 py-1 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] text-ink-soft font-body truncate" title={h.prompt}>
                  {h.prompt || '（无提示词）'}
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
