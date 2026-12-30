// r196:'bg-sending' = 后台排空已选中这条、请求在途(或已被服务端收下、等这一轮定论);与 ⚡ 的未定态一样挡住整条队列,
// 编辑、删除、⚡ 并入、↑ 召回、窗格排空都不碰它(见 backgroundDrain 方案 v2 第 2.6 节)。
const BARRIER_STATES = new Set(['unknown', 'accepted', 'needs-review', 'claiming', 'bg-sending']);

// r26-B5:队列/pin/owner 键的单一构造点。draft 键必须带 draftId——旧形态
// `draft-<projectHash>` 让同项目两个 draft 窗格共用一个队列(A 排队、B 的 drain 发出),
// 且 draft→真 sid 迁移会把共享队列整个并进先 init 的一方。新形态:
//   真会话 → sessionId;draft → `draft-<projectHash>-<draftId>`。
// draftId 缺失(理论上的旧版残留 draft)落到 '-none' 尾段:宁可键相异失败安全,
// 也绝不回到共享键。所有裸模板串一律改调本函数,杜绝口径再裂。
export function queueKeyFor(sel) {
  if (sel && sel.sessionId) return sel.sessionId;
  if (sel && sel.sideBranchDraft === true && sel.draftId) return `sb-draft:${sel.draftId}`;
  return `draft-${sel?.projectHash || 'none'}-${sel?.draftId || 'none'}`;
}

// r80(A1):Home(未选任何会话)时顶栏模型选择器的落点键 —— 「还没建出来的那条草稿」。
// 原来这里是 null,setModelFor(null, m) 走"只改内存 currentModel"分支、零落盘,于是
// 每次启动(RESTORE_LAST_ON_BOOT 默认 false ⇒ 必落 Home)选的模型刷新即回全局默认。
//
// 为什么不是 `draft-<hash>-<draftId>`:Home 的 draftId 要到用户点发送(App.jsx submit)
// 那一刻才由 newDraftId() 领,项目也可能在选模型之后再改 —— 选模型时这两段都还不存在。
// 用一个固定的「待发」键接住,再由 submit 把它交接到真 draft 键(migrateSessionKey,
// 搬完即删源键),交接后的链路与既有 draft 完全一致:
//     HOME_DRAFT_KEY --submit--> draft-<hash>-<draftId> --init--> 真 sessionId
// 删源键这一步顺带满足"新会话不继承上一次 Home 的选择":每次 Home 选择恰好被消费一次。
// 形态保持 `draft-` 前缀:syncableKey 据此不把它推给服务端(与既有 draft 键同语义);
// 它永远不进 messageQueue,故不参与孤儿队列回收。
export const HOME_DRAFT_KEY = 'draft-home-pending';

// r203:「往输入框塞内容」的入口(截图快捷键、文件浏览器「添加到上下文」、预览报错「发给 AI」)
// 共用的目标键,入参是状态库状态。只看聚焦窗格:有会话(含草稿)→ 该会话的键;聚焦窗格为空
// (新会话首页)→ HOME_DRAFT_KEY,由首页输入框接收。不退回 selectedSession:它是最左一格的
// 镜像,分屏聚焦空窗格时退回会把内容塞进最左一格(与 r202 顶栏同一口径)。
export function focusedComposerKey(state) {
  const pane = state?.paneSessions?.[state?.activeTabIndex || 0];
  return pane ? queueKeyFor(pane) : HOME_DRAFT_KEY;
}

// draft 队列键判定与 projectHash 段解析(孤儿回收按项目过滤用)。
// draftId 形态恒为 `d<ts>-<seq>`(App.jsx newDraftId),据此从新形态键里剥出 hash;
// 剥不掉的按旧形态 `draft-<hash>` 整段当 hash(旧键只会进孤儿表,归属不再猜测)。
export function isDraftQueueKey(key) {
  return typeof key === 'string' && (key.startsWith('draft-') || key.startsWith('sb-draft:'));
}
export function draftQueueProjectHash(key) {
  if (!isDraftQueueKey(key)) return null;
  const rest = key.slice('draft-'.length);
  const m = rest.match(/^(.*)-d\d+-\d+$/);
  return (m ? m[1] : rest) || 'none';
}

export function createQueueId(prefix = 'queue') {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid || `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export function isSteerBarrier(item) {
  return !!(item && (BARRIER_STATES.has(item.steerState) || item.attemptWasAmbiguous));
}

// r316: 自动模式事后拦截卡放行后的自动续跑排队条目（text 允许为空，靠 opts.autoContinueDenialId 走 POST /api/chat 核销）。
export function isAutoContinueItem(item) {
  return typeof item?.opts?.autoContinueDenialId === 'string' && item.opts.autoContinueDenialId.trim().length > 0;
}

// ── r223:命令行自带消息队列(接口 3.9 / 3.10)──────────────────────────────────────────
// 交付编号格式(接口 3.0 MSG_UUID)。一个编号只交付一次,条目转回本地待发后再交付必须换新编号。
export const MSG_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isMsgUuid = (v) => typeof v === 'string' && MSG_UUID_RE.test(v);

// 已交付 = 带 delivery(命令行一侧排着或在途);没有 delivery 的是本地待发。
export function isDelivered(item) {
  return !!(item && item.delivery && typeof item.delivery === 'object' && typeof item.delivery.uuid === 'string');
}

// 已交付且结果未定(交付 / 撤回请求在途,或待核对):排队栏操作与 ⚡ 都挡住,交付器不越过它。
const DELIVERY_BARRIER_STATES = new Set(['sending', 'withdrawing', 'reconcile']);
export function isDeliveryBarrier(item) {
  return isDelivered(item) && DELIVERY_BARRIER_STATES.has(item.delivery.state);
}

// r223 T0:留在本地排队(由窗格 / 后台排空经 POST /api/chat 发出)、不交给命令行的命令。出处(client/src/App.jsx handleSend):
//   ① 发送路径依赖:`const isCompact = /^\/compact\b/.test(String(prompt || '').trim());`、
//      `const isClear = /^\/clear\b/.test(String(prompt || '').trim());`(约 5708–5709 行)——/compact 的请求体去掉模型的 [1m]
//      (utils/chatRequest.js `isCompact ? String(model || '').replace(/\[1m\]/i, '') : model`)、显示「正在压缩上下文…」、
//      不计用量与花费;/clear 把命令行的 "(no content)" 当空串;两者空结果时 /clear 补「✅ 会话已清空」提示(/compact 的完成提示并入压缩分隔线)。交给命令行
//      合批时这些都不会发生。写法与 handleSend 一致(区分大小写、先去首尾空白)。
//   ② 入队前已拦截(约 5547–5583 行 `cmd === '/remote-control' || cmd === '/rc' || cmd === 'remote-control'`、
//      `cmd === '/btw' || cmd.startsWith('/btw ')`,cmd 为去空白后转小写):正常不会进队列;万一在队列里(旧条目),
//      留本地由窗格经 handleSend 处理,交给命令行只会得到「isn't available in this environment」。
// /goal 只在发出时多画一条乐观目标条(parseGoalCommand),命令行照常处理,记录到达后目标条照旧从历史显示,所以交给命令行。
const LOCAL_ONLY_SLASH_RE = /^\/(?:compact|clear|btw|side|remote-control|rc)(?:$|\s)/i;
const LOCAL_ONLY_BARE_RC_RE = /^remote-control(?:$|\s)/i;
export function isLocalOnlyCommand(text) {
  const t = String(text || '').trim();
  return LOCAL_ONLY_SLASH_RE.test(t) || LOCAL_ONLY_BARE_RC_RE.test(t);
}

// r361a: 运行中按 Enter / Cmd(Ctrl)+Enter 的发送动作决策（纯函数，覆盖默认方式、例外保护与无活跃回合安全回落排队）。
export function resolveBusyEnterAction({
  isStreaming = false,
  busySendMode = 'queue',
  modKey = false,
  editingResend = false,
  text = '',
  canSteer = true,
} = {}) {
  if (!isStreaming || editingResend || isLocalOnlyCommand(text)) {
    return { steer: false, fallbackToQueue: false };
  }
  const wantSteer = busySendMode === 'steer' ? !modKey : !!modKey;
  if (wantSteer && !modKey && !canSteer) {
    return { steer: false, fallbackToQueue: true };
  }
  return { steer: wantSteer, fallbackToQueue: false };
}

// 可交给命令行的条目种类:排除隐藏续跑(hidden / hiddenUserMessage,含取回占位槽)、跨会话「处理」(opts.xsProcess)、
// r316 自动续跑票据条目(必须走 POST /api/chat 消费 denialId)、上面的留本地命令,以及空文字(交付接口对空内容回 400)。
export function isDeliverableKind(item) {
  if (isAutoContinueItem(item)) return false;
  if (!item || typeof item.text !== 'string' || !item.text.trim()) return false;
  if (item.hidden || item.claimDraft || item.opts?.hiddenUserMessage || item.opts?.xsProcess) return false;
  return !isLocalOnlyCommand(item.text);
}

// 交付器下一条要交的条目(接口 3.9.2):队列里有 sending / withdrawing 时不交;从队首起跳过 kept 与 queued、steering;
// 遇到的第一条是本地待发、可交付类、不是复核态 → 它;遇到不可交付类、复核态或 reconcile 即停,不越过(严格先进先出)。
export function firstDeliverableIndex(list) {
  if (!Array.isArray(list)) return -1;
  if (list.some((it) => isDelivered(it) && (it.delivery.state === 'sending' || it.delivery.state === 'withdrawing'))) return -1;
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (it?.steerState === 'kept') continue;
    if (isDelivered(it)) {
      if (it.delivery.state === 'queued' || it.delivery.state === 'steering') continue;
      return -1;
    }
    return isDeliverableKind(it) && !isSteerBarrier(it) ? i : -1;
  }
  return -1;
}

// 存储顺序即显示顺序(接口 3.9.3):mode:'now' 的已交付条目在最前,其后其余已交付条目,再后本地待发;各组内保持原相对顺序
// (所以改成 now 的条目落在 now 组末尾,转回本地待发的落在本地组里原来的相对位置)。没变化时原样返回同一个数组。
export function orderQueue(list) {
  if (!Array.isArray(list)) return [];
  const now = [];
  const later = [];
  const local = [];
  for (const it of list) {
    if (!isDelivered(it)) local.push(it);
    else if (it.delivery.mode === 'now') now.push(it);
    else later.push(it);
  }
  const out = [...now, ...later, ...local];
  return out.every((it, i) => it === list[i]) ? list : out;
}

// 已交付条目转回本地待发(next 不带 delivery)时放在哪:从原位置取出,插到第一个入队时刻(queuedAt)比它晚的本地待发条目之前
// (没有就放最后),再交给 orderQueue。只按 orderQueue 的稳定分组,几条先后被取消(回退清排队、切设置并行撤回)时会被依次挪到
// 本地组末尾、先后颠倒;按入队时刻插回才保持用户发出的先后。
export function placeLocal(list, index, next) {
  const rest = [...list.slice(0, index), ...list.slice(index + 1)];
  const key = Number(next?.queuedAt) || 0;
  const at = rest.findIndex((it) => !isDelivered(it) && (Number(it?.queuedAt) || 0) > key);
  return at < 0 ? [...rest, next] : [...rest.slice(0, at), next, ...rest.slice(at)];
}

// ①'kept' = 用户显式决定"保留不发"：已 resolved，非 barrier；drain/steer 都跳过它
// （不自动发送），也不拦它后面的条目（不拦队列）。
const firstNonKeptIndex = (list) => {
  if (!Array.isArray(list)) return -1;
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.steerState !== 'kept') return i;
  }
  return -1;
};

// FIFO 只看（跳过 kept 后的）队首。任何 unresolved 条目都是 barrier，绝不能越过它发送后项。
// r151q 第 9 项:被 409 CHAT_SESSION_BUSY 退回队首的条目带 busyRetryAt(下次最早可发的时刻),没到点前队首不可排空
// (两次尝试至少隔 2 秒;也不越过它先发后项)。所有排空(流收尾 / 轮询)都经 shiftMessage → 这里,一处生效。
// r223:队首(跳过 kept)已交付 → -1:已交付条目归命令行处理,窗格与后台排空永远不发它,也不越过它发后面的本地待发条目。
export function firstDrainableIndex(list, now = Date.now()) {
  const i = firstNonKeptIndex(list);
  if (i < 0) return -1;
  const head = list[i];
  if (isDelivered(head)) return -1;
  if (Number(head?.busyRetryAt) > now) return -1;
  return (head?.text || isAutoContinueItem(head)) && !isSteerBarrier(head) ? i : -1;
}

// r223:已交付的队首只有 queued 可并入(走接口 3.3);sending / withdrawing / reconcile / steering 挡住。
// r316:自动续跑票据条目不可并入当前回合，必须等当前回合结束后走 POST /api/chat 核销。
export function firstSteerableIndex(list) {
  const i = firstNonKeptIndex(list);
  if (i < 0) return -1;
  const head = list[i];
  if (isAutoContinueItem(head)) return -1;
  if (isDelivered(head)) return head.delivery.state === 'queued' && head.text && !head.hidden ? i : -1;
  return head?.text && !head.hidden && !isSteerBarrier(head) ? i : -1;
}

// r116:「⚡ 并入」为灰的原因码 —— 判据与 firstSteerableIndex 同源(能并入即返回 null,
// 不能并入时队首卡在哪一态就报哪一态),只给 UI 说人话用,不改任何状态。
// 为什么要有它:accepted(已送进回合、等 CLI 落盘)的条目原来在队列条里不显示,队首被它
// 挡住时用户只看到"按钮是灰的",hover 却还写着"把队列里的下一条消息并入当前回合"——
// 按钮与文案互相打脸(用户实报"并入按钮有时候点不了")。
export function steerBlockReason(list) {
  if (firstSteerableIndex(list) >= 0) return null;
  const i = firstNonKeptIndex(list);
  const head = i >= 0 ? list[i] : null;
  // r223:已交付队首的原因码就是它的交付状态(sending / withdrawing / reconcile / steering;steering 的说明沿用改动前
  // 「已并入、等待模型读到」那一句)。
  if (isDelivered(head)) return DELIVERY_BARRIER_STATES.has(head.delivery.state) || head.delivery.state === 'steering' ? head.delivery.state : 'none';
  if (isAutoContinueItem(head)) return 'auto-continue';
  if (head?.steerState === 'claiming') return 'claiming';
  if (head?.steerState === 'bg-sending') return 'bg-sending'; // r196:正在自动发出
  if (head?.steerState === 'needs-review' || head?.attemptWasAmbiguous) return 'review';
  if (head?.hidden) return 'hidden';
  return 'none';
}

// r196 / r223(接口 3.9.4):空输入框按 ↑、队列里又没有可召回的条目时,↑ 是否什么都不做(不翻输入历史)。有条目正交给
// 命令行(delivery.state 'sending')、撤回在途('withdrawing')或后台排空在途(steerState 'bg-sending')时为真:
// 撤回确认后要把原文填回输入框,先翻出的历史会被覆盖或与它混在一起;正在发出 / 交付的那条原文多半也正是历史里最近的一条。
export function blocksHistoryOnArrowUp(list) {
  if (!Array.isArray(list)) return false;
  return list.some((q) => q?.steerState === 'bg-sending'
    || (isDelivered(q) && (q.delivery.state === 'sending' || q.delivery.state === 'withdrawing')));
}

// 三种已验证落盘形态：真 user.uuid，reader 合成 queued_command.source_uuid 后的 steerUuid，以及 r223 合批提问行的
// mergedUuids(命令行把同时排着的几条合成一行,行 uuid 只是最后一条,其余编号在这里)。
export function persistedSteerKeys(persisted) {
  const out = new Set();
  for (const message of (Array.isArray(persisted) ? persisted : [])) {
    if (message?.type !== 'user') continue;
    if (typeof message.uuid === 'string' && message.uuid) out.add(message.uuid.toLowerCase());
    if (typeof message.steerUuid === 'string' && message.steerUuid) out.add(message.steerUuid.toLowerCase());
    if (Array.isArray(message.mergedUuids)) {
      for (const id of message.mergedUuids) if (typeof id === 'string' && id) out.add(id.toLowerCase());
    }
  }
  return out;
}

// ②claim 残留（claiming 中间态 / hidden sendable 槽）复位为可见 needs-review 原条目。
// hidden 槽在 finalize 时丢了原文本与附件（收进 claimDraft），这里按 claimDraft 还原；
// steerId 一并还原，让后续对账的 UUID 正向命中仍能自动清掉"其实已送达"的条目。
// r26-B2 文本优先级:
//   · 无附件 → draft.text(用户在取回窗格里的最新编辑,非空时)优先于 draft.queueText
//     (原始出站文本)——孤儿回收/复位不得丢用户编辑;
//   · 有 attachments → 发送文本恒取 queueText:该形态下 draft.text 是 displayText
//     展示文本,当发送文本还原会把展示文本发进会话;draft.text 只回填 displayText;
//   · opts.discardEdits(releaseClaimDraft「用户显式清空输入框=放弃这次编辑」)→
//     恒还原 queueText 原文,编辑文本随清空动作一并放弃。
export function reclaimClaimItem(item, opts = {}) {
  if (!item || (!item.claimDraft && item.steerState !== 'claiming')) return item;
  const draft = item.claimDraft || null;
  const { claimId, targetPaneId, claimDraft, hidden, ...rest } = item;
  void claimId; void targetPaneId; void claimDraft; void hidden;
  const restored = { ...rest, steerState: 'needs-review', attemptWasAmbiguous: true };
  if (draft) {
    const hasAttachments = Array.isArray(draft.attachments) && draft.attachments.length > 0;
    const queueText = typeof draft.queueText === 'string' && draft.queueText ? draft.queueText : null;
    const editedText = typeof draft.text === 'string' && draft.text ? draft.text : null;
    if (opts.discardEdits || hasAttachments) {
      if (queueText) restored.text = queueText;
      else if (!restored.text && editedText) restored.text = editedText;
    } else if (editedText) {
      restored.text = editedText;
    } else if (queueText) {
      restored.text = queueText;
    }
    if (typeof draft.sourceQueueId === 'string' && draft.sourceQueueId) restored.queueId = draft.sourceQueueId;
    if (typeof draft.steerId === 'string' && draft.steerId) restored.steerId = draft.steerId;
    if (hasAttachments) {
      restored.opts = {
        ...(restored.opts || {}),
        meta: { ...(restored.opts?.meta || {}), attachments: draft.attachments, displayText: draft.text || '' },
      };
    }
  }
  return restored;
}

// r196:后台排空在途条目上的字段;转复核 / 退回普通态时一并去掉。
export const BG_SEND_FIELDS = ['bgTurnId', 'bgStartedAt', 'bgAcceptedPid', 'bgStartTimedOut'];
export function withoutBgSendFields(item) {
  const out = { ...item };
  for (const k of BG_SEND_FIELDS) delete out[k];
  return out;
}

// 页面恢复后没有原 slot receipt；任何 unresolved 都先成为人工复核 barrier。
// ②claim 残留（不论目标 pane 是否还在——pane id 计数器重启后重置，跨重启一律悬空）
// 全部复位为可见 needs-review，绝不留 hidden 阻塞槽。
// r196:后台排空在途('bg-sending')的条目 —— 服务端已收下(有 bgAcceptedPid)且不是初始化超时 → 这一轮已在会话里,移除;
// 其余(请求没等到回音、或初始化超时还没等到这一轮的终态)→ 复核(holdReason 'interrupted'),不再自动发出。
export function stripSteerState(queueMap, now = Date.now()) {
  if (!queueMap || typeof queueMap !== 'object') return {};
  const out = {};
  for (const [sessionKey, list] of Object.entries(queueMap)) {
    if (!Array.isArray(list)) continue;
    out[sessionKey] = list.flatMap((item) => {
      // r223(接口 3.10 ①、3.9.7):已交付条目一律转待核对(服务端账本可能已随重启清空),pid 清空,其余字段不动。
      if (item?.delivery) return [reloadDelivered(item)];
      // r223(接口 3.10 ②):旧 accepted(已并入当前轮、等落盘)一律在这里转换:编号合格的转已交付待核对,缺失或不合格的转人工复核
      // (一个不合格编号会让整批核对返回 400)。旧的对账已删,留成 accepted 会永远挡在队首、后面的消息都发不出去。任何条目都不删。
      if (item?.steerState === 'accepted') return [migrateAccepted(item)];
      if (item?.steerState === 'bg-sending') {
        if (item.bgAcceptedPid && !item.bgStartTimedOut) return [];
        return [{ ...withoutBgSendFields(item), steerState: 'needs-review', attemptWasAmbiguous: true, holdReason: { code: 'interrupted', at: now } }];
      }
      return [stripOne(item)];
    });
  }
  return out;
}

// r223:接口 3.9.7 第 12 次仍待核对、3.10 编号不合格时的复核原因;排队栏文字见 backgroundDrain.holdReasonText。
export const DELIVERY_UNCONFIRMED = 'delivery-unconfirmed';
const toReview = (rest) => ({ ...rest, steerState: 'needs-review', holdReason: { code: DELIVERY_UNCONFIRMED } });

function reloadDelivered(item) {
  const { delivery, ...rest } = item;
  // 编号不合格(存储被改坏)不能拿去核对(整批 400),按 3.10 对不合格旧编号的处理转人工复核。
  if (!isMsgUuid(delivery?.uuid)) return toReview(rest);
  const prev = Array.isArray(delivery.prev) ? delivery.prev.filter(isMsgUuid) : [];
  return { ...rest, delivery: { ...delivery, prev, pid: null, state: 'reconcile' } };
}

function migrateAccepted(item) {
  const { steerState, steerId, acceptedAt, missCount, ...rest } = item;
  void steerState; void missCount;
  const uuid = typeof steerId === 'string' ? steerId.toLowerCase() : '';
  if (!isMsgUuid(uuid)) return toReview(rest);
  const at = Number.isFinite(acceptedAt) ? acceptedAt : (Number.isFinite(item.queuedAt) ? item.queuedAt : 0);
  return { ...rest, delivery: { uuid, prev: [], mode: 'now', pid: null, at, state: 'reconcile' } };
}

// stripSteerState 对单个条目的原处理(r196 之前的 map 回调原样搬出)。
function stripOne(item) {
  if (item?.claimDraft || item?.steerState === 'claiming') return reclaimClaimItem(item);
  if (!isSteerBarrier(item) && !item?.steerId) return item;
  // ①"保留不发"是用户决定，跨重启保持，不翻回 needs-review。
  if (item?.steerState === 'kept') return item;
  // 旧 accepted 不会到这里:stripSteerState 先交给 migrateAccepted(接口 3.10 ②)。
  const { claimId, targetPaneId, claimDraft, ...rest } = item;
  void claimId; void targetPaneId; void claimDraft;
  return { ...rest, steerState: 'needs-review', attemptWasAmbiguous: true };
}

// 旧测试/调用点只需要一个不可用于自动删除的签名容器；保留导出避免扩大改动面。
export function persistedUserSigs() { return new Map(); }
export function steerSig(text) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80); }
export function sigLanded() { return false; }
export const STEER_LAND_TOLERANCE_MS = 1000;
