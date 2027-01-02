// #2 思考折叠摘要 + 流式动态状态 的纯逻辑(无 JSX/React,便于单测)。
// TurnBubble/MessageBubble 共用。
import { TASK_TOOL_NAMES } from './todos.js';

// 工具入参预览:取最有辨识度的一个字段(命令/文件名/pattern/query)。
export function formatInputPreview(input) {
  if (!input) return '';
  if (typeof input === 'string') return input;
  if (input.command) return input.command;
  if (input.file_path) return input.file_path.split(/[/\\]+/).pop();
  if (input.pattern) return input.pattern;
  if (input.query) return input.query;
  return '';
}

// 折叠态思考块摘要:取首个非空行、去 markdown 标记、截断到 ~60 字。
// 空/极短/纯符号 → 返回 null,调用处回退"思考过程"。只扫前 400 字,不全文 scan。
export function thinkingSummary(text) {
  if (!text) return null;
  const firstLine = text.slice(0, 400).split('\n').map((l) => l.trim()).find(Boolean);
  if (!firstLine) return null;
  const clean = firstLine
    .replace(/^#{1,6}\s+/, '')   // 标题符
    .replace(/^>\s*/, '')         // 引用
    .replace(/^[-*+]\s+/, '')     // 列表符
    .replace(/[*_`~]/g, '')       // 强调/代码标记
    .trim();
  if (clean.length < 2) return null;
  return clean.length > 60 ? clean.slice(0, 60) + '…' : clean;
}

export function thinkingLabel(text) {
  const s = thinkingSummary(text);
  return s ? `已思考 · ${s}` : '思考过程';
}

// AI 有时不走 Skill 工具，而是直接用读取类工具读 <skill>/SKILL.md 加载技能 —
// 这种调用也按 skill 横幅渲染(否则用户只看到一行普通 Read,不知道技能被加载)。
// 只认读取类工具(Read / mcp 各家 read_file);Edit/Write 碰 SKILL.md 是在开发
// 技能,不算加载。路径须含 skills/<name>/SKILL.md(兼容 Windows 反斜杠),
// skill 名取 SKILL.md 的上一级目录名;命中返回名字,否则 null。
// **本函数是唯一实现**:TurnBubble 渲染与 stripSummary 都从这里取(不许各留一份)。
const SKILL_DOC_PATH_RE = /[/\\]skills[/\\]([^/\\]+)[/\\]SKILL\.md$/i;
export function getSkillDocReadName(toolCall) {
  const name = toolCall?.name || '';
  // Read 原生工具,或 mcp 工具名末段形如 read_file / readfile(desktop-commander 等)
  const tail = name.split('__').pop() || '';
  const isReader = name === 'Read' || /^read_?file$/i.test(tail);
  if (!isReader) return null;
  const p = toolCall.input?.file_path || toolCall.input?.path;
  if (typeof p !== 'string') return null;
  const m = SKILL_DOC_PATH_RE.exec(p);
  return m ? m[1] : null;
}

// ── #1 cowork 分组(纯逻辑,母会话与子代理共用)────────────────────
// 把一轮有序 blocks 切成"段":每段正文之前连续的 [思考 + 通用工具] 打包成一个
// group(渲染为折叠),正文/子代理派发/Skill 横幅各自成段(折叠外醒目渲染)。
// 返回段数组,渲染逻辑(WorkGroup 折叠、TaskCard、SkillCard)由组件消费。
// skilldoc 识别(**恒开**,见 getSkillDocReadName)是分组口径的一部分 —— 摘要(stripSummary)
// 与渲染(TurnBubble)必须走同一个函数,否则"可折段集合"两边不一致:读了一次 SKILL.md 的轮
// 会在摘要侧被算成可折块(多一步、hasFold=true),屏幕上却没有任何段可折(2026-09-13 修)。
// 组的 key = 首个 block 的下标(稳定,供折叠态)。
export function groupCoworkBlocks(blocks) {
  const segs = [];
  let group = null; // { kind:'group', key, items:[] }
  const flush = () => { if (group && group.items.length) segs.push(group); group = null; };
  const pushGroup = (block, key) => {
    if (!group) group = { kind: 'group', key, items: [] };
    group.items.push(block);
  };
  const list = Array.isArray(blocks) ? blocks : [];
  const skillOf = (t) => t?.input?.skill || t?.input?.name || t?.name;
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (b.type === 'text') {
      if (!b.content || (!b.errorText && !String(b.content).trim())) continue;
      flush();
      segs.push({ kind: 'text', key: i, index: i, content: b.content });
      continue;
    }
    if (b.type === 'thinking') {
      if (!b.content) continue;
      pushGroup(b, i);
      continue;
    }
    if (b.type === 'tool_use' && b.toolCall) {
      const tc = b.toolCall;
      // 任务清单工具:只作 group 边界,不成段(清单走输入框上方常驻面板)。
      if (TASK_TOOL_NAMES.has(tc.name)) { flush(); continue; }
      // r157:子代理调用(Task / Agent)不再独立成段,与普通工具一样进工作组(组内展开时仍渲染
      // 子代理卡,见 renderRichToolCard);计入 stripSummary 的 steps 与组头行「N 次工具调用」。
      // 渲染侧的 kind:'task' 分支保留(无害),本函数不再产出它。
      // 工作流独立成段:它在聊天里要展开成阶段/助手视图。折进 group 折叠区 = 用户
      // 看不到这次跑到哪个阶段、哪些助手还在跑(一次工作流能派几十个)。
      if (tc.name === 'Workflow') {
        flush();
        segs.push({ kind: 'workflow', key: i, index: i, toolCall: tc });
        continue;
      }
      if (tc.name === 'Skill') {
        // 连续同一 skill 合并成一张横幅(带次数),中间隔了别的块则另起。
        const prev = list[i - 1];
        if (prev?.type === 'tool_use' && prev.toolCall?.name === 'Skill' && skillOf(prev.toolCall) === skillOf(tc)) continue;
        flush();
        const calls = [tc];
        for (let j = i + 1; j < list.length; j++) {
          const nb = list[j];
          if (nb?.type === 'tool_use' && nb.toolCall?.name === 'Skill' && skillOf(nb.toolCall) === skillOf(tc)) calls.push(nb.toolCall);
          else break;
        }
        segs.push({ kind: 'skill', key: i, index: i, calls });
        continue;
      }
      const docName = getSkillDocReadName(tc);
      if (docName) {
        flush();
        segs.push({ kind: 'skilldoc', key: i, index: i, toolCall: tc, name: docName });
        continue;
      }
      pushGroup(b, i);
      continue;
    }
  }
  flush();
  return segs;
}

// 活跃 group 的 key:仅流式中、且最后一段是 group(其后还没出现正文/其它边界)时,
// 该 group 默认展开(随流实时刷新);其余段默认折叠。历史轮(isLive=false)全折叠。
export function activeGroupKey(segments, isLive) {
  if (!isLive || !segments || !segments.length) return null;
  const last = segments[segments.length - 1];
  return last.kind === 'group' ? last.key : null;
}

// ── 条带折叠(2026-09-13):可折段判据 + 摘要行取值(纯函数,零 DOM)──────────
// 写死为 kind === 'group'(思考 + 通用工具;r157 起子代理调用也在 group 里)。**不是** kind !== 'text' ——
// workflow/skill/skilldoc 段恒显不折(R114 的既有决策:工作流跑到哪一步必须看得见)。
// 单独导出是为了语义显式 + 测试 + 将来放宽折叠范围只有一个改动点。
export function isFoldableSegment(seg) {
  return seg?.kind === 'group';
}

// 摘要行的三个值。blocks 形状照 turn.blocks 原样读(不造字段、不改入参)。
//   rounds: usageCalls 是数组 → 条数;否则 null(直播期恒无此字段 → 不显示「N 轮」)
//   steps : **可折段内**会渲染的过程块数(thinking 要有非空 content、tool_use 要有 toolCall)。
//           task/workflow/skill/skilldoc 段里的块不计入 —— 它们不参与折叠,计进去会让
//           "展开后能看到的东西"与这个数字对不上账。
//   tail  : 位置判据取的末句(见下),取不到 → null
//   doneTitle / liveTitle(r152a):可折段里「最新工具调用」的标题,回合已结束 / 回合在生成两种
//           口径(见 latestToolTitles);可折段里一个工具都没有 → 都是 null(调用方回落 tail)。
export function stripSummary(blocks, usageCalls) {
  const list = Array.isArray(blocks) ? blocks : [];
  let steps = 0;
  const foldedCalls = []; // 可折段里的工具调用,按出现顺序(只用来选「最新工具标题」,不影响 steps)
  for (const seg of groupCoworkBlocks(list)) {
    if (!isFoldableSegment(seg)) continue;
    for (const b of seg.items) {
      if (b?.type === 'thinking' && b.content) steps += 1;
      else if (b?.type === 'tool_use' && b.toolCall) {
        steps += 1;
        foldedCalls.push(b.toolCall);
      }
    }
  }
  const { doneTitle, liveTitle } = latestToolTitles(foldedCalls);
  return {
    rounds: Array.isArray(usageCalls) ? usageCalls.length : null,
    steps,
    tail: stripSummaryTail(list),
    doneTitle,
    liveTitle,
  };
}

// ── r152a 折叠条末尾的「最新工具调用标题」(纯函数,零 DOM)──────────────
// 标题规则(按序取第一个非空):
//   ① 入参 description(字符串、去空白后非空;任何工具有就用它)
//   ② 按工具名的"动词 + 对象"模板,用词与展开卡片一致:Bash 取 command 第一个非空行;
//      Read 读取 / Edit、MultiEdit 编辑 / Write 新建 <文件名>;Grep 搜索、Glob 查找文件 <pattern>;
//      WebFetch 抓取 <url>;WebSearch 搜索网页 <query>
//   ③ 其它工具:入参 summary,再 title
// 清洗按来源分两类(两类都按码点截到 60 + …):
//   说明性文字(① description、③ summary / title)是模型写的句子,走思考尾句那套 cleanTailText
//   (剥成对记号 → 空白折叠);其余(命令首行、文件名、pattern、url、query 与拼好的"动词 + 对象")
//   是内容本身,星号 / 反引号 / 下划线都有含义(`src/**/*.test.*`、echo `date`),只折叠空白、不去记号。
// 取不到真标题 → null,由调用方决定沿用上一个工具的标题还是退回工具名(toolDisplayName)。
// 标题在渲染路径上,不许抛:入参不是对象 / 字段不是字符串 / 无原型对象一律当"取不到"。
const TOOL_TITLE_MAX = 60;

function nonBlankString(v) {
  return typeof v === 'string' && v.trim() ? v : null;
}

// 路径最后一段:按 / 与 \ 两种分隔符切(Windows 路径);末尾带分隔符时取上一段。
function pathBaseName(p) {
  const s = nonBlankString(p);
  if (!s) return null;
  const parts = s.split(/[/\\]+/).filter((x) => x.trim());
  return parts.length ? parts[parts.length - 1] : null;
}

// 返回 { text, prose } 或 null:prose = 说明性文字(决定清洗时去不去成对记号,见上)。
function rawToolTitle(name, input) {
  const description = nonBlankString(input.description);
  if (description) return { text: description, prose: true };
  const literal = (text) => (text ? { text, prose: false } : null);
  const verbObject = (verb, object) => literal(object ? `${verb} ${object}` : null);
  switch (name) {
    case 'Bash': {
      const command = nonBlankString(input.command);
      return literal(command ? command.split(/[\r\n]+/).map((l) => l.trim()).find(Boolean) || null : null);
    }
    case 'Read': return verbObject('读取', pathBaseName(input.file_path));
    case 'Edit':
    case 'MultiEdit': return verbObject('编辑', pathBaseName(input.file_path));
    case 'Write': return verbObject('新建', pathBaseName(input.file_path));
    case 'Grep': return verbObject('搜索', nonBlankString(input.pattern));
    case 'Glob': return verbObject('查找文件', nonBlankString(input.pattern));
    case 'WebFetch': return verbObject('抓取', nonBlankString(input.url));
    case 'WebSearch': return verbObject('搜索网页', nonBlankString(input.query));
    default: {
      const text = nonBlankString(input.summary) || nonBlankString(input.title);
      return text ? { text, prose: true } : null;
    }
  }
}

// 非说明性文字的清洗:String 转换不抛 → 连续空白折叠成一个空格 → trim → 按码点截到 max + …;
// 不去任何记号(与 cleanTailText 的区别只在这一点)。清洗后为空 → null。
function cleanLiteralText(src, max) {
  if (src == null) return null;
  let raw;
  try { raw = String(src); } catch { return null; }
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const cps = Array.from(flat);
  return cps.length > max ? cps.slice(0, max).join('') + '…' : flat;
}

export function toolTitle(toolCall) {
  try {
    if (!toolCall || typeof toolCall !== 'object') return null;
    const input = toolCall.input;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const raw = rawToolTitle(typeof toolCall.name === 'string' ? toolCall.name : '', input);
    if (!raw) return null;
    return raw.prose ? cleanTailText(raw.text, TOOL_TITLE_MAX) : cleanLiteralText(raw.text, TOOL_TITLE_MAX);
  } catch {
    return null;
  }
}

// 工具原名;MCP 工具(mcp__服务名__工具名)取最后一段。没有名字 → null。
function toolDisplayName(toolCall) {
  const name = typeof toolCall?.name === 'string' ? toolCall.name.trim() : '';
  if (!name) return null;
  return name.startsWith('mcp__') ? (name.split('__').pop() || name) : name;
}

const titleOrName = (toolCall) => toolTitle(toolCall) ?? toolDisplayName(toolCall);

// 入参还没到:直播时 content_block_start 先放 input:{},入参 JSON 流完整才换成真对象。
// 「还是空的、也还没有结果」= 这个工具刚开始,标题还定不下来。
// 导出供底部状态行复用(ui-live-line-v2 修正轮:入参未到时不回落动词短语)。
export function isInputPending(toolCall) {
  if (toolCall?.result != null) return false;
  const input = toolCall?.input;
  if (input == null || input === '') return true;
  if (typeof input !== 'object') return false;
  try { return Object.keys(input).length === 0; } catch { return false; }
}

// 「最新」怎么选(calls = 可折段里的工具调用,按出现顺序):
//   doneTitle(回合已结束):最后一个工具;最后一块是思考也一样,不切回思考预览。
//   liveTitle(回合在生成):最后一个还没结果的工具(并行时 = 还在跑的最后一个);都有结果时同 doneTitle。
//     它的入参还没到 → 不拿它,沿用它之前最近一个入参已到的工具;之前一个都没有就用它的工具名。
//     入参传完后它自己的标题立刻顶上(避免"上一个标题 → 工具名 → 新标题"闪一下)。
export function latestToolTitles(calls) {
  if (!calls.length) return { doneTitle: null, liveTitle: null };
  const doneTitle = titleOrName(calls[calls.length - 1]);
  let running = -1;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i]?.result == null) { running = i; break; }
  }
  if (running < 0) return { doneTitle, liveTitle: doneTitle };
  if (!isInputPending(calls[running])) return { doneTitle, liveTitle: titleOrName(calls[running]) };
  for (let i = running - 1; i >= 0; i -= 1) {
    if (isInputPending(calls[i])) continue;
    const title = titleOrName(calls[i]);
    if (title) return { doneTitle, liveTitle: title };
  }
  return { doneTitle, liveTitle: toolDisplayName(calls[running]) };
}

// 尾段取值:**恒取最后一条思考**(不看最后一块是什么)。
// 为什么恒定取思考(2026-09-13 改口径):正文段在任何折叠态都**不隐藏**(只折 group 段),
// 拿正文当摘要尾句 → 摘要行与它下面那行正文必然逐字重复(用户实报);思考在收起态是藏着的,
// 拿它当尾句才补充信息。取不到思考(或清洗后为空)→ null → 省略尾段(F2/F4),不回落取正文。
function stripSummaryTail(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const b = list[i];
    if (b?.type !== 'thinking') continue;
    return cleanTailText(b.content);
  }
  return null;
}

// 清洗四步(顺序固定):非字符串先转(第三方 provider 会落盘怪块)→ **剥配对的行内标记**
// → 空白折叠成单个空格 → trim → 按 Unicode 码点截断到 max(不得劈开代理对),超出补一个 `…`。
// max:思考尾句 40(默认,与改动前一致)、工具标题 60(r152a,TOOL_TITLE_MAX)。
// 剥在截断**之前**:配对跨越 40 码点边界时,先截会让开记号留在行上、闭记号被切掉。
// 只剥配对的强调/删除线/行内码,零散的单个记号一律不碰(见 stripPairedMarkers);
// 与 thinkingSummary 的"全字符类扫射"口径**故意不同**,别复用也别改 thinkingSummary。
const THINK_TAIL_MAX = 40;
export function cleanTailText(src, max = THINK_TAIL_MAX) {
  if (src == null) return null;
  // String(src) 对 Object.create(null) 这类无原生 toString 的对象会抛 —— 摘要在渲染路径上,
  // 抛出去就是整列表白屏。取不到就当作没有尾段。
  let raw;
  try { raw = String(src); } catch { return null; }
  const flat = stripPairedMarkers(raw).replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const cps = Array.from(flat);
  return cps.length > max ? cps.slice(0, max).join('') + '…' : flat;
}

// 只剥**成对**的行内标记:`**粗**` / `__粗__` / `~~删~~` / `` `码` `` / `*强*` / `_强_`。
// 单个零散的 `*` `_` `~` 一个不动 —— 全字符类扫射(thinkingSummary 那种 `[*_`~]`)会误伤
// `foo_bar_baz` / `~/edirect/` / `ANTHROPIC_DEFAULT_*_MODEL` 这类真内容。
// 开闭两侧还要求"不直接贴单词字符":挡 `2*3*4`(算式,不是强调)与 `MY__VAR__X`(标识符)。
// 未闭合的记号(截断掉的)按 CommonMark 就是字面量,保留原样 —— 这里不做二次清理。
// ponytail: 正则配对,不引 markdown 解析器;斜体嵌套(***x***)与跨行配对不做,真需要再说。
function stripPairedMarkers(s) {
  return s
    .replace(/`([^`\n]+)`/g, '$1')                                        // 行内码
    .replace(/(^|[^\w*])\*\*([^\s*](?:[^*]*[^\s*])?)\*\*(?![\w*])/g, '$1$2') // 粗体(先于单 `*`,免得拆出两个单记号)
    .replace(/(^|[^\w_])__([^\s_](?:[^_]*[^\s_])?)__(?![\w_])/g, '$1$2')
    .replace(/(^|[^\w~])~~([^\s~](?:[^~]*[^\s~])?)~~(?![\w~])/g, '$1$2')     // 删除线
    .replace(/(^|[^\w*])\*([^\s*](?:[^*]*[^\s*])?)\*(?![\w*])/g, '$1$2')     // 单字符强调
    .replace(/(^|[^\w_])_([^\s_](?:[^_]*[^\s_])?)_(?![\w_])/g, '$1$2');
}

// ── ui-live-line-v2:底部状态行只看「最后一块」────────────────────────
// 入参 = 生成中整轮的 blocks(与 stripSummary 同一形状)。返回最后一块的类型与
// 「最后一块是思考」时的内容(供状态行取一行预览)。多轮回合里整轮累计的 text
// 不能代表此刻在做什么 —— 前面出现过正文不代表现在还在输出。
// 空块(还没有 content / toolCall)跳过,避免 content_block_start 的空壳抢走判定。
export function tailBlockInfo(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const b = list[i];
    if (!b) continue;
    if (b.type === 'text' && b.content && (b.errorText || String(b.content).trim())) return { lastType: 'text', lastThinkingText: '' };
    if (b.type === 'thinking' && b.content) return { lastType: 'thinking', lastThinkingText: b.content };
    if (b.type === 'tool_use' && b.toolCall) return { lastType: 'tool', lastThinkingText: '' };
  }
  return { lastType: null, lastThinkingText: '' };
}

// ── ui-live-line-v2 修正轮:底部行的思考预览取「最新一句」──────────────────
// 只处理尾部 600 个码元:流式时整段思考可能很长,每次渲染都全量扫是性能隐患,
// 而用户要看的只是"此刻在想什么"(句子在尾部)。
// 切段:换行、全角句末标点(。！？；)、以及后面跟空白或结尾的半角 . ! ? ;
// (不拆 3.14 / a.b / example.com/x)。最后一段不足 6 个字符且前面还有段时取前一段,
// 避免新一句刚开头时预览抖成一两个字。选中段再走 cleanTailText(与折叠条同一套清洗)。
// 折叠行 WorkGroup 不走本函数(仍取最后一块思考的开头 40 字)。
const THINKING_PREVIEW_WINDOW = 600;

export function latestThinkingPreview(content) {
  if (typeof content !== 'string' || !content) return null;
  let tail = content;
  if (content.length > THINKING_PREVIEW_WINDOW) {
    const start = content.length - THINKING_PREVIEW_WINDOW;
    tail = content.slice(start);
    // 窗口起点落在代理对中间 → 丢掉被切断的那半个(否则预览开头是孤立代理)
    const prev = content.charCodeAt(start - 1);
    const first = content.charCodeAt(start);
    if (prev >= 0xD800 && prev <= 0xDBFF && first >= 0xDC00 && first <= 0xDFFF) tail = tail.slice(1);
  }
  // 用捕获组切段:分隔符(句末标点 / 换行)拼回前一段,预览保留「最后一句」自己的标点。
  const parts = tail.split(/(\r?\n|[。！？；]|[.!?;](?=\s|$))/);
  let last = null;
  let prevSeg = null;
  for (let i = 0; i < parts.length; i += 2) {
    const c = cleanTailText(parts[i] + (parts[i + 1] || ''));
    if (!c) continue;
    prevSeg = last;
    last = c;
  }
  if (!last) return null;
  return Array.from(last).length < 6 && prevSeg ? prevSeg : last;
}

// ── r352 M1: 合并折叠组动作化聚合摘要 + 增删行数聚合（纯函数，零 DOM）──────────
function countTextLinesSimple(str) {
  if (str == null || str === '') return 0;
  const s = String(str);
  const parts = s.split('\n');
  return parts.length > 1 && parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
}

function diffLinesCount(oldStr, newStr) {
  const oldLines = oldStr == null || oldStr === '' ? [] : String(oldStr).split('\n');
  const newLines = newStr == null || newStr === '' ? [] : String(newStr).split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }
  return {
    additions: Math.max(0, endNew - start + 1),
    deletions: Math.max(0, endOld - start + 1),
  };
}

function calcToolDiffDelta(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return { additions: 0, deletions: 0 };
  const name = typeof toolCall.name === 'string' ? toolCall.name : '';
  const input = toolCall.input && typeof toolCall.input === 'object' ? toolCall.input : null;
  if (!input) return { additions: 0, deletions: 0 };
  // r398 M3: 远程 compact=1 输入截断态跳过残缺片段假行数统计
  if (toolCall._inputTruncated === true || (toolCall._truncated === true && typeof input._preview === 'string')) {
    return { additions: 0, deletions: 0 };
  }
  if (name === 'Write') {
    return { additions: countTextLinesSimple(input.content), deletions: 0 };
  }
  if (name === 'Edit') {
    return diffLinesCount(input.old_string, input.new_string);
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    let additions = 0;
    let deletions = 0;
    for (const ed of input.edits) {
      if (!ed || typeof ed !== 'object') continue;
      const d = diffLinesCount(ed.old_string, ed.new_string);
      additions += d.additions;
      deletions += d.deletions;
    }
    return { additions, deletions };
  }
  return { additions: 0, deletions: 0 };
}

/**
 * 为合并折叠组（思考 + 通用工具）生成自然动作聚合摘要与累计增删统计。
 * 优先级：含文件编辑 > 按动作归类（读取/搜索/命令/网页） > 最新工具标题回落 > 纯思考预览 > 工作过程。
 */
export function summarizeWorkGroup(items) {
  const list = Array.isArray(items) ? items : [];
  let toolCount = 0;
  let thinkingCount = 0;
  let additions = 0;
  let deletions = 0;
  const editedFiles = [];
  const editedFileSet = new Set();
  const readFiles = new Set();
  let readCalls = 0;
  let bashCount = 0;
  let searchCount = 0;
  let webCount = 0;
  let otherCount = 0;
  let lastTool = null;
  let lastThinking = null;

  for (const b of list) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'thinking' && b.content != null && b.content !== '') {
      thinkingCount += 1;
      lastThinking = b.content;
      continue;
    }
    if (b.type === 'tool_use' && b.toolCall && typeof b.toolCall === 'object') {
      const tc = b.toolCall;
      toolCount += 1;
      lastTool = tc;
      const name = typeof tc.name === 'string' ? tc.name : '';
      const input = tc.input && typeof tc.input === 'object' ? tc.input : {};
      if (name === 'Edit' || name === 'MultiEdit' || name === 'Write') {
        const base = pathBaseName(input.file_path || input.path);
        if (base && !editedFileSet.has(base)) {
          editedFileSet.add(base);
          editedFiles.push(base);
        }
        const delta = calcToolDiffDelta(tc);
        additions += delta.additions;
        deletions += delta.deletions;
      } else if (name === 'Bash') {
        bashCount += 1;
      } else if (name === 'Read') {
        readCalls += 1;
        const base = pathBaseName(input.file_path || input.path);
        if (base) readFiles.add(base);
      } else if (name === 'Grep' || name === 'Glob') {
        searchCount += 1;
      } else if (name === 'WebSearch' || name === 'WebFetch') {
        webCount += 1;
      } else {
        otherCount += 1;
      }
    }
  }

  const editCount = editedFiles.length;
  const isPureThinking = toolCount === 0 && thinkingCount > 0;

  if (toolCount > 0) {
    const parts = [];
    if (editCount > 0) {
      const firstFile = cleanLiteralText(editedFiles[0], 32) || editedFiles[0];
      parts.push(editCount === 1 ? `编辑 ${firstFile}` : `编辑 ${firstFile} 等 ${editCount} 个文件`);
    }
    const readN = readFiles.size > 0 ? readFiles.size : readCalls;
    if (readN > 0) {
      if (editCount === 0 && readN === 1 && readFiles.size === 1 && bashCount === 0 && searchCount === 0 && webCount === 0 && otherCount === 0) {
        const onlyRead = cleanLiteralText([...readFiles][0], 32) || [...readFiles][0];
        parts.push(`读取 ${onlyRead}`);
      } else {
        parts.push(`读取 ${readN} 个文件`);
      }
    }
    if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
    if (bashCount > 0) parts.push(`运行 ${bashCount} 条命令`);
    if (webCount > 0) parts.push(`检索网页 ${webCount} 次`);
    if (otherCount > 0 && parts.length > 0) parts.push(`${otherCount} 项调用`);

    let text;
    if (parts.length > 0) {
      text = parts.join('、');
    } else {
      const title = toolTitle(lastTool);
      text = title ? `${title} · ${toolCount} 次工具调用` : `${toolCount} 次工具调用`;
    }
    return {
      text,
      additions,
      deletions,
      hasEdits: editCount > 0,
      editCount,
      toolCount,
      thinkingCount,
      isPureThinking: false,
    };
  }

  if (thinkingCount > 0) {
    const preview = cleanTailText(lastThinking);
    return {
      text: preview ? `思考 · ${preview}` : '思考',
      additions: 0,
      deletions: 0,
      hasEdits: false,
      editCount: 0,
      toolCount: 0,
      thinkingCount,
      isPureThinking: true,
    };
  }

  return {
    text: '工作过程',
    additions: 0,
    deletions: 0,
    hasEdits: false,
    editCount: 0,
    toolCount: 0,
    thinkingCount: 0,
    isPureThinking: false,
  };
}

// r352 M1: CJK 双宽加权长度估算（用于思考正文 line-clamp-12 首帧初判）
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF\u3000-\u303F]/;
export function estimateThinkingCjkWeightedLen(text) {
  if (typeof text !== 'string' || !text) return { weightedLen: 0, lines: 0 };
  let weightedLen = 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      lines += 1;
      continue;
    }
    weightedLen += CJK_CHAR_RE.test(ch) ? 2 : 1;
  }
  return { weightedLen, lines };
}

// ── r352 M1: 过程折叠组展开态分桶桥接（按 sessionId 分桶 + 200 项 LRU 持久化表）──
const WORK_GROUP_EXPANDED_LRU_MAX = 200;
const WORK_GROUP_ALIAS_LRU_MAX = 400;
const liveWorkExpandedBuckets = new Map(); // bucketKey (sessionId | draftKey) -> Map<segKey, boolean>
const workGroupExpandedMap = new Map();    // `${turnUuid}:${segKey}` -> boolean (200 LRU)
// r386:同一回合在定稿本地副本(chat-assistant-*)、历史真实 uuid 之间换过身份,展开态须共用同一组成员。
// uuid -> Set<uuid>(同回合所有别名共用同一个集合,集合内成员互相可见；按集合 400 组 LRU 淘汰)
const workGroupTurnAliases = new Map();
const workGroupAliasGroups = new Set();

function touchAliasGroup(groupSet) {
  if (!groupSet) return;
  if (workGroupAliasGroups.has(groupSet)) workGroupAliasGroups.delete(groupSet);
  workGroupAliasGroups.add(groupSet);
  while (workGroupAliasGroups.size > WORK_GROUP_ALIAS_LRU_MAX) {
    const oldestSet = workGroupAliasGroups.values().next().value;
    if (!oldestSet) break;
    workGroupAliasGroups.delete(oldestSet);
    for (const u of oldestSet) {
      if (workGroupTurnAliases.get(u) === oldestSet) workGroupTurnAliases.delete(u);
    }
  }
}

function lruSetWorkGroupExpanded(compositeKey, val) {
  if (workGroupExpandedMap.has(compositeKey)) {
    workGroupExpandedMap.delete(compositeKey);
  }
  workGroupExpandedMap.set(compositeKey, Boolean(val));
  while (workGroupExpandedMap.size > WORK_GROUP_EXPANDED_LRU_MAX) {
    const oldest = workGroupExpandedMap.keys().next().value;
    if (oldest === undefined) break;
    workGroupExpandedMap.delete(oldest);
  }
}

// r386:登记同一回合的多个 uuid 别名(定稿本地副本 + 流里收到的 assistant uuid + 历史 turn uuid),
// 让完成后用户手点的展开态在本地副本换成历史回合时沿用同一份记录。已有记录迁给全体成员。
export function linkWorkGroupTurnAliases(turnUuids) {
  const list = [...new Set(
    (Array.isArray(turnUuids) ? turnUuids : [turnUuids]).filter((u) => typeof u === 'string' && u),
  )];
  if (list.length === 0) return;
  const merged = new Set(list);
  for (const u of list) {
    const prev = workGroupTurnAliases.get(u);
    if (prev) {
      workGroupAliasGroups.delete(prev);
      for (const m of prev) merged.add(m);
    }
  }
  if (merged.size <= 1) return;
  const segVals = new Map();
  for (const [key, val] of [...workGroupExpandedMap.entries()]) {
    const ci = key.indexOf(':');
    if (ci < 0) continue;
    if (!merged.has(key.slice(0, ci))) continue;
    segVals.set(key.slice(ci + 1), val);
  }
  for (const u of merged) workGroupTurnAliases.set(u, merged);
  touchAliasGroup(merged);
  if (segVals.size) {
    for (const u of merged) {
      for (const [segKey, val] of segVals) lruSetWorkGroupExpanded(`${u}:${segKey}`, val);
    }
  }
}

export function setLiveWorkGroupExpanded(bucketKey, segKey, expanded) {
  if (!bucketKey || segKey == null) return;
  let bucket = liveWorkExpandedBuckets.get(bucketKey);
  if (!bucket) {
    bucket = new Map();
    liveWorkExpandedBuckets.set(bucketKey, bucket);
  }
  bucket.set(String(segKey), Boolean(expanded));
}

export function getLiveWorkGroupExpanded(bucketKey, segKey) {
  if (!bucketKey || segKey == null) return undefined;
  const bucket = liveWorkExpandedBuckets.get(bucketKey);
  if (!bucket) return undefined;
  const k = String(segKey);
  return bucket.has(k) ? bucket.get(k) : undefined;
}

export function promoteLiveWorkGroupBucket(fromKey, toKey) {
  if (!fromKey || !toKey || fromKey === toKey) return;
  const fromBucket = liveWorkExpandedBuckets.get(fromKey);
  if (!fromBucket) return;
  let toBucket = liveWorkExpandedBuckets.get(toKey);
  if (!toBucket) {
    toBucket = new Map();
    liveWorkExpandedBuckets.set(toKey, toBucket);
  }
  for (const [k, v] of fromBucket.entries()) {
    toBucket.set(k, v);
  }
  liveWorkExpandedBuckets.delete(fromKey);
}

export function clearLiveWorkGroupBucket(bucketKey) {
  if (!bucketKey) return;
  liveWorkExpandedBuckets.delete(bucketKey);
}

// r386:回复完成时的结算折叠:该轮流式桶里的展开态不再继承进回合表;流入的桶整桶丢弃,
// 本轮涉及的 turn uuid(定稿本地副本、流中 assistant uuid、历史回合 uuid)已有记录也清掉,
// 使定稿副本与历史回合开局一律是折叠默认态。停止/出错收尾经 clearLiveWorkGroupBucket 同理归零。
export function settleLiveWorkGroupBucket(bucketKey, turnUuids = []) {
  if (bucketKey) liveWorkExpandedBuckets.delete(bucketKey);
  const list = Array.isArray(turnUuids) ? turnUuids : [turnUuids];
  const owners = new Set();
  for (const uuid of list) {
    if (typeof uuid !== 'string' || !uuid) continue;
    owners.add(uuid);
    const members = workGroupTurnAliases.get(uuid);
    if (members) for (const m of members) owners.add(m);
  }
  if (owners.size === 0) return;
  for (const key of [...workGroupExpandedMap.keys()]) {
    const ci = key.indexOf(':');
    if (ci < 0) continue;
    if (owners.has(key.slice(0, ci))) workGroupExpandedMap.delete(key);
  }
}

export function getWorkGroupExpanded(turnUuid, segKey) {
  if (!turnUuid || segKey == null) return undefined;
  const k = `${turnUuid}:${segKey}`;
  if (!workGroupExpandedMap.has(k)) {
    const members = workGroupTurnAliases.get(turnUuid);
    if (members) {
      touchAliasGroup(members);
      for (const m of members) {
        if (m === turnUuid) continue;
        const mk = `${m}:${segKey}`;
        if (workGroupExpandedMap.has(mk)) return workGroupExpandedMap.get(mk);
      }
    }
    return undefined;
  }
  const members = workGroupTurnAliases.get(turnUuid);
  if (members) touchAliasGroup(members);
  const v = workGroupExpandedMap.get(k);
  // 命中刷新 LRU 顺序
  workGroupExpandedMap.delete(k);
  workGroupExpandedMap.set(k, v);
  return v;
}

export function setWorkGroupExpanded(turnUuid, segKey, expanded) {
  if (!turnUuid || segKey == null) return;
  const members = workGroupTurnAliases.get(turnUuid);
  if (members) {
    touchAliasGroup(members);
    if (members.size > 1) {
      for (const m of members) lruSetWorkGroupExpanded(`${m}:${segKey}`, expanded);
      return;
    }
  }
  lruSetWorkGroupExpanded(`${turnUuid}:${segKey}`, expanded);
}

// ── r396 (BUG-03): 仅在真终态或用户主动停止时结算工作组展开态，避免闪断/切走重连误折 ──
export function shouldSettleWorkGroupsOnStreamEnd({
  sawDoneEvent = false,
  sawTopResult = false,
  endedClean = false,
  turnAborted = false,
} = {}) {
  return Boolean(sawDoneEvent || sawTopResult || endedClean || turnAborted);
}

const ROUND_BOUNDARY_TYPES = new Set(['compact', 'task-notice', 'peer-message']);

export function collectRoundTurnUuidsForSettle({
  finalTurnUuid = null,
  streamOwnUuids = [],
  resultAssistantUuids = [],
  roundUuids = [],
  reattachActiveUuid = null,
  reattachTailUuid = null,
  persistedMessages = [],
  roundStartTs = 0,
} = {}) {
  const out = new Set();
  const add = (u) => {
    if (typeof u === 'string' && u) out.add(u);
  };
  const addAll = (list) => {
    if (!list) return;
    for (const u of list) add(u);
  };

  add(finalTurnUuid);
  addAll(streamOwnUuids);
  addAll(resultAssistantUuids);
  addAll(roundUuids);
  add(reattachActiveUuid);
  add(reattachTailUuid);

  const history = Array.isArray(persistedMessages) ? persistedMessages : [];
  if (history.length) {
    const useTs = Number.isFinite(roundStartTs) && roundStartTs > 0;
    if (useTs) {
      for (let i = 0; i < history.length; i += 1) {
        const m = history[i];
        if (m?.type !== 'turn' || !m.uuid) continue;
        const ts = Date.parse(m.timestamp);
        if (Number.isFinite(ts) && ts >= roundStartTs) add(m.uuid);
      }
    } else {
      let startIdx = 0;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const m = history[i];
        if (!m) continue;
        if ((m.type === 'user' && !m.steered) || ROUND_BOUNDARY_TYPES.has(m.type)) {
          startIdx = i + 1;
          break;
        }
      }
      for (let i = startIdx; i < history.length; i += 1) {
        const m = history[i];
        if (m?.type === 'turn' && m.uuid) add(m.uuid);
      }
    }
  }
  return [...out];
}

// ── r396 (BUG-05): 解耦转后台命令与 WorkGroup 折叠条默认展开，防止排队时误弹开折叠条 ──
export function resolveWorkGroupDefaultOpen({
  hostMode = false,
  turnActive = false,
  segKey = null,
  activeKey = null,
  hasMoved = false,
} = {}) {
  void hasMoved;
  if (hostMode || turnActive) return false;
  return activeKey !== null && activeKey !== undefined && segKey === activeKey;
}

