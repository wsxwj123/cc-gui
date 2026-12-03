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
  return typeof key === 'string' && key.startsWith('draft-');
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
//      不计用量与花费;/clear 把命令行的 "(no content)" 当空串;两者空结果时补「✅ 上下文已压缩 / 会话已清空」提示。交给命令行
//      合批时这些都不会发生。写法与 handleSend 一致(区分大小写、先去首尾空白)。
//   ② 入队前已拦截(约 5547–5583 行 `cmd === '/remote-control' || cmd === '/rc' || cmd === 'remote-control'`、
//      `cmd === '/btw' || cmd.startsWith('/btw ')`,cmd 为去空白后转小写):正常不会进队列;万一在队列里(旧条目),
//      留本地由窗格经 handleSend 处理,交给命令行只会得到「isn't available in this environment」。
// /goal 只在发出时多画一条乐观目标条(parseGoalCommand),命令行照常处理,记录到达后目标条照旧从历史显示,所以交给命令行。
const SEND_PATH_SLASH_RE = /^\/(?:compact|clear)\b/;
export function isLocalOnlyCommand(text) {
  const t = String(text || '').trim();
  if (SEND_PATH_SLASH_RE.test(t)) return true;
  const cmd = t.toLowerCase();
  return cmd === '/remote-control' || cmd === '/rc' || cmd === 'remote-control' || cmd === '/btw' || cmd.startsWith('/btw ');
}

// 可交给命令行的条目种类:排除隐藏续跑(hidden / hiddenUserMessage,含取回占位槽)、跨会话「处理」(opts.xsProcess)、
// 上面的留本地命令,以及空文字(交付接口对空内容回 400)。
export function isDeliverableKind(item) {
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

// r223:accepted 在加载时已迁移(stripSteerState,接口 3.10),新代码不再产生它。本函数与下面的 reconcileSteered、
// steerStillInFlight、steerWindowJudge、RECONCILE_GRACE_MS 只为 App.jsx / ChatInput.jsx 现有调用保留,页面接线那一批一起删
// (PLAN 1.4 第 2 条)。
// 只有已被 server 明确接纳、仍等待 JSONL UUID 对账的条目才画实时并入气泡。
export function isSteered(item) {
  return !!(item?.steerId && item.steerState === 'accepted');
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
  return head?.text && !isSteerBarrier(head) ? i : -1;
}

// r223:已交付的队首只有 queued 可并入(走接口 3.3);sending / withdrawing / reconcile / steering 挡住。
export function firstSteerableIndex(list) {
  const i = firstNonKeptIndex(list);
  if (i < 0) return -1;
  const head = list[i];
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
  if (head?.steerState === 'accepted') return 'accepted';
  if (head?.steerState === 'claiming') return 'claiming';
  if (head?.steerState === 'unknown') return 'unknown';
  if (head?.steerState === 'bg-sending') return 'bg-sending'; // r196:正在自动发出
  if (head?.steerState === 'needs-review' || head?.attemptWasAmbiguous) return 'review';
  if (head?.hidden) return 'hidden';
  return 'none';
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

export function steerLanded(item, _unusedSigs, steerKeys) {
  if (!item?.steerId || !steerKeys?.has) return false;
  return steerKeys.has(String(item.steerId).toLowerCase());
}

// 收尾只接受 UUID 正向证明。未命中不等于“未消费”，因此转 needs-review 而非 queued。
// r26-B3 落盘宽限:reattach/转后台中途的历史刷新会触发对账,而 CLI 落盘有 1-3s+
// 延迟(实测 p90=17.4s)—— accepted 条目的 uuid 还没来得及进 jsonl 就被翻
// needs-review(误报,且 needs-review 是 barrier 会卡死后续队列)。宽限期内保留
// accepted 原样(记 missCount 供观测),超出宽限仍缺席才翻。锚点取
// acceptedAt ?? queuedAt:旧数据无 acceptedAt,而其 queuedAt 必然老旧 → 立即翻,
// 向后兼容;reattach 期间被 stripSteerState 之外路径重建的条目也有新鲜 queuedAt 兜底。
export const RECONCILE_GRACE_MS = 20000;

// R46:「还在途」的唯一判据 —— 已被 server 接纳、UUID 还没进 jsonl、且没超出兜底宽限。
// 横幅(App.jsx finalize)与对账翻案共用它:横幅原来只看「有没有 steerId、UUID 在不在」,
// 于是 accepted(还在等落盘)的条目也被算成"无法确认"→ 成功的并入照样弹失败横幅。
export function steerStillInFlight(item, now = Date.now()) {
  if (item?.steerState !== 'accepted') return false;
  const anchor = item.acceptedAt ?? item.queuedAt;
  return Number.isFinite(anchor) && now - anchor < RECONCILE_GRACE_MS;
}

// R46 治本:turnActive = 「这个回合还活着吗」。
//   落盘的时点由 CLI 的下一个 tool_result 边界决定,不是"我点了多久"—— 隔离实例实测
//   3.3 / 6.0 / 9.6 / 11.5 / **148** 秒。所以回合没结束就没有"终局缺席"这回事:
//     true  → 一律先保留 accepted(不管多久,记 missCount 供观测);
//     false → 这是一次终局对账(回合已结束),缺席即翻 → 真失败不漏判;
//     未传  → 客户端状态不明,吃 RECONCILE_GRACE_MS 兜底宽限(旧调用点口径不变)。
export function reconcileSteered(list, _unusedSigs, steerKeys, { turnActive, canJudge } = {}) {
  if (!Array.isArray(list) || !list.length) return list;
  if (!list.some((item) => isSteerBarrier(item) || item?.steerId)) return list;
  let changed = false;
  const out = [];
  for (const item of list) {
    if (!isSteerBarrier(item) && !item?.steerId) { out.push(item); continue; }
    if (steerLanded(item, null, steerKeys)) { changed = true; continue; }
    // r207:证据窗口覆盖不到这条入队的时刻(canJudge 见 steerWindowJudge)→ 没命中不等于没落盘,这次不下结论,原样留到下次刷新。
    if (item.steerId && typeof canJudge === 'function' && !canJudge(item)) { out.push(item); continue; }
    // ①用户已决定"保留不发"：除 UUID 正向命中（上一行，说明其实已送达，条目清掉）外，
    // 对账不得把它翻回 needs-review barrier——那会复活刚被用户解开的死锁。
    if (item.steerState === 'kept') { out.push(item); continue; }
    if (item.steerState === 'needs-review') { out.push(item); continue; }
    // r196:后台排空在途的条目不归 ⚡ 对账管(它不是并入),原样保留 —— 否则切走时被断开那条流收尾的对账会把在途条目翻成复核。
    if (item.steerState === 'bg-sending') { out.push(item); continue; }
    // r26-B3:accepted 且仍在落盘宽限期内 → 本轮未命中不翻(下一次刷新仍缺席才翻)。
    // R46:回合还活着(turnActive === true)→ 一直等,与宽限无关;回合已结束
    // (=== false)→ 终局对账,连宽限也不等(再挂 20s 只会让它卡在不可见的 accepted 态,
    // isSteered 的条目在队列栏里是不显示的,用户既看不到也拿不回)。
    if (item.steerState === 'accepted') {
      if (turnActive === true || (turnActive !== false && steerStillInFlight(item))) {
        changed = true;
        out.push({ ...item, missCount: (item.missCount || 0) + 1 });
        continue;
      }
    }
    changed = true;
    const { claimId, targetPaneId, claimDraft, ...rest } = item;
    void claimId; void targetPaneId; void claimDraft;
    out.push({ ...rest, steerState: 'needs-review', attemptWasAmbiguous: true });
  }
  return changed ? out : list;
}

// r207:证据窗口能不能判某条并入「没落盘」。回合结束核对拿到的历史只是最后一页(peek 带 limit,或 store 里已加载的那段):
// 这一页从头开始(hasMore 为假),或这一页第一条早于这条入队的时刻,才覆盖得到它;否则(例如最后一个回合超过 8MB、
// 一页只有它)没命中不等于没落盘,留到下次刷新(r189 同思路)。入队时刻取 queuedAt,没有则 acceptedAt;都取不到时只有整份才判。
export function steerWindowJudge(persisted, hasMore) {
  if (!hasMore) return () => true;
  const first = Array.isArray(persisted) && persisted.length ? Date.parse(persisted[0]?.timestamp) : NaN;
  return (item) => {
    const at = Number.isFinite(item?.queuedAt) ? item.queuedAt : item?.acceptedAt;
    return Number.isFinite(first) && Number.isFinite(at) && first < at;
  };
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
      // r223(接口 3.10 ②):旧 accepted(已并入当前轮、等落盘)→ 编号合格的转已交付待核对,不合格的转人工复核
      // (一个不合格编号会让整批核对返回 400)。任何条目都不删。
      if (item?.steerState === 'accepted' && typeof item.steerId === 'string' && item.steerId) return [migrateAccepted(item)];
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
  const uuid = String(steerId).toLowerCase();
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
  // R46 ③:accepted 是「已送达、只等 UUID 落盘」的在途态，不是未决残留 —— 页面重载
  // 不改变它。原来无条件翻 needs-review 等于每次重载都把在途并入判死（落盘要等下一个
  // tool_result 边界，重载几乎必然落在窗口内 = 用户命中的入口 1）。原样保留
  // steerId/acceptedAt，交给宽限/回合存活判据；真失败仍会被终局对账翻掉。
  if (item?.steerState === 'accepted') return item;
  const { claimId, targetPaneId, claimDraft, ...rest } = item;
  void claimId; void targetPaneId; void claimDraft;
  return { ...rest, steerState: 'needs-review', attemptWasAmbiguous: true };
}

// 旧测试/调用点只需要一个不可用于自动删除的签名容器；保留导出避免扩大改动面。
export function persistedUserSigs() { return new Map(); }
export function steerSig(text) { return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 80); }
export function sigLanded() { return false; }
export const STEER_LAND_TOLERANCE_MS = 1000;
