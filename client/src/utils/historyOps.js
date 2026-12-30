// R25:历史变换(trim / compact-segment / trim-before-tool / strip-thinking / repair-official-compat)
// 的**唯一客户端入口**。
//
// 服务端合同:实际提交一律 POST + 业务参数 + `dryRun:false,baseVersion,previewToken`;dryRun
// 缺省/非布尔一律 400(**字段缺失绝不等于"直接执行"**)。所以任何调用点都不要自己拼 body ——
// 走这里的两步流:先 dryRun:true 拿预览信封,再原参数 + 预览令牌提交。
// 提交成功且有 backupRef 时广播事件,由 HistoryBackupNotice 提供「在访达中显示」入口
// (副本是整份会话原文,只让用户去文件管理器里拿,不进浏览器 —— 详见 server/routes/session-history.js)。
import { sessionHistoryCache } from './sessionHistoryCache.js';

export const HISTORY_BACKUP_EVENT = 'cgui:history-backup';

export function emitHistoryBackup(detail) {
  try { window.dispatchEvent(new CustomEvent(HISTORY_BACKUP_EVENT, { detail })); } catch { /* SSR/无 window */ }
}

const DEFAULT_HISTORY_OP_TIMEOUT_MS = 60_000;
const COMPACT_SEGMENT_TIMEOUT_MS = 150_000;

function timeoutForHistoryOp(op, timeoutMs) {
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs;
  return op === 'compact-segment' ? COMPACT_SEGMENT_TIMEOUT_MS : DEFAULT_HISTORY_OP_TIMEOUT_MS;
}

async function postJson(url, payload, { timeoutMs = DEFAULT_HISTORY_OP_TIMEOUT_MS } = {}) {
  const signal = Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/**
 * 预览 + 提交一次历史操作。
 * 返回 {ok:true, data(提交信封), preview, sessionReset} 或
 *      {ok:false, stage:'preview'|'submit', status, code, error, preview?}
 * 调用点据此显示结果;失败时会话一定没被改(服务端保证零改写)。
 */
export async function runHistoryOp(sessionId, op, params = {}, { timeoutMs } = {}) {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/${encodeURIComponent(op)}`;
  const reqTimeoutMs = timeoutForHistoryOp(op, timeoutMs);
  const preview = await postJson(url, { ...params, dryRun: true }, { timeoutMs: reqTimeoutMs });
  if (preview.status !== 200 || !preview.body?.previewToken) {
    return {
      ok: false, stage: 'preview', status: preview.status,
      code: preview.body?.code || null,
      error: preview.body?.error || `预览失败（HTTP ${preview.status}）`,
    };
  }
  const submit = await postJson(url, {
    ...params,
    dryRun: false,
    baseVersion: preview.body.baseVersion,
    previewToken: preview.body.previewToken,
  }, { timeoutMs: reqTimeoutMs });
  if (submit.status !== 200) {
    return {
      ok: false, stage: 'submit', status: submit.status,
      code: submit.body?.code || null,
      error: submit.body?.error || `提交失败（HTTP ${submit.status}）`,
      preview: preview.body,
    };
  }
  const data = submit.body || {};
  // r364: 任意历史改写（回滚/编辑重发/局部压缩/修复/裁剪）落盘成功后精准驱逐内存快照与滚位记忆
  try { sessionHistoryCache.invalidateSession(sessionId); } catch {}
  // 结果入口:backupRef 是只读副本引用(不是路径),只用来在文件管理器里定位副本文件。
  if (data.backupRef) {
    emitHistoryBackup({ sessionId, op, backupRef: data.backupRef, changed: data.changed === true, report: data.report || null });
  }
  // sessionReset:结果会话要新建(原会话里已没有可继续的对话)→ 调用点据此转 draft。
  return { ok: true, status: submit.status, data, preview: preview.body, sessionReset: data.resultSessionId === null };
}

/**
 * r217:回退类操作的第一步「预览」(接口 3.1.2、3.2 ①):dryRun:true、probe:true —— 服务端在预览里起一次命令行校验,
 * 确定性的拒绝(命令行不接受、压缩之前、页面没见过的新内容等)在停回合、撤回、还原文件之前就返回。预览本身不改任何东西。
 * 返回 {ok:true, status, preview(预览应答)} 或 {ok:false, stage:'preview', status, code, error, detail?}(与 runHistoryOp
 * 的预览失败同形,trimFailureReason 认得)。提交仍走 runHistoryOp / runHistoryOpSettled(它们的预览不带 probe,提交总会校验)。
 */
export async function previewHistoryOp(sessionId, op, params = {}, { timeoutMs } = {}) {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/${encodeURIComponent(op)}`;
  const reqTimeoutMs = timeoutForHistoryOp(op, timeoutMs);
  const preview = await postJson(url, { ...params, dryRun: true, probe: true }, { timeoutMs: reqTimeoutMs });
  if (preview.status !== 200 || !preview.body?.previewToken) {
    return {
      ok: false, stage: 'preview', status: preview.status,
      code: preview.body?.code || null,
      error: preview.body?.error || `预览失败（HTTP ${preview.status}）`,
      ...(typeof preview.body?.detail === 'string' ? { detail: preview.body.detail } : {}),
    };
  }
  return { ok: true, status: preview.status, preview: preview.body };
}

// r217(接口 3.2) / r361a:停回合要不要带 cancelQueued —— 预览的 report.target 是 turn、fold、before-tool 或 dropped(目标已写进记录)时带。
const CANCEL_QUEUED_TARGETS = Object.freeze(['turn', 'fold', 'before-tool', 'dropped']);
export function cancelQueuedFor(preview) {
  return CANCEL_QUEUED_TARGETS.includes(preview?.report?.target);
}
// r228:预览的 report.target 是 absent(这条消息不在会话记录里,「本来就不在」)。它没有自己的提问行,命令行也就没有它单独的文件
// 备份(与文件预演回 404 MESSAGE_NOT_FOUND 同一情形);而「本来就不在」能不能回退要到提交时按交付账本才定,预览不校验。
// 回退类在真还原之前据此不还原文件(fileRewindFlow.js 的 beforeRestore 返回 'absent'),提交失败时文件与对话都保持原样。
export function previewTargetAbsent(preview) {
  return preview?.report?.target === 'absent';
}

// ── r188:回滚类操作「先停、等它停稳、再动磁盘」的两个小步骤(不依赖组件状态,便于单测)──────────
// 后端在回合进行中一律拒绝裁剪(409 SESSION_RUNNING);回合停下后进程退出时可能再追加一笔收尾记录,
// 预览与提交之间文件变了会回 409 SESSION_CHANGED。这两种重新预览再提交即可,其它失败不重试。
export const TRIM_RETRY_CODES = Object.freeze(['SESSION_RUNNING', 'SESSION_CHANGED', 'SESSION_MESSAGE_STARTED_UNPERSISTED']);
export const STOP_WAIT_MAX_MS = 5000;
export const TRIM_RETRY_MAX_MS = 6000;
export const TRIM_RETRY_INTERVAL_MS = 400;

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// 等停止期间的提示。两个发起点与「回退完成后撤掉它」的比较共用这一个常量;显示时长要盖住最长等待
// (等停止 5 秒 + 裁剪重试 6 秒)。
export const ROLLBACK_STOPPING_NOTICE = '正在停止当前回合，停止后执行回退。';
export const ROLLBACK_STOPPING_NOTICE_MS = 12000;
// r188b:同一会话已有一次回退在进行(等停止落地、裁剪重试的几秒里)时,再来的回滚类操作不执行,给这条提示。
export const ROLLBACK_BUSY_NOTICE = '回退正在进行，这次操作没有执行。';

/**
 * 「回退进行中」标记({ key:发起回退的会话键 })是否作用于 key 这个会话。标记挂在窗格上,但等待期间
 * 窗格可能已切到别的会话:只有键相同的会话的发送与排空才受它影响。
 */
export function rollbackBusyFor(busy, key) {
  return !!busy && !!key && busy.key === key;
}

/**
 * 发停止请求并等它回话,最多等 maxWaitMs(绝不无限等控制类调用;回话更晚也不要紧,裁剪重试会接着等)。
 * 带 owner 时后端走「停下后等回合记录结算再回话」那条路;owner 只传能证明属于这个 pid 的身份
 * (resolveStopOwner 给出的),给不出就不带。身份不符后端回 409 且不停,此时补发一次不带身份的。
 * r217(接口 3.4):回退类操作另带 withdrawUuids(非空数组才带)与 cancelQueued(为 true 才带);都不带时请求体与改动前相同。
 * 身份不符的 409 服务端什么都没做(也没撤回),补发的那次照样带上这两项。
 * 返回 { sent, replied }。pid 为空时什么都不发、不等。
 */
export async function stopTurnAndWait({ pid, owner = null, fetchImpl, maxWaitMs = STOP_WAIT_MAX_MS, withdrawUuids = null, cancelQueued = false } = {}) {
  if (!pid) return { sent: false, replied: false };
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  const url = `/api/chat/${pid}/stop`;
  const init = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const extra = {
    ...(Array.isArray(withdrawUuids) && withdrawUuids.length ? { withdrawUuids } : {}),
    ...(cancelQueued === true ? { cancelQueued: true } : {}),
  };
  let replied = false;
  const req = Promise.resolve()
    .then(() => doFetch(url, init({ ...(owner ? { hard: true, owner } : { hard: true }), ...extra })))
    .then((r) => (owner && r && r.status === 409 ? doFetch(url, init({ hard: true, ...extra })) : r))
    .then(() => { replied = true; }, () => { replied = true; });
  let timer = null;
  await Promise.race([req, new Promise((r) => { timer = setTimeout(r, maxWaitMs); })]);
  if (timer) clearTimeout(timer);
  return { sent: true, replied };
}

/**
 * 跑一次历史操作;遇 SESSION_RUNNING / SESSION_CHANGED / SESSION_MESSAGE_STARTED_UNPERSISTED 时隔 intervalMs 重新预览再提交,
 * 从第一次尝试起最多 maxMs。支持 params 为函数或 options.getParams 动态读取最新请求体，确保 onRetry 刷新后的锚点/seenUuids 生效。
 * 其它失败与成功都立即返回(runOp 抛出的异常照原样抛出)。
 */
export async function runHistoryOpSettled(sessionId, op, params = {}, {
  runOp = runHistoryOp, maxMs = TRIM_RETRY_MAX_MS, intervalMs = TRIM_RETRY_INTERVAL_MS, now = () => Date.now(), onRetry = null, getParams = null,
} = {}) {
  const t0 = now();
  for (;;) {
    const currentParams = typeof params === 'function'
      ? params()
      : (typeof getParams === 'function' ? getParams() : params);
    const r = await runOp(sessionId, op, currentParams);
    if (r?.ok || !TRIM_RETRY_CODES.includes(r?.code)) return r;
    if (now() - t0 + intervalMs > maxMs) return r;
    if (typeof onRetry === 'function') {
      try { await onRetry(r); } catch {}
    }
    await sleepMs(intervalMs);
  }
}

// r205:回滚的裁剪失败时,能认出的失败代码对应的原因(写成用户看得懂的话,能做的下一步一并写上)。
const TRIM_FAILURE_REASONS = Object.freeze({
  SESSION_RUNNING: '原因：这一轮还没停下来（会话里可能有后台任务在跑）。稍等几秒再点一次回滚。',
  SESSION_NOT_FOUND: '原因：会话记录里找不到这条消息。',
  SESSION_CHANGED: '原因：裁剪时会话记录还在写入新内容。稍等几秒再点一次回滚。',
  SESSION_MESSAGE_STARTED_UNPERSISTED: '原因：命令行已开始处理这条消息，但会话记录中尚未落盘。请稍等几秒或刷新会话后再试。',
  // r217(接口 3.2):原生回退的几种失败
  SESSION_REWIND_REJECTED: '原因：命令行拒绝了这次回退（要丢弃的部分含有这一轮之外的内容，例如回合中途并入的消息）。',
  SESSION_REWIND_BEFORE_COMPACT: '原因：这条消息在最近一次压缩之前，命令行只能从压缩之后续接。',
  SESSION_REWIND_UNSUPPORTED: '原因：当前命令行版本不支持原生回退，请升级到 2.1.318 或更新的版本。',
  SESSION_REWIND_UNCONFIRMED: '原因：命令行没有确认这次回退，请稍后再试。',
  SESSION_REWIND_MISMATCH: '原因：命令行与桌面客户端对当前对话的判断不一致，请重新打开这个会话后再试。',
  SESSION_VIEW_STALE: '原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。',
});

/**
 * 回滚的裁剪最终失败时,黄字里接在「会话记录裁剪失败…」那一句之后的原因。
 * failure:runHistoryOpSettled 的失败结果({code, error});请求抛了异常(没发出去)时调用点传 {thrown:true},
 * 拿不到失败结果(null / undefined)也按没发出去写。认不出的代码写后端给的原因原文并带上「（代码 XXX）」,
 * 末尾加句号;没有代码时只写原文(runHistoryOp 兜底的原文里已带 HTTP 状态码),原文已以句号、问号、叹号
 * (全角或半角)结尾的不再加,否则同样补句号 —— 黄字里后面紧接「要重发的内容…」,不收尾会连成一句。
 */
export function trimFailureReason(failure) {
  if (!failure || failure.thrown) return '原因：请求没有发出去。';
  const code = typeof failure.code === 'string' ? failure.code : '';
  const error = typeof failure.error === 'string' ? failure.error.trim() : '';
  // r352 M13: 精确区分「会话记录文件缺失」与「会话文件存在但找不到该条消息锚点」
  const reason = typeof failure.reason === 'string' ? failure.reason.trim() : '';
  if (
    code === 'SESSION_FILE_NOT_FOUND'
    || reason === 'session_file_missing'
    || (code === 'SESSION_NOT_FOUND' && error === '会话不存在')
  ) {
    return '原因：找不到该会话的记录文件（可能目录已变化或文件已移除）。';
  }
  if (code && Object.prototype.hasOwnProperty.call(TRIM_FAILURE_REASONS, code)) return TRIM_FAILURE_REASONS[code];
  if (code) return `原因：${error}（代码 ${code}）。`;
  return `原因：${error}${/[。？！.?!]$/.test(error) ? '' : '。'}`;
}

/** 同上的原因去掉开头的「原因：」—— 接在「文件已还原，但对话没有回退：」「没有还原：」这类以冒号结尾的前缀之后用(r228)。 */
export const trimFailureCause = (failure) => trimFailureReason(failure).replace(/^原因：/, '');

// r217(接口 3.2):带回退点发送时命令行没有按回退点续接(服务端已删回退点,发送流里先来一行 cgui_rewind_cleared)。
export const REWIND_CLEARED_NOTICE = '回退没有生效：命令行没有按回退点续接，对话已恢复为回退前的内容，这条消息没有发出。';
// r217(接口 3.2):回到压缩之前的检查点时的确认(按钮「只还原文件」「取消」)。
export const CHECKPOINT_BEFORE_COMPACT_CONFIRM = '这条检查点在最近一次压缩之前，对话不能回退。只还原文件吗？';

// r206:回滚时裁剪请求已成功(会话记录已经裁好),是请求回来之后页面接着处理(会话被裁空 → 转成新草稿)时出错。
// 这不是裁剪失败,黄字不说「裁剪失败」「会话记录没有改动」;原定的重发不发,并提示刷新(页面可能和磁盘对不上)。
export const ROLLBACK_FOLLOWUP_FAILED_NOTICE = '会话记录已回退，但页面接着处理时出错，原定的重发没有发出。';
export const ROLLBACK_REFRESH_HINT = '刷新后可看到最新的会话记录。';

/**
 * 上面那种情况留在本会话时的黄字:第一句 → 要重发的内容放回输入框的说明(where)→ 工作区文件的结果(fileNote)
 * → 提示刷新。空的段落跳过。
 */
export function rollbackFollowupFailedText({ where = '', fileNote = '' } = {}) {
  return [ROLLBACK_FOLLOWUP_FAILED_NOTICE, where, fileNote, ROLLBACK_REFRESH_HINT].filter(Boolean).join('');
}

// ── r228:文件还原(命令行自己的备份)的文案与确认框拼装(接口 3.1.2–3.1.4)────────────────────────────────
// 四个入口共用:回退消息和文件(both)、编辑后重发(edit,在点发送时弹)、只还原文件(files)、回到检查点(checkpoint)。
// 文字照接口文件原文(全角标点),不要改写。流程见 utils/fileRewindFlow.js。
export const FILE_REWIND_TITLES = Object.freeze({
  both: '回退消息和文件？',
  edit: '还原文件并回退到这条消息之前，再发送编辑后的内容？',
  files: '只还原文件？对话保持原样。',
  checkpoint: '回到这条消息发送前？',
});
export const FILE_REWIND_CONFIRM_TEXTS = Object.freeze({ both: '回退', edit: '还原并发送', files: '还原', checkpoint: '回到这里' });
export const FILE_REWIND_CANCEL_TEXT = '取消';
export const FILE_REWIND_LIST_MAX = 20;            // 清单与工作区外两段各自最多列 20 行
export const FILE_REWIND_NO_FILES = '这条消息之后没有需要还原的文件。';
export const FILE_REWIND_OUTSIDE_HEAD = '以下文件在工作区外：';
export const FILE_REWIND_CHECKPOINT_LINE = '会话消息回退到这条消息之前。';
export const FILE_REWIND_NOTE_BASH = '命令行（Bash）和子代理改动的文件不会还原。';
export const FILE_REWIND_RUNNING_LINE = '当前回合还在进行，确认后会先停止它。';
export const FILE_CHECKPOINT_MISSING_REASON = '这一轮没有文件备份（开启原生快照之前的回合、超出命令行保留的最近 100 轮、备份已被清理，或设置里关闭了文件备份）';
// 3.1.3(测试锁定后补定):预演回 404 MESSAGE_NOT_FOUND —— 这条消息在会话记录里没有自己的提问行(回合进行中并入,或还没写进会话记录)。
export const FILE_MESSAGE_NOT_FOUND_REASON = '这条消息没有单独的文件备份（回合进行中并入，或还没写进会话记录）';
export const FILE_REWIND_CONVERSATION_ONLY_TEXT = '只回退对话';
export const FILE_REWIND_CHANGED_ASK = '要还原的文件在确认之后有变化，按新的清单还原吗？';
export const FILE_REWIND_CHANGED_CONFIRM_TEXT = '还原';
export const FILE_REWIND_CHANGED_CANCEL_TEXT = '不还原文件';
// 结果句(3.1.3、3.1.4)
export const FILE_REWIND_EMPTY_RESULT = '没有需要还原的文件，工作区未改动。';
export const FILE_REWIND_PARTIAL = '文件还原过程出错，工作区可能已部分还原，请检查改动。';
export const FILE_REWIND_PARTIAL_NO_ROLLBACK = '文件还原过程出错，工作区可能已部分还原，请检查改动。对话没有回退。';
export const FILE_REWIND_SESSION_RUNNING = '会话正在回复，文件没有还原。';
export const FILE_REWIND_STILL_CHANGING = '要还原的文件仍在变化，这次没有还原文件。';
export const FILE_NOTE_RESTORED = '工作区文件已还原到这条消息发送前的状态。';
export const FILE_NOTE_UNTOUCHED = '工作区文件未改动。';
// 回到检查点专有的几句(3.1.3 第 4 条、3.1.4 第 3 条);确认框文字同样由 fileRewindConfirmText 产出(kind:'checkpoint')。
export const CHECKPOINT_RESTORED_PREFIX = '已回到检查点：会话已回退到这条消息之前。';
export const CHECKPOINT_PREVIEW_FAILED = '没有回到检查点：会话回退没有完成，文件与对话都保持原样。';
export const CHECKPOINT_BEFORE_COMPACT_RESTORED = '已回到检查点：文件已还原，对话保持原样（这条检查点在最近一次压缩之前）。';
export const CHECKPOINT_BEFORE_COMPACT_MISSING = '这条检查点在最近一次压缩之前，对话不能回退；这一轮也没有文件备份，无法还原文件。';
// r246(R245-1):回退到会话第一条提问时服务端判定要新建会话(提交结果 sessionReset),原会话保留。行为不变,只把它写明。
export const FIRST_PROMPT_CONFIRM_LINE = '这是会话的第一条提问：回退后会新建会话，原会话保留在侧栏，内容不变。';
export const FIRST_PROMPT_ROLLBACK_DONE = '已回到会话开头：已新建会话，原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。';
export const FIRST_PROMPT_RESEND_DONE = '已新建会话并发送这条消息。原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。';
export const CHECKPOINT_FIRST_RESTORED = '已回到检查点：这是会话的第一条提问，已新建会话。原会话保留在侧栏，内容不变。要回到原会话，在侧栏点开它。';

export const fileRewindSkippedText = (k) => `另有 ${k} 个文件是链接或所在目录已变，没有还原。`;
/** 只还原文件成功:n = 清单文件数减 skippedLinks;skipped > 0 时句末接上跳过的说明。 */
export const fileRewindRestoredText = (n, skipped = 0) => `已把 ${n} 个文件还原到这条消息发送前的状态。${skipped > 0 ? fileRewindSkippedText(skipped) : ''}`;
export const fileRewindPreviewFailedText = (error) => `没有还原：${error}`;
export const fileRewindFailedText = (error) => `文件没有还原：${error}`;
/** 对话回退类文件这一步失败时的确认(按钮「只回退对话」「取消」);error 末尾的句号去掉,免得接成两个句号。 */
export const fileRewindFailedAskText = (error) => `文件没有还原：${String(error ?? '').replace(/[。.]+$/, '')}。仍要只回退对话吗？`;
export const fileRestoredConversationFailedText = (error) => `文件已还原，但对话没有回退：${error}`;
/** 对话回退类在对话提交成功后接在结束提示里的文件结果句:'restored' → 已还原(带跳过句);其余 → 未改动。 */
export function fileRewindNote(outcome, skippedLinks = 0) {
  if (outcome !== 'restored') return FILE_NOTE_UNTOUCHED;
  return FILE_NOTE_RESTORED + (skippedLinks > 0 ? fileRewindSkippedText(skippedLinks) : '');
}

const toSlash = (s) => s.replace(/\\/g, '/');
const isWinPath = (s) => /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\');
/**
 * file 在工作目录 cwd 之内时返回相对路径(保留 file 原来的分隔符),否则返回 null。/ 与 \ 都认作分隔符;
 * Windows 形态的路径(盘符或 \\ 开头)比较时不分大小写,其余区分。cwd 为空返回 null。
 */
export function relativeInCwd(file, cwd) {
  const f = typeof file === 'string' ? file : '';
  let c = typeof cwd === 'string' ? cwd : '';
  if (!f || !c) return null;
  const trimmed = c.replace(/[\\/]+$/, '');
  if (!trimmed) { const rest = f.replace(/^[\\/]+/, ''); return /^[\\/]/.test(f) && rest ? rest : null; } // cwd 是根目录
  c = trimmed;
  const win = isWinPath(c) || isWinPath(f);
  const norm = (s) => (win ? toSlash(s).toLowerCase() : toSlash(s));
  if (f.length <= c.length + 1 || norm(f.slice(0, c.length)) !== norm(c)) return null;
  const sepCh = f.charAt(c.length);
  if (sepCh !== '/' && sepCh !== '\\') return null;
  return f.slice(c.length + 1) || null;
}

const listSection = (items) => {
  const shown = items.slice(0, FILE_REWIND_LIST_MAX).map((p) => `· ${p}`);
  if (items.length > FILE_REWIND_LIST_MAX) shown.push(`· 另有 ${items.length - FILE_REWIND_LIST_MAX} 个`);
  return shown;
};

/**
 * 文件还原确认框的文字与按钮(接口 3.1.2;3.1.3 的没有备份;3.1.4 的 409 FILE_REWIND_CHANGED 再确认)。
 *   kind:'both' | 'edit' | 'files' | 'checkpoint';files:预演给的绝对路径清单;cwd:会话工作目录(工作区内写相对路径,
 *   工作区外的单列一段写绝对路径;cwd 为空时一律写绝对路径、不单列);running:本窗格这个会话有回合在跑;
 *   label:回到检查点时这条提问的文字(压掉连续空白后取前 60 字,放在标题下一行);
 *   missing:预演 canRewind:false,或预演回 404 MESSAGE_NOT_FOUND;code:missing 时的原因 —— 'MESSAGE_NOT_FOUND' 用「这条消息没有
 *   单独的文件备份…」那一句(3.1.3 测试锁定后补定的一条),其余用「这一轮没有文件备份…」;changed:409 FILE_REWIND_CHANGED 之后按新清单
 *   再确认(只用清单与恒有的提示行)。
 *   firstPrompt(r246):目标是会话第一条提问(回退后会新建会话)。种类不是 files 时在标题(回到检查点时是标题与提问文字)之后
 *   加一行说明,没有备份的那种同样加;changed 再确认不加。
 * 返回 { message(按行用 \n 连接), confirmText, cancelText, alert }。alert 为 true 时只是提示(只还原文件没有备份),不需要确认。
 */
export function fileRewindConfirmText({ kind = 'both', files = [], cwd = '', running = false, label = '', missing = false, code = null, changed = false, firstPrompt = false } = {}) {
  const k = Object.prototype.hasOwnProperty.call(FILE_REWIND_TITLES, kind) ? kind : 'both';
  if (missing && !changed) {
    const reason = code === 'MESSAGE_NOT_FOUND' ? FILE_MESSAGE_NOT_FOUND_REASON : FILE_CHECKPOINT_MISSING_REASON;
    if (k === 'files') return { message: `${reason}，无法还原文件。`, confirmText: '确定', cancelText: FILE_REWIND_CANCEL_TEXT, alert: true };
    const lines = [`${reason}，只能回退对话，工作区文件不会改动。`];
    if (firstPrompt) lines.push(FIRST_PROMPT_CONFIRM_LINE);
    if (running) lines.push(FILE_REWIND_RUNNING_LINE);
    return { message: lines.join('\n'), confirmText: FILE_REWIND_CONVERSATION_ONLY_TEXT, cancelText: FILE_REWIND_CANCEL_TEXT, alert: false };
  }
  const list = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f) : [];
  const lines = [];
  if (changed) lines.push(FILE_REWIND_CHANGED_ASK);
  else {
    lines.push(FILE_REWIND_TITLES[k]);
    if (k === 'checkpoint') {
      const head = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (head) lines.push(head);
    }
    if (firstPrompt && k !== 'files') lines.push(FIRST_PROMPT_CONFIRM_LINE);
  }
  if (list.length) {
    const inside = [];
    const outside = [];
    for (const f of list) {
      if (!cwd) { inside.push(f); continue; }
      const rel = relativeInCwd(f, cwd);
      if (rel !== null) inside.push(rel); else outside.push(f);
    }
    lines.push(`会被还原的文件（${list.length} 个）：`, ...listSection(inside));
    if (outside.length) lines.push(FILE_REWIND_OUTSIDE_HEAD, ...listSection(outside));
  } else {
    lines.push(FILE_REWIND_NO_FILES);
  }
  if (k === 'checkpoint' && !changed) lines.push(FILE_REWIND_CHECKPOINT_LINE);
  lines.push(FILE_REWIND_NOTE_BASH);
  if (running && !changed) lines.push(FILE_REWIND_RUNNING_LINE);
  return {
    message: lines.join('\n'),
    confirmText: changed ? FILE_REWIND_CHANGED_CONFIRM_TEXT : FILE_REWIND_CONFIRM_TEXTS[k],
    cancelText: changed ? FILE_REWIND_CHANGED_CANCEL_TEXT : FILE_REWIND_CANCEL_TEXT,
    alert: false,
  };
}

// ── r228:文件改动面板每条改动的「恢复」(接口 3.1.6)───────────────────────────────────────────────────
// Bash 改的文件不发请求,直接提示;其余先确认,确认后先走 git(POST /api/file/revert)。git 不成时:主对话的改动按这一轮的
// 原生备份单独恢复(POST /api/sessions/:sessionId/restore-file,接口 3.2.3);子代理改的文件命令行没有为它保存备份,只提示、
// 不调单文件恢复(测试锁定后补定:子代理改的文件保留 git 这条路)。文字照接口文件原文(全角标点)。
export const FILE_RESTORE_BLOCKED = '无法单独恢复：这个文件是命令行（Bash）或子代理改的，命令行没有为它保存备份。';
export const FILE_RESTORE_NO_BACKUP = '恢复失败：这一轮没有这个文件的备份（开启原生快照之前的回合，或备份已被清理），无法单独恢复';
export const FILE_RESTORE_GIT_HEAD = '已恢复到 git HEAD';
export const FILE_RESTORE_ACTION_TEXTS = Object.freeze({
  restored: '已恢复到这一轮之前',
  deleted: '已删除（这一轮新建的文件）',
  'already-absent': '已恢复到这一轮之前（文件本来就不存在）',
  unchanged: '已是这一轮之前的内容，没有改动',
});
export const fileRestoreFailedText = (error) => `恢复失败：${error}`;
/** 这条改动能否点恢复:Bash 条目(含子代理的 Bash)→ 返回提示句(不确认、不发请求);其余(含子代理改的文件)返回 null。 */
export function fileRestoreBlockedText(change) {
  return change && change.type === 'bash' ? FILE_RESTORE_BLOCKED : null;
}
/**
 * 恢复前的确认框文字(按行用 \n 连接;危险样式,按钮用 confirmDialog 默认的「确定」「取消」)。change 是这条改动:带 subagent
 * (子代理改的)时第四行写它没有备份、无法单独恢复;其余(不传也一样)写恢复到这一轮之前。
 */
export function fileRestoreConfirmText(file, change = null) {
  const notInGit = change && change.subagent
    ? '· 不归 git 管：这个文件是子代理改的，命令行没有为它保存备份，无法单独恢复'
    : '· 不归 git 管：恢复到这一轮之前，这一轮新建的文件会被删除';
  return ['恢复这个文件？', String(file ?? ''), '· 归 git 管：恢复到最近一次提交，丢失全部未提交修改', notInGit].join('\n');
}
/**
 * git 那一步(POST /api/file/revert)之后怎么走。gitOk:git 应答成功。返回
 *   { flash: '已恢复到 git HEAD' } —— git 已恢复;
 *   { alert: FILE_RESTORE_BLOCKED } —— 子代理改的文件 git 没有恢复(其余结果,含请求没发出去):命令行没有为它保存备份,不调单文件恢复;
 *   { native: true } —— 主对话的改动接着按这一轮的原生备份单独恢复(3.2.3;条目没有 messageUuid 时由调用处直接提示)。
 */
export function fileRestoreAfterGit(change, gitOk) {
  if (gitOk) return { flash: FILE_RESTORE_GIT_HEAD };
  if (change && change.subagent) return { alert: FILE_RESTORE_BLOCKED };
  return { native: true };
}
/**
 * 单文件恢复(3.2.3)的应答 → 显示哪一句。res = { status, body };请求没发出去时传 { status: 0, body: {} }。
 * 200 且 ok:true、action 是约定的四种之一 → { flash: 闪字 };其余 → { alert: 「恢复失败：<error>」 }(error 用应答原文,
 * 没有时写 HTTP 状态,状态也没有时写「请求没有发出去」)。
 */
export function fileRestoreResult(res) {
  const status = Number(res?.status) || 0;
  const body = res?.body && typeof res.body === 'object' ? res.body : {};
  if (status === 200 && body.ok === true && Object.prototype.hasOwnProperty.call(FILE_RESTORE_ACTION_TEXTS, body.action)) {
    return { flash: FILE_RESTORE_ACTION_TEXTS[body.action] };
  }
  const e = typeof body.error === 'string' ? body.error.trim() : '';
  return { alert: fileRestoreFailedText(e || (status ? `请求失败（HTTP ${status}）` : '请求没有发出去')) };
}

/**
 * 在系统文件管理器中定位备份副本(只读,无副作用)。
 * 路径由服务端按 backupRef 取,客户端不传路径;失败返回 {status, body},由调用点显示。
 */
export async function revealHistoryBackup(sessionId, backupRef) {
  return postJson(`/api/sessions/${encodeURIComponent(sessionId)}/backups/${encodeURIComponent(backupRef)}/reveal`, {});
}
