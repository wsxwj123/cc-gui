// r154 / ui-live-line-v2:底部状态行的状态词(纯函数,零 React、零 DOM)。
// 由现有流式状态推出 { phase, verb, object }。ui-live-line-v2 起只按「最后一块」判阶段:
// 工具阶段直接显示该工具调用的标题(与折叠行同一个 toolTitle),不再加「运行 / 委派子代理」前缀;
// 思考阶段显示「思考 · 一行预览」;正文才是「正在输出」。
import {
  toolTitle, latestThinkingPreview, isInputPending, tailBlockInfo, latestToolTitles, groupCoworkBlocks,
} from './streamStatus.js';

// 工具名 → 动词。**只作回落**:取不到工具标题(description / 文件名 / pattern …)时,
// 仍显示原来的动词短语(如 AskUserQuestion → 「等待你的回答」),不让底部行空着。
// 没列出的工具走「调用 + 工具名」。
export const TOOL_VERBS = Object.freeze({
  Read: '读取',
  Edit: '编辑',
  MultiEdit: '编辑',
  NotebookEdit: '编辑',
  Write: '写入',
  Bash: '运行',
  BashOutput: '运行',
  KillShell: '运行',
  Grep: '搜索',
  Glob: '查找',
  WebFetch: '抓取',
  WebSearch: '联网搜索',
  Task: '委派子代理',
  Agent: '委派子代理',
  TaskCreate: '更新任务清单',
  TaskUpdate: '更新任务清单',
  TodoWrite: '更新任务清单',
  Skill: '调用技能',
  ExitPlanMode: '提交计划',
  AskUserQuestion: '等待你的回答',
});

const OBJECT_MAX = 50;
const FILE_TOOLS = new Set(['Read', 'Edit', 'MultiEdit', 'NotebookEdit', 'Write']);

// 截前 50 个字符(按码点截,不切坏 emoji / 生僻字),去掉省略号,空白折成单个空格。
function clip(v) {
  if (v == null) return '';
  const s = String(v).replace(/…/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, OBJECT_MAX).join('').trim();
}

// 路径最后一段;'/' 与 '\' 都认(Windows 路径),结尾分隔符忽略。
function baseName(p) {
  if (typeof p !== 'string') return '';
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function hostOf(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const host = new URL(url.trim()).hostname;
    if (host) return host;
  } catch { /* 解析失败取原串 */ }
  return url;
}

function str(v) {
  return typeof v === 'string' ? v : '';
}

function toolObject(name, input) {
  const inp = input && typeof input === 'object' ? input : {};
  if (FILE_TOOLS.has(name)) return clip(baseName(str(inp.file_path) || str(inp.notebook_path) || str(inp.path)));
  switch (name) {
    case 'Bash':
    case 'BashOutput':
    case 'KillShell': {
      const desc = clip(inp.description);
      if (desc) return desc;
      return clip(str(inp.command).split(/\r?\n/).find((l) => l.trim()) || '');
    }
    case 'Grep':
    case 'Glob':
      return clip(inp.pattern);
    case 'WebFetch':
      return clip(hostOf(inp.url));
    case 'WebSearch':
      return clip(inp.query);
    case 'Task':
    case 'Agent':
      return clip(inp.description);
    case 'Skill':
      return clip(str(inp.skill) || str(inp.name));
    default:
      return '';
  }
}

// 旧回落:动词 + 对象。只在 toolTitle 取不到标题时用。
function toolLabel(tool) {
  const name = str(tool && tool.name).trim();
  const input = tool && tool.input;
  // mcp__服务__工具:取最后一段作为对象,动词统一「调用」
  if (name.startsWith('mcp__')) {
    const segs = name.split('__').filter(Boolean);
    return { verb: '调用', object: clip(segs.length > 1 ? segs[segs.length - 1] : name) };
  }
  if (Object.prototype.hasOwnProperty.call(TOOL_VERBS, name)) {
    return { verb: TOOL_VERBS[name], object: toolObject(name, input) };
  }
  return { verb: '调用', object: clip(name) };
}

// 工具阶段:标题优先(与折叠行、头行同一个 toolTitle,单一来源),标题在 object 里、verb 留空
// —— 底部行文字恰为标题,不带「运行 / 委派子代理」这类动词前缀。取不到标题才回落旧动词短语。
// 入参还没到(input:{} / 空)时 toolTitle 必然取不到;此时用调用方算好的 pendingTitle
// (折叠行同一个 latestToolTitles(...).liveTitle:沿用上一个入参已到的工具标题,都没有用工具名),
// 避免每次工具刚开始都闪一下「运行 / 写入 / 委派子代理」。
function pendingToolLabel(tool, pendingTitle) {
  if (isInputPending(tool) && pendingTitle) return { verb: '', object: pendingTitle };
  const title = toolTitle(tool);
  if (title) return { verb: '', object: title };
  return toolLabel(tool);
}

/**
 * 优先级:stopping > compacting > pendingTool > lastType > 兼容布尔 > connecting。
 * lastType = 生成中整轮 blocks 最后一块的类型('text' | 'thinking' | 'tool' | null),
 * 见 streamStatus.tailBlockInfo(子代理视图与主会话共用)。
 * lastThinkingText = 最后一块是思考时的内容,取一行预览(与折叠条末句同一套清洗)。
 * text / thinking 两个布尔是旧调用点的兼容入口:没有 lastType 时才参与判断。
 */
export function liveStatusLabel({
  stopping = false,
  compacting = false,
  pendingTool = null,
  pendingTitle = null,
  lastType = null,
  lastThinkingText = '',
  text = false,
  thinking = false,
  sawModelOutput = true,
} = {}) {
  if (stopping) return { phase: 'stopping', verb: '停止中', object: '' };
  if (compacting) return { phase: 'compacting', verb: '正在压缩上下文', object: '' };
  if (pendingTool) return { phase: 'tool', ...pendingToolLabel(pendingTool, pendingTitle) };
  const stage = lastType || (text ? 'text' : thinking ? 'thinking' : null);
  if (stage === 'text') return { phase: 'text', verb: '正在输出', object: '' };
  // thinking = 最后一块是思考;tool = 最后一块是工具但结果已回(空窗期,下一条消息未到)。
  // 两种都显示「思考 · 预览」,预览取最后一条思考,取不到只写「思考」。
  if (stage === 'thinking' || stage === 'tool') {
    const preview = latestThinkingPreview(lastThinkingText);
    return { phase: 'thinking', verb: '思考', object: preview || '' };
  }
  if (sawModelOutput === false) return { phase: 'connecting', verb: '连接中', object: '' };
  return { phase: 'thinking', verb: '思考', object: '' };
}

// ── r157:状态行挂在工作组头行(纯函数,主会话底部行与 CoworkBlocks 头行共用)──────────
// 入参只有整轮 blocks:pendingTool / pendingTitle 都从 blocks 里的 toolCall 取(工具结果会回写到
// 对应块的 toolCall.result),两处用同一来源,避免「头行和底部同时有 / 同时没有」。
function blockToolCalls(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  const calls = [];
  for (const b of list) if (b?.type === 'tool_use' && b.toolCall) calls.push(b.toolCall);
  return calls;
}

export function liveLabelFromBlocks({ blocks = [], stopping = false, compacting = false } = {}) {
  const calls = blockToolCalls(blocks);
  let pendingTool = null;
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (!calls[i].result) { pendingTool = calls[i]; break; }
  }
  const { lastType, lastThinkingText } = tailBlockInfo(blocks);
  const pendingTitle = latestToolTitles(calls).liveTitle;
  return liveStatusLabel({ stopping, compacting, pendingTool, pendingTitle, lastType, lastThinkingText });
}

// 「实时状态行是否由最后一个工作组的头行承载」—— **唯一判定**(App 的底部流式行与 CoworkBlocks 都调它)。
// 规则:非聊天模式 ∧ 没在停止 ∧ 没在压缩 ∧ 最后一段(groupCoworkBlocks)是 group
//       ∧ liveStatusLabel 的阶段是 tool 或 thinking(正文阶段回到底部「正在输出」)。
export function isLiveLineHostedByGroup({ blocks = [], stopping = false, compacting = false, chatMode = false } = {}) {
  if (chatMode || stopping || compacting) return false;
  const segs = groupCoworkBlocks(blocks);
  if (!segs.length || segs[segs.length - 1].kind !== 'group') return false;
  const { phase } = liveLabelFromBlocks({ blocks, stopping, compacting });
  return phase === 'tool' || phase === 'thinking';
}

// ── r313:长 Hook 30s 心跳与 api_retry(含 usage_limit.resets_at)等待状态格式化 ────
const RATE_LIMIT_TYPE_LABELS = Object.freeze({
  five_hour: '5 小时',
  seven_day: '本周',
  seven_day_opus: '本周 Opus',
  seven_day_sonnet: '本周 Sonnet',
  seven_day_overage_included: '本周含超额',
  overage: '超额',
});

function cleanShortStatusName(value, maxLen = 32) {
  if (typeof value !== 'string') return '';
  let stripped = '';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) continue;
    stripped += ch;
  }
  const normalized = stripped.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return Array.from(normalized).slice(0, maxLen).join('').trim();
}

function formatLocalResetTime(resetMs, nowMs) {
  const target = new Date(resetMs);
  const now = new Date(nowMs);
  if (!Number.isFinite(target.getTime()) || !Number.isFinite(now.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(target.getHours())}:${pad(target.getMinutes())}`;
  const sameDay = target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();
  return sameDay ? hhmm : `${target.getMonth() + 1}月${target.getDate()}日 ${hhmm}`;
}

/**
 * 格式化长 Hook 30s 心跳等待提示(纯函数,零 React/DOM 依赖)。
 * 仅当 elapsed_time_seconds 为有限正数时附「（已运行 Ns）」。
 */
export function formatHookHeartbeatStatus(event) {
  const name = cleanShortStatusName(event?.tool_name, 32) || '钩子';
  const elapsed = event?.elapsed_time_seconds;
  const secPart = (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed > 0)
    ? `（已运行 ${Math.round(elapsed)}s）`
    : '';
  return { text: `正在执行钩子 ${name}${secPart}…`, kind: 'hook_heartbeat' };
}

/**
 * 格式化 system/api_retry 等待提示(纯函数,零 React/DOM 依赖):
 * - 携带有效 usage_limit.resets_at 时展示限额窗口名、本地重置时间(同日 HH:mm / 跨日 M月d日 HH:mm)或「即将自动重试」;
 * - 无有效 usage_limit.resets_at 时保持原有失败原因、等待秒数与重试次数文案。
 */
export function formatApiRetryStatus(event, nowMs = Date.now()) {
  const attempt = event?.attempt;
  const maxRetries = event?.max_retries;
  const hasAttempt = Number.isInteger(attempt) && attempt > 0
    && Number.isInteger(maxRetries) && maxRetries > 0;
  const attemptPart = hasAttempt ? `（第 ${attempt}/${maxRetries} 次）` : '';

  const ul = event?.usage_limit;
  const resetsAtSec = ul && typeof ul === 'object' ? ul.resets_at : undefined;
  if (typeof resetsAtSec === 'number' && Number.isFinite(resetsAtSec) && resetsAtSec > 0) {
    const rawType = ul.rate_limit_type;
    const typeText = (typeof rawType === 'string' && Object.prototype.hasOwnProperty.call(RATE_LIMIT_TYPE_LABELS, rawType))
      ? RATE_LIMIT_TYPE_LABELS[rawType]
      : cleanShortStatusName(rawType, 32);
    const resetMs = resetsAtSec * 1000;
    if (resetMs <= nowMs) {
      return { text: `已达${typeText}用量限额，即将自动重试${attemptPart}…`, kind: 'api_retry' };
    }
    const resetStr = formatLocalResetTime(resetMs, nowMs);
    if (!resetStr) {
      return { text: `已达${typeText}用量限额，即将自动重试${attemptPart}…`, kind: 'api_retry' };
    }
    return { text: `已达${typeText}用量限额，预计 ${resetStr} 重置后自动重试${attemptPart}…`, kind: 'api_retry' };
  }

  const rawDelay = Number(event?.retry_delay_ms);
  const waitS = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.ceil(rawDelay / 1000) : 0;
  const cause = event?.error_status ? `HTTP ${event.error_status}` : '连接失败';
  const legacyAttempt = hasAttempt ? ` 第 ${attempt}/${maxRetries} 次` : '';
  return {
    text: `API 请求失败(${cause}),${waitS ? `${waitS}s 后` : ''}自动重试${legacyAttempt}…`,
    kind: 'api_retry',
  };
}
