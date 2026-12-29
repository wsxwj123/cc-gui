// r223(接口 3.1–3.4、3.11):回合进行中把输入框排着的消息交给命令行自带的消息队列 —— 交付、撤回、并入(⚡)、核对四个处理函数。
// 进程表、推入函数、账本、登记读取、会话文件定位、当前时刻全部由 deps 传入(单测注入假对象);routes/chat.js 组装 deps,
// 挂在与 /api/chat/steer 同一个路由器上(与其他 /api 路由同一套来源校验与鉴权)。本文件不导入 chat.js,免得循环导入。
// 应答体的键序一律 ok、code、error,文案以接口为准;chat.js 的推入函数与 POST /api/chat 的 409 共用这里的文案表。
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { MESSAGE_UUID_RE } from '../utils/message-anchor.js';

// 接口 3.0:会话编号 SID(只由点组成的值不合格)。交付编号 MSG_UUID 用 message-anchor 的同一条正则。
const SESSION_ID_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,128}$/;
const MAX_UUIDS = 64;
const MAX_CWD_LENGTH = 4096;
// 接口 3.0「会话安静」第 ③ 条:会话文件最后修改时刻距今不少于这么久。
const QUIET_AFTER_WRITE_MS = 10000;

const ERROR_TEXT = {
  'queue-id-conflict': '排队编号冲突',
  'no-active-turn': '当前没有在运行的回合',
  'internal-turn': '当前回合是跨会话自动处理，消息留在本地排队',
  'native-queue-unsupported': '当前命令行版本不支持排队交付，消息留在本地排队',
  'queue-acceptance-unknown': '排队结果无法确认',
  'queue-withdraw-failed': '撤回结果无法确认',
  'queue-item-started': '这条消息命令行已经开始处理',
  'queue-withdraw-unconfirmed': '没能确认撤回结果，消息仍在命令行队列中',
  'queue-item-unknown': '服务端没有这条消息的交付记录',
  'queue-status-failed': '读取会话记录失败',
  'queued-turn-running': '命令行正在处理排队的消息，这条消息留在队列中',
};

/** 接口里各错误代码的应答体 { ok:false, code, error }。 */
export function queueErrorBody(code) {
  return { ok: false, code, error: ERROR_TEXT[code] };
}
const invalidBody = (error) => ({ ok: false, code: 'invalid-queue-request', error });

// 第二批第 19 条:回合进行中交给命令行的正文(3.1 排队交付、3.3 ⚡ 并入、/api/chat/steer)与 POST /api/chat 同一个请求体上限(8MiB),
// server/index.js 据此选解析器、超限回 413 request-too-large。按 Express 路由的匹配口径认路径(不分大小写、末尾斜杠可有可无、
// 不看查询串),换个写法也落不到 25mb 的全局解析器上。撤回与核对的请求体只有编号,不在此列。
const CHAT_BODY_LIMITED_PATHS = new Set(['/api/chat/queue', '/api/chat/queue/promote', '/api/chat/steer']);
// 路径按 Express 的默认匹配归一(不分大小写、末尾斜杠可有可无),并去掉查询串;不是字符串 → null。
const normalizedApiPath = (urlPath) => (typeof urlPath === 'string' ? urlPath.split('?')[0].toLowerCase().replace(/\/+$/, '') : null);
export function isQueueBodyPath(urlPath) {
  const p = normalizedApiPath(urlPath);
  return p !== null && CHAT_BODY_LIMITED_PATHS.has(p);
}
// r223 第三批第 29 条:同样进 POST /api/chat 处理函数的写法(大小写不同、末尾带斜杠、带查询串)都按 /api/chat 认 ——
// index.js 选 8MiB 解析器与回超限应答时用,路径判断与上面排队交付的相同。
export function isChatBodyPath(urlPath) {
  return normalizedApiPath(urlPath) === '/api/chat';
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isSessionId = (v) => typeof v === 'string' && SESSION_ID_RE.test(v);
const isMsgUuid = (v) => typeof v === 'string' && MESSAGE_UUID_RE.test(v);
const isContent = (v) => typeof v === 'string' && v.trim() !== '';
// 与 /api/chat 同口径的可选思考强度白名单;省略、空串或非白名单值按无效忽略。
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const optionalEffortOf = (v) => (typeof v === 'string' && VALID_EFFORTS.has(v) ? v : null);
// 1 到 64 个 MSG_UUID(个数按请求原样算),合格时返回去重后的列表(保持先后),否则 null。
const uuidListOf = (v) => (Array.isArray(v) && v.length >= 1 && v.length <= MAX_UUIDS && v.every(isMsgUuid) ? [...new Set(v)] : null);
const isThenable = (v) => !!v && typeof v.then === 'function';

function queueRequestOf(body) {
  if (!isPlainObject(body) || !isSessionId(body.sessionId) || !isMsgUuid(body.uuid) || !isContent(body.content)) return null;
  const effort = optionalEffortOf(body.effort);
  return effort ? { sessionId: body.sessionId, uuid: body.uuid, content: body.content, effort } : { sessionId: body.sessionId, uuid: body.uuid, content: body.content };
}
function withdrawRequestOf(body) {
  if (!isPlainObject(body) || !isSessionId(body.sessionId)) return null;
  const uuids = uuidListOf(body.uuids);
  return uuids ? { sessionId: body.sessionId, uuids } : null;
}
function promoteRequestOf(body) {
  const base = queueRequestOf(body);
  if (!base || !isMsgUuid(body.newUuid) || body.newUuid === body.uuid) return null;
  return { ...base, newUuid: body.newUuid };
}
function statusRequestOf(body) {
  if (!isPlainObject(body) || !isSessionId(body.sessionId)) return null;
  const { cwd, since } = body;
  // 工作区绝对路径,1 到 4096 个字符;含 NUL 的路径拿去取真实路径、打开文件只会抛错,按参数不合格拒掉。
  if (typeof cwd !== 'string' || !cwd.length || cwd.length > MAX_CWD_LENGTH || !isAbsolute(cwd) || cwd.includes(String.fromCharCode(0))) return null;
  if (!Number.isSafeInteger(since) || since < 0) return null;
  const uuids = uuidListOf(body.uuids);
  return uuids ? { sessionId: body.sessionId, cwd, since, uuids } : null;
}

// 撤回结果按请求的先后归进四个数组,每个编号恰好出现一次(账本没归类的算 unknown)。
const WITHDRAW_KINDS = ['beforeHandoff', 'cancelled', 'started', 'unknown'];
function classifyWithdraw(uuids, out) {
  const sets = WITHDRAW_KINDS.map((k) => new Set(Array.isArray(out?.[k]) ? out[k] : []));
  const result = { beforeHandoff: [], cancelled: [], started: [], unknown: [] };
  for (const uuid of uuids) {
    const at = sets.findIndex((s) => s.has(uuid));
    result[WITHDRAW_KINDS[at < 0 ? 3 : at]].push(uuid);
  }
  return result;
}

// 异常兜底:还没发出应答才回 500(连应答都写不出时没有别的可做)。
function sendFailure(res, code) {
  if (res.headersSent) return;
  try { res.status(500).json(queueErrorBody(code)); } catch { /* 连接已断 */ }
}

/**
 * 四个处理函数 { queue, withdraw, promote, status },各为 (req, res) => Promise。
 * deps:
 *   procs              进程表(Map:进程号 → 进程状态对象,读 sessionId、pumpEnded、idle、cliPid)
 *   pushToBusySlot     (procs, request, { priority }) → { status, body }(同步;接口 3.1 第 1–5 步)
 *   ledger             { withdrawUuids, sessionHandoffs, handoffStateOf, handoffVerdictOf, isMessageWithdrawn, pendingHandoffs }
 *   liveRegistration   (sessionId, { ownPids }) → Promise<'live'|'unverified'|'none'>(命令行配置目录由调用方绑好;
 *                      ownPids = 本后端为这个会话起的、空闲的命令行进程号,它们的登记不算)
 *   sessionFileOf      (sessionId, cwd) → Promise<会话文件路径>(按命令行的目录名规则,与读历史同一个根目录)
 *   scanQueueEvidence  (filePath, uuids, { since }) → Promise<{ exists, processed:Set, cancelled:Set }>
 *   now                () → 毫秒
 *   prepareContent     可选,(content, { body, sessionId }) → { content, imageAttachFields } 或它的 Promise:
 *                      照 /api/chat/steer 读图组装(读图失败时由它退回原文);不给时按原文推入、不带 imageAttach。
 *   applyEffort        可选,(sessionId, effort) → void | Promise:推入前热切在跑进程的思考强度,失败只打警告不阻断推入。
 */
export function createQueueHandlers(deps) {
  const { procs, pushToBusySlot, ledger, liveRegistration, sessionFileOf, scanQueueEvidence } = deps;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const prepareContent = typeof deps.prepareContent === 'function' ? deps.prepareContent : null;
  const applyEffort = typeof deps.applyEffort === 'function' ? deps.applyEffort : null;
  const beforePushSlot = typeof deps.beforePushSlot === 'function' ? deps.beforePushSlot : null;

  // 与 findBusySlot 同口径的只读查找,用于热切前预检,绝不在拒收/重号前篡改在跑进程的思考强度。
  function findBusySlotInProcs(sessionId) {
    if (!procs || !sessionId) return null;
    for (const s of procs.values()) {
      if (!s || s.sessionId !== sessionId) continue;
      if (s.idle || s.closing || s.pumpEnded || s.exitCode !== null) continue;
      if (!s.input) continue;
      return s;
    }
    return null;
  }

  function canPrecheckEffort(request, { priority }) {
    const uuid = priority === 'later' ? request.uuid : request.newUuid;
    if (ledger.isMessageWithdrawn(uuid) || ledger.handoffStateOf(uuid).known) return false;
    const slot = findBusySlotInProcs(request.sessionId);
    if (!slot) return false;
    if (priority === 'later') {
      if (slot.cliInitSeen === true
        && !(Array.isArray(slot.cliCapabilities) && slot.cliCapabilities.includes('msg_lifecycle_v1'))) {
        return false;
      }
      if (slot.internalTurn) return false;
    }
    return true;
  }

  // 非 async:无变化或无需等待时同步返回 null,不引入多余微任务让出。
  function startApplyEffort(sessionId, effort) {
    if (!effort || !applyEffort) return null;
    try {
      const r = applyEffort(sessionId, effort);
      if (!isThenable(r)) return null;
      return r.catch((err) => {
        console.warn(`[queue] 推入前热切思考强度失败(${effort}):`, err?.message || err);
      });
    } catch (err) {
      console.warn(`[queue] 推入前热切思考强度失败(${effort}):`, err?.message || err);
      return null;
    }
  }

  // 读图在判断之前完成(接口 3.1);不读图时 prepareContent 同步返回,这里不多一个让出点。
  const contentOf = (request, body) => (prepareContent
    ? prepareContent(request.content, { body, sessionId: request.sessionId })
    : { content: request.content, imageAttachFields: {} });
  const prepared = (p) => ({ pushContent: p?.content ?? null, imageAttachFields: (p && p.imageAttachFields) || {} });

  // 接口 3.1:回合进行中交付一条排队消息(priority:'later')。
  async function queue(req, res) {
    try {
      const request = queueRequestOf(req.body);
      if (!request) return res.status(400).json(invalidBody('排队请求参数无效'));
      if (beforePushSlot) {
        const preSlot = findBusySlotInProcs(request.sessionId);
        if (preSlot) {
          const check = beforePushSlot(req, res, preSlot);
          if ((isThenable(check) ? await check : check) === false) return;
        }
      }
      const ready = contentOf(request, req.body);
      const { pushContent, imageAttachFields } = prepared(isThenable(ready) ? await ready : ready);
      if (request.effort && applyEffort && canPrecheckEffort(request, { priority: 'later' })) {
        const switching = startApplyEffort(request.sessionId, request.effort);
        if (switching) await switching;
      }
      if (beforePushSlot) {
        const finalSlot = findBusySlotInProcs(request.sessionId);
        if (finalSlot) {
          const check = beforePushSlot(req, res, finalSlot);
          if ((isThenable(check) ? await check : check) === false) return;
        }
      }
      const result = pushToBusySlot(procs, { ...request, pushContent: pushContent ?? request.content }, { priority: 'later' });
      res.status(result.status).json(result.status === 200 ? { ...result.body, ...imageAttachFields } : result.body);
    } catch {
      console.warn('[queue] 交付处理异常,回结果不明');
      sendFailure(res, 'queue-acceptance-unknown');
    }
  }

  // 接口 3.2:撤回已交付的排队消息(账本 withdrawUuids:各编号并行等终态,整体最多 1500 毫秒)。
  async function withdraw(req, res) {
    try {
      const request = withdrawRequestOf(req.body);
      if (!request) return res.status(400).json(invalidBody('撤回请求参数无效'));
      const out = await ledger.withdrawUuids(request.sessionId, request.uuids);
      res.json({ ok: true, ...classifyWithdraw(request.uuids, out) });
    } catch {
      console.warn('[queue] 撤回处理异常');
      sendFailure(res, 'queue-withdraw-failed');
    }
  }

  // 接口 3.3:把已交付的排队消息改为并入当前轮(⚡)。先撤回旧编号,确认撤回成功才用新编号、不带优先级推入。
  async function promote(req, res) {
    try {
      const request = promoteRequestOf(req.body);
      if (!request) return res.status(400).json(invalidBody('并入请求参数无效'));
      if (beforePushSlot) {
        const preSlot = findBusySlotInProcs(request.sessionId);
        if (preSlot) {
          const check = beforePushSlot(req, res, preSlot);
          if ((isThenable(check) ? await check : check) === false) return;
        }
      }
      const ready = contentOf(request, req.body);
      const { pushContent, imageAttachFields } = prepared(isThenable(ready) ? await ready : ready);
      // ⓪ 新编号已登记撤回或账本里已有 → 冲突;旧编号不撤回(从这里到撤回请求发出没有让出点)。
      if (ledger.isMessageWithdrawn(request.newUuid) || ledger.handoffStateOf(request.newUuid).known) {
        return res.status(409).json(queueErrorBody('queue-id-conflict'));
      }
      // ① 撤回旧编号。账本里没有它时 withdrawUuids 已就地登记撤回(beforeHandoff)。
      const out = classifyWithdraw([request.uuid], await ledger.withdrawUuids(request.sessionId, [request.uuid]));
      if (out.started.length) return res.status(409).json(queueErrorBody('queue-item-started'));
      if (out.beforeHandoff.length) return res.status(409).json(queueErrorBody('queue-item-unknown'));
      if (!out.cancelled.length) return res.status(409).json(queueErrorBody('queue-withdraw-unconfirmed'));
      // ② 新编号按 /api/chat/steer 的推入规则(不带 priority)推给同一会话在跑的回合;不成时旧编号已撤回,应答照推入结果。
      if (request.effort && applyEffort && canPrecheckEffort(request, { priority: null })) {
        const switching = startApplyEffort(request.sessionId, request.effort);
        if (switching) await switching;
      }
      if (beforePushSlot) {
        const finalSlot = findBusySlotInProcs(request.sessionId);
        if (finalSlot) {
          const check = beforePushSlot(req, res, finalSlot);
          if ((isThenable(check) ? await check : check) === false) return;
        }
      }
      const result = pushToBusySlot(procs, {
        sessionId: request.sessionId, uuid: request.newUuid, content: request.content, pushContent: pushContent ?? request.content,
      }, { priority: null });
      if (result.status !== 200) return res.status(result.status).json(result.body);
      res.json({ ok: true, promoted: true, uuid: request.newUuid, pid: result.body.pid, ...imageAttachFields });
    } catch {
      console.warn('[queue] 并入处理异常,回结果不明');
      sendFailure(res, 'queue-acceptance-unknown');
    }
  }

  // 接口 3.4 账本这一层的结论;返回 null = 要按会话文件判。waiting = 这个会话还在等终态的编号(无终态、所在进程泵没结束)。
  function ledgerVerdict(uuid, mine, waiting) {
    const rec = mine.get(uuid);
    if (rec) {
      if (rec.states.includes('completed')) return 'completed';
      if (rec.states.includes('started')) return 'started';
      // 生命周期 cancelled 还没到、cancelAsyncMessage 已返回 true 的那一小段,states 看不出,另看账本的结论。
      if (rec.states.includes('cancelled') || ledger.handoffVerdictOf(uuid) === 'cancelled') return 'cancelled';
      // 第三批第 27 条:init 之前交给旧版命令行的 later 编号不会有终态,waiting 里没有它们(excludeNoLifecycle),进程活着也不判
      // queued,按会话文件判(否则常驻进程活多久,页面就在「排队中」与「待核对」之间来回多久)。
      return rec.slotAlive && waiting.has(uuid) ? 'queued' : null;
    }
    if (ledger.handoffStateOf(uuid).known) return 'absent'; // 账本记录属于别的会话:不查会话文件
    if (ledger.isMessageWithdrawn(uuid)) return 'cancelled';
    return null;
  }

  // 接口 3.0「会话安静」:返回第一个不满足的条件,都满足时 null。
  // 第二批第 18 条:本后端的进程只在跑回合(非空闲;结果之后等输入预测 / 子代理收尾的那段 idle 仍为 false,也算)或持有无终态
  // 交付编号(不论优先级)时算 'backend'。只剩空闲的常驻进程时不算 —— 否则会话有常驻进程就永远不安静,核对放回的条目卡在队列里;
  // 它在命令行登记里的那一份按进程号(起进程时开发包报的 cliPid)认出是自己起的,也不当作 'cli'。没记下进程号的照常算登记。
  // 第三批第 27 条:init 之前交给旧版命令行的 later 编号不会有终态,不算「持有无终态交付编号」(excludeNoLifecycle)。
  async function busyByOf(sessionId, file) {
    const ownPids = [];
    for (const [procId, s] of procs) {
      if (!s || s.sessionId !== sessionId || s.pumpEnded) continue;
      if (!s.idle || ledger.pendingHandoffs({ procId, excludeNoLifecycle: true }).length > 0) return 'backend';
      if (Number.isSafeInteger(s.cliPid) && s.cliPid > 0) ownPids.push(s.cliPid);
    }
    const reg = await liveRegistration(sessionId, { ownPids });
    if (reg === 'live') return 'cli';
    if (reg === 'unverified') return 'cli-unverified';
    let mtimeMs = null;
    try {
      mtimeMs = (await stat(file)).mtimeMs;
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e; // 文件不存在视为满足
    }
    if (mtimeMs !== null && now() - mtimeMs < QUIET_AFTER_WRITE_MS) return 'recent-write';
    return null;
  }

  // 接口 3.4:核对一组交付编号。只读:不撤回、不登记、不写任何文件。
  async function status(req, res) {
    try {
      const request = statusRequestOf(req.body);
      if (!request) return res.status(400).json(invalidBody('核对请求参数无效'));
      const { sessionId, cwd, since, uuids } = request;
      const mine = new Map(ledger.sessionHandoffs(sessionId).map((r) => [r.uuid, r]));
      const waiting = new Set(ledger.pendingHandoffs({ sessionId, excludeNoLifecycle: true }));
      const verdicts = new Map();
      const byFile = [];
      for (const uuid of uuids) {
        const v = ledgerVerdict(uuid, mine, waiting);
        if (v) verdicts.set(uuid, v);
        else byFile.push(uuid);
      }
      // 只按 cwd 得出的这一个文件判,找不到 → unknown(不放行,也不去别的目录找)。
      const file = await sessionFileOf(sessionId, cwd);
      if (byFile.length) {
        const ev = await scanQueueEvidence(file, byFile, { since });
        for (const uuid of byFile) {
          verdicts.set(uuid, !ev.exists ? 'unknown' : ev.processed.has(uuid) ? 'processed' : ev.cancelled.has(uuid) ? 'cancelled' : 'absent');
        }
      }
      const busyBy = await busyByOf(sessionId, file);
      res.json({ ok: true, items: uuids.map((uuid) => ({ uuid, verdict: verdicts.get(uuid) })), sessionQuiet: busyBy === null, busyBy });
    } catch {
      console.warn('[queue] 核对处理异常');
      sendFailure(res, 'queue-status-failed');
    }
  }

  return { queue, withdraw, promote, status };
}

/**
 * 接口 3.5 第 ① 步:后端收到结束信号时,对本后端每个持有无终态 later 编号的进程逐条原生撤回(cancelAsyncMessage),
 * 全部并行、整体最多 deadlineMs。只撤 later 编号(默认优先级的并入不撤);不中断在跑的回合、不关输入、不结束命令行进程
 * (撤回之后命令行把手上这一轮跑完,排着的不再处理,页面按核对放回再发)。没有这样的编号时立即完成。
 * deps:
 *   procs        进程表(Map:进程号 → 进程状态对象;键与交付账本的进程号相同)
 *   ledger       { pendingHandoffs, withdrawUuidsOfSlot }(交付账本同名导出)
 *   markClosing  可选,(uuids) → void:撤回之前登记这批编号,消息泵据此给它们的 cancelled 推送带 closing:true(接口 3.6)
 * 返回 Promise { cancelled, started, unknown }(编号个数),不会拒绝;写一行日志 [shutdown] queued released: …(不含消息内容)。
 */
export async function releaseQueuedForShutdown(deps, { deadlineMs = 1500 } = {}) {
  const counts = { cancelled: 0, started: 0, unknown: 0 };
  const waitMs = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : 0;
  const jobs = [];
  try {
    for (const procId of deps.procs.keys()) {
      const uuids = deps.ledger.pendingHandoffs({ procId, priority: 'later' });
      if (!uuids.length) continue;
      const fallback = { unknown: uuids };
      try { if (typeof deps.markClosing === 'function') deps.markClosing(uuids); } catch { /* 只影响推送带不带 closing */ }
      let job;
      try {
        job = Promise.resolve(deps.ledger.withdrawUuidsOfSlot(procId, uuids, { waitMs }));
      } catch {
        job = Promise.resolve(fallback);
      }
      jobs.push(job.catch(() => fallback));
    }
  } catch {
    console.warn('[shutdown] 列出排队编号失败,其余照常退出');
  }
  for (const out of await Promise.all(jobs)) {
    const n = (k) => (Array.isArray(out?.[k]) ? out[k].length : 0);
    counts.cancelled += n('cancelled');
    counts.started += n('started');
    counts.unknown += n('unknown') + n('beforeHandoff'); // beforeHandoff 不会出现(编号都取自账本),出现就按没确认算
  }
  console.warn(`[shutdown] queued released: cancelled=${counts.cancelled} started=${counts.started} unknown=${counts.unknown}`);
  return counts;
}
