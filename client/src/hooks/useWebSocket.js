import { useEffect, useRef } from 'react';
import { useStore } from '../stores/sessionStore.js';
import { resolveSessionTitle, findLoadedSession } from '../utils/sessionTitle.js';
import { maybeNotify, permissionNotice } from '../utils/desktopNotify.js';
import { dropStreamSnapshot } from '../utils/reattach.js';
import { sessionWhitelistAllows } from '../utils/sessionAllow.js';
import { isDangerousCommand as isDangerousToolCommand } from '../../../server/utils/perm-shared.js';
import { getSkinState, deactivateSkin } from '../utils/skins.js';
import { syncMediaLyricsEnabled, getMediaLyricsPrefSeq } from '../utils/mediaBridge.js';
import { handleXsWsEvent } from '../utils/xsession.js';
import { useAutomationStore } from '../stores/automationStore.js';
import { setCuGrantToken, loadCuGrantTokenFromTauri, refreshCuGrantTokenFromTauri } from '../utils/cuGrantToken.js';
import { getCuGrantToken, isTauriCrossOriginPage, setProposalToken } from '../utils/cuGrantToken.js';
import { completionTracker } from '../utils/sessionDots.js';
import { isRecentlyDeleted } from '../utils/sessionDelete.js';

// r194:回合完成浮条。会话名与侧栏同一口径:会话对象按编号到已加载的会话列表里找(所在工作区那一组优先,
// 见 utils/sessionTitle.js 的 findLoadedSession)。原来只在当前选中工作区的旧槽 st.sessions 里找,
// 会话在别的工作区就找不到、只剩偏好里的名字,浮条和侧栏显示两个名字。
// 找不到(所在工作区在侧栏里收起、这次打开页面后没展开过,列表没加载)时先拉一次该工作区的列表,
// 限时等它回来再找;仍找不到才退回偏好。等待期间不推浮条;等完重新判断是不是正在看的会话(正在看就不推)。
const TOAST_LIST_WAIT_MS = 3000;
const sbRefreshTimers = new Map();
let pendingSdkMetaTimer = null;

// r363 M2: 首连/重连或纯 WS 缺元数据时拉取 /api/agents/active 对账，调用前冻结 wsSeq 防止晚到 HTTP 倒灌或复活 idle。
async function fetchAndReconcileSdkSessionStates() {
  const reqSeq = useStore.getState().wsSeq || 0;
  try {
    const r = await fetch('/api/agents/active', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json().catch(() => null);
    if (!d || !Array.isArray(d.agents)) return;
    useStore.getState().reconcileSdkSessionStates?.(d.agents, reqSeq);
  } catch { /* 下次重连或心跳再对账 */ }
}
function waitAtMost(promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => {}),
    new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
  ]).finally(() => clearTimeout(timer));
}
async function pushTurnCompleteToast(sid, data) {
  try {
    const projectHash = data.projectHash || null;
    let sess = findLoadedSession(useStore.getState(), sid, projectHash);
    if (!sess && projectHash) {
      // fetchSessionsForPanel 失败时自己吞掉、保留旧缓存,不抛;同 hash 同刻的请求共用一次往返。
      await waitAtMost(useStore.getState().fetchSessionsForPanel(projectHash), TOAST_LIST_WAIT_MS);
      const after = useStore.getState();
      if (after.paneSessions[after.activeTabIndex]?.sessionId === sid) return; // 等的这段时间切到了这个会话
      sess = findLoadedSession(after, sid, projectHash);
    }
    const st = useStore.getState();
    st.pushCompletionToast({
      sessionId: sid,
      projectHash: projectHash || sess?.projectHash || null,
      // 带找到的列表项:点浮条跳过去后,会话面板手里是完整的会话对象。
      session: sess || { sessionId: sid, projectHash, draft: false },
      title: resolveSessionTitle(sess, st.customTitles?.[sid], st.autoTitles?.[sid]).slice(0, 24) || '会话',
      summary: data.summary || '',
      ts: Date.now(),
    });
  } catch { /* 浮条只是提醒,出错不影响别的消息处理 */ }
}

// G3:危险命令启发式 —— 删除类 + 网络/装包 + sudo。命中即强制弹窗,不被任何自动放行豁免。
// 【权威判定在服务端 server/routes/chat.js,经 server/utils/perm-shared.js 的 isDangerousCommand】(canUseTool 内强拦,
// 客户端离线/多设备状态异常也兜得住);这里保留一份仅用于把这类请求渲染成红色警示卡+
// 越过客户端自身的白名单/auto-allow。两处正则应保持同步。
// r225:与服务端共用 server/utils/perm-shared.js 的同一份(删除闭集之外的危险项与文件破坏项之和),不再各写一份。
// 导出供 PermissionPrompt 复用(危险命令卡隐藏"始终允许"选项,与服务端 allowAlways:false 对齐)。
// r241:改引共用的 isDangerousCommand 并传工具名(Bash 与 PowerShell;删除命令都算,标准提交写法正文里的字样不算),与服务端卡片判断同一份。
export function isDangerousCommand(req) {
  return isDangerousToolCommand(req?.toolName, req?.toolInput);
}

// 正在提交/重试中的请求 id → { cancelled }。两个作用:
//   ① 同一 id 并发提交只跑一个(双实例/双击/对账重放都可能重复触发);
//   ② 对账补拉重放 handlePermissionRequest 时跳过 in-flight 的 id,防止
//      auto-allow 分支与用户已点的 deny 竞速双写。
const inFlightResponds = new Map();

// 共享提交器:把权限应答送达服务端为止。手机(Tailscale)半死 TCP 上一次性
// POST 会静默丢失 → CLI 永久挂起等应答、刷新后同一弹窗重现(死循环根因)。
// 单次 8s 短超时(快失败快重试,超时还会让浏览器废弃死掉的池连接,下次拿新
// TCP),失败后递增间隔无限重试。服务端 respond 幂等(alreadyResolved),重试
// 绝不会把同一应答写两次进 CLI。终止条件四选一:
//   送达成功(HTTP 2xx,含 alreadyResolved)/ 卡片已被他端解决(对账或
//   resolved 广播撤卡)/ cancelRespond 明确取消 / 403 nonce 终态(r27-review1,
//   见下)。
// 服务端 15min TTL 与进程退出 dropPendingForSession 都会让重试命中
// alreadyResolved 收敛,不存在永久重试。
export async function respondPermission(id, body, { detailed = false } = {}) {
  if (inFlightResponds.has(id)) {
    return detailed
      ? { ok: false, status: 409, body: { code: 'DENIAL_RESOLVING' }, error: '操作正在提交中，请稍候' }
      : false; // 同 id 并发提交只跑一个
  }
  const flight = { cancelled: false };
  inFlightResponds.set(id, flight);
  // 提交发起时卡片是否在 store 里:auto-allow/deny 分支从不入卡,对它们
  // "卡片不存在"是常态,不能当"他端已解决"提前终止;只有本来有卡、后来
  // 被 resolved 广播/对账撤掉,才说明他端已解决。
  const hadCard = useStore.getState().pendingPermissions.some((p) => p.id === id);
  // r26-H1(契约 C-H1):respond 必须携带一次性 nonce(服务端 slot 存有真值,错/缺 → 403)。
  // 优先 body.nonce(PermissionPrompt 从卡片取);body 没带时从 store 卡片补
  // X-CGUI-Nonce 头 —— 本机免密下 body 与头等价,头是兜「调用方忘带」的底。
  const cardNonce = useStore.getState().pendingPermissions.find((p) => p.id === id)?.nonce;
  const headers = { 'Content-Type': 'application/json' };
  if (body?.nonce == null && cardNonce) headers['X-CGUI-Nonce'] = cardNonce;
  else if (detailed && typeof body?.nonce === 'string' && body.nonce) headers['X-CGUI-Nonce'] = body.nonce;
  try {
    for (let attempt = 0; ; attempt++) {
      if (flight.cancelled) return detailed ? { ok: false, status: 0, body: null, error: '操作已取消' } : false;
      try {
        const r = await fetch(`/api/permissions/respond/${id}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(detailed ? 15_000 : 8_000),
        });
        if (detailed) {
          const data = await r.json().catch(() => ({}));
          if (r.ok) return { ok: true, status: r.status, body: data };
          if (r.status === 403 && data?.code === 'TUNNEL_SCOPE_RESTRICTED') {
            return { ok: false, status: 403, body: data, terminal: false, error: data?.error || '当前公网访问模式禁止此操作' };
          }
          if (r.status === 403 && data?.code !== 'TUNNEL_SCOPE_RESTRICTED') {
            try { console.warn('[cgui-perm] respond 403(nonce 无效,终态):', id); } catch {}
            if (hadCard) useStore.getState().removePendingPermission(id);
            return { ok: false, status: 403, body: data, terminal: true, error: data?.error || '请求凭证已过期' };
          }
          return { ok: false, status: r.status, body: data, error: data?.error || `操作失败（HTTP ${r.status}）` };
        }
        if (r.ok) return true; // 含 alreadyResolved —— 都算送达
        // r27-review1:403 = nonce 闸拒绝(r26-H1,终态)——nonce 与服务端 slot 逐字
        // 比对,不符重试再多次也不会变对(典型:手机缓存了 H1 之前的旧前端,根本没
        // 带 nonce)。原实现只有两个出口(r.ok / 卡片被撤),403 会掉进递增退避无限
        // 重试:hadCard=false 的 auto-allow 要等 15min TTL 命中 alreadyResolved 才
        // 收敛,期间 CLI 挂起;有卡路径卡片转圈卡死。终态处理:console 留痕 + 撤卡
        // (组件侧无现成失败展示路径,不新造 UI;25s 对账会把服务端仍 pending 的卡
        // 补回来,用户可重试,不会静默丢请求),return false 不进重试通道。
        // r344: 公网受限模式返回的 403 TUNNEL_SCOPE_RESTRICTED 服务端仍保留挂起卡,
        // 不撤卡且直接 return false 终止重试。
        if (r.status === 403) {
          const data = await r.json().catch(() => ({}));
          if (data?.code === 'TUNNEL_SCOPE_RESTRICTED') {
            try { console.warn('[cgui-perm] respond 403(公网受限禁止,卡保留且不重试):', id); } catch {}
            return false;
          }
          try { console.warn('[cgui-perm] respond 403(nonce 无效,终态不再重试):', id); } catch {}
          if (hadCard) useStore.getState().removePendingPermission(id);
          return false;
        }
        // r225:409 = 强制确认卡(「接受编辑」档的删除确认)收到不带 userConfirmed 的应答,服务端拒收、卡保留 → 终态不重试,
        // 也不撤卡(卡仍在等用户在界面上点)。界面点卡片的应答都带 userConfirmed,只有白名单 / 批量代答这类路径会走到这里。
        if (r.status === 409) {
          try { console.warn('[cgui-perm] respond 409(需在界面上点卡片确认,终态不再重试,卡保留):', id); } catch {}
          return false;
        }
      } catch {
        if (detailed) return { ok: false, status: 0, body: null, error: '网络连接异常，请稍后重试' };
        /* 半死连接/超时,落到重试 */
      }
      // 1s/2s/4s/8s 封顶的递增间隔:连接刚抖一下时快速恢复,持续断开时不刷屏
      await new Promise((ok) => setTimeout(ok, Math.min(1_000 * 2 ** attempt, 8_000)));
      if (hadCard && !useStore.getState().pendingPermissions.some((p) => p.id === id)) {
        return true; // 卡片已被 permission:resolved / 对账撤掉 → 他端已解决
      }
    }
  } finally {
    inFlightResponds.delete(id);
  }
}

// 组件侧的明确取消(如未来加"取消提交"按钮):置位后当前重试循环在下个
// 检查点退出,卡片去留由调用方决定。
export function cancelRespond(id) {
  const f = inFlightResponds.get(id);
  if (f) f.cancelled = true;
}

// r316: 事后显式拦截操作卡（kind: 'auto_denial'）单次提交器（经 respondPermission 单入口送达）。
// 返回结构化结果 { ok, status, body, error } 供卡片直接读取 continuation 票据或就地展示
// 409 SETTINGS_CORRUPTED / ALWAYS_ALLOW_SUPPRESSED / DENIAL_RESOLVING 错误，不后台静默无限重发。
export async function respondPermissionDetailed(id, body) {
  return respondPermission(id, body, { detailed: true });
}

// permission:request 的完整处理:危险命令强制弹红卡,白名单(用户显式授权)放行,其余弹卡。
// A1 裁决单点化:mode 相关的 auto-allow/deny(bypass/plan/acceptEdits/U5 切出 plan)已全部
// 上收服务端 —— canUseTool 广播前按真值 slot.guiMode 裁决过,能到达这里的请求都是服务端
// 认为"该问人"的;用户中途切档由 POST /chat/permission-mode 触发服务端对 pending 重裁。
// 客户端不再读本地 mode 抢答(多端 localStorage 缓存过期 → 后台端 auto-deny 互抢的根因)。
// 抽成模块级函数:WS 实时分支与【断线重连后的 pending 补拉】共用同一套逻辑。
function handlePermissionRequest(req) {
  if (!req || !req.id) return;
  // in-flight 守卫:该 id 正在提交/重试中(多为用户已点了 deny/allow,应答还
  // 没送达)。对账重放到这里若再走 auto-allow 分支,会和用户的决定竞速双写。
  if (inFlightResponds.has(req.id)) return;
  try {
    if (import.meta.env?.DEV) console.log('[cgui-perm] WS request', {
      id: req?.id, tool: req?.toolName, sid: req?.sessionId,
      cwd: req?.cwd,
    });
  } catch {}
  // G3:危险命令(删除/网络装包/sudo)强制弹红色警示卡,越过白名单。放任模式下
  // 服务端已直接放行、根本不会广播到这里 —— 无需再按 mode 豁免。
  if (isDangerousCommand(req)) {
    if (import.meta.env?.DEV) console.log('[cgui-perm] → force prompt (dangerous)', req.id, req.toolName);
    addCard(req);
    return;
  }
  // 白名单("本会话永远允许 X")是用户显式授权,非 mode 分支,保留客户端放行。
  // draft(sessionId=null)不吃白名单:共享遗留键 cgui-perm-wl-none 会把
  // 任何 draft 的同名工具自动放行(串放行),对该键一律不生效。
  // 越界访问(blockedPath)不吃白名单 → 强制弹越界卡(沙箱边界不静默扩权)。
  let wl = [];
  try { wl = req.sessionId ? JSON.parse(localStorage.getItem(`cgui-perm-wl-${req.sessionId}`) || '[]') : []; } catch {}
  // r151a 审查 M1:第三方「自动」档上交的请求(mustPrompt)同样不吃白名单 —— 判定在 utils/sessionAllow.js。
  if (sessionWhitelistAllows(req, wl)) {
    if (import.meta.env?.DEV) console.log('[cgui-perm] auto-allow: whitelist', req.id, req.toolName);
    // r26-H1:auto-allow 也要带 nonce(broadcast 下发的 req.nonce),否则服务端 403、
    // 白名单放行这条路径被 nonce 闸整体锁死。
    respondPermission(req.id, { decision: 'allow', nonce: req.nonce });
    return;
  }
  if (import.meta.env?.DEV) console.log('[cgui-perm] → render popup', req.id, req.toolName);
  addCard(req);
}

// 弹卡 = 一次"在等你"。窗口不在前台时同时发一条系统通知(自带去重/限流,见
// desktopNotify.js)。只挂在真正入表的两个分支上:白名单自动放行的请求用户根本不需要
// 知道,给它发通知就是纯噪音。
//
// known 守卫是必需的,不是保险:refetchPendingPermissions 每 25s 心跳无条件对账,把
// 服务端所有 pending 项重放进 handlePermissionRequest —— 卡还没被处理时它每轮都在,
// 每轮都会走到这里。desktopNotify 的 60s 去重只压得住两轮,t0+75s 那轮就过期了,之后
// 每 75s 原样重发一条(几张卡挂着就是每分钟顶满限流)。inFlightResponds 挡不住:那个
// 守卫只挡"提交中",挡不住"入表未处理"。判据用 store 里是否已有同 id:重放已知卡 →
// 不是新事件,不发。卡被对账 remove 后又真的重现 → known=false,重新通知,正确。
function addCard(req) {
  const known = useStore.getState().pendingPermissions.some((p) => p.id === req.id);
  if (!known) maybeNotify(permissionNotice(req));
  useStore.getState().addPendingPermission(req);
}

// 以服务端 pending 表为唯一真相做【对账】:add 服务端有而本地没有的卡(修
// "广播丢失→卡片永不出现"),remove 服务端已不存在的卡(修"他端已解决但
// resolved 广播丢了→卡片残留")。旧实现是事件驱动的一次性补拉、失败即放弃、
// 只加不删 —— 页面常驻前台时 visibilitychange 永不触发,重连后的补拉又可能
// 骑在同一条半死 keep-alive 连接上超时,之后无任何机制再触发。现在挂在 25s
// 心跳 tick 上周期执行,单次失败静默等下一轮(每 25s 必有下一轮,这就是自愈
// 保证)。addPendingPermission 按 id 去重、respond 服务端幂等,重复对账安全。
// export 仅供 tests/unit 自检覆盖"in-flight 卡不被对账误删"场景,运行时无外部调用方。
export async function refetchPendingPermissions() {
  const fetchStart = Date.now();
  try {
    const r = await fetch('/api/permissions/pending', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return;
    const d = await r.json();
    const items = d.items || [];
    const serverIds = new Set(items.map((x) => x.id));
    // remove:本地有、服务端没有、且【入列早于本次拉取】→ 已在他端解决/被 drop。
    // A2:判据用 receivedAt(入列时的客户端时钟戳,store.addPendingPermission 打)
    // 与 fetchStart 同钟比较 —— 原 createdAt 是服务端时钟,跨机漂移时 GET 飞行
    // 窗口内刚广播的新卡也可能满足 createdAt<fetchStart 被误删。
    // in-flight 守卫(与下方 add 侧对称):提交中的卡不许被对账撤掉 —— 误删会让
    // respondPermission 的 hadCard 判据误判"他端已解决"而放弃在途应答 → CLI
    // 继续挂。送达后卡由调用方/resolved 广播撤。
    for (const p of useStore.getState().pendingPermissions) {
      if (!serverIds.has(p.id) && (p.receivedAt || 0) < fetchStart && !inFlightResponds.has(p.id)) {
        useStore.getState().removePendingPermission(p.id);
      }
    }
    // add:重放进完整分流逻辑(内部按 id 去重 + in-flight 守卫不重放提交中的卡)
    items.forEach(handlePermissionRequest);
  } catch { /* 网络暂不可用,下个心跳 tick 再对账 */ }
}

// r319: 维护当前活跃 WS 连接与最新聚焦会话列表（WS 未就绪或重连时自动补发）
let activeWsForFocus = null;
let latestFocusSessionIds = [];
const latestPeersBySession = new Map();

function clearSessionPeersCache() {
  if (latestPeersBySession.size === 0) return;
  const staleSids = [];
  for (const [sid, peers] of latestPeersBySession.entries()) {
    if (peers > 1) staleSids.push(sid);
  }
  latestPeersBySession.clear();
  if (typeof window !== 'undefined') {
    for (const sid of staleSids) {
      try {
        window.dispatchEvent(new CustomEvent('cgui:session-peers', {
          detail: { sessionId: sid, peers: 1 },
        }));
      } catch {}
    }
  }
}

function normalizeFocusSessionIds(sessionIds) {
  if (!Array.isArray(sessionIds)) return [];
  const out = [];
  const seen = new Set();
  for (const id of sessionIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

export function getSessionPeerCount(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return 1;
  return latestPeersBySession.get(sessionId) || 1;
}

export function sendSessionFocus(sessionIds) {
  latestFocusSessionIds = normalizeFocusSessionIds(sessionIds);
  const keep = new Set(latestFocusSessionIds);
  for (const sid of latestPeersBySession.keys()) {
    if (!keep.has(sid)) latestPeersBySession.delete(sid);
  }
  if (activeWsForFocus && activeWsForFocus.readyState === 1 && !activeWsForFocus._cguiTauriAuthPending) {
    try {
      activeWsForFocus.send(JSON.stringify({ type: 'session-focus', sessionIds: latestFocusSessionIds }));
    } catch {}
  }
}

const WS_HEALTHY_LAST_MSG_MS = 35_000;
const WS_PONG_FAST_CHECK_MS = 8_000;
const WS_RESYNC_THROTTLE_MS = 3_000;

export function isWsConnectionHealthy({
  readyState,
  tauriAuthPending = false,
  pongTimedOut = false,
  lastMsgAt = 0,
  now = Date.now(),
}) {
  return Boolean(
    readyState === 1
    && !tauriAuthPending
    && !pongTimedOut
    && (now - lastMsgAt <= WS_HEALTHY_LAST_MSG_MS),
  );
}

export function useWebSocket({ enabled = true, authEpoch = 0 } = {}) {
  const wsRef = useRef(null);
  const reconnectRef = useRef(null);
  const pongTimerRef = useRef(null);
  const pongTimedOutRef = useRef(false);
  const lastResyncAtRef = useRef(0);
  // 最近一次收到任何入站消息(含 pong)的时间。心跳据此判定"半死连接":
  // Tailscale/手机网络下 TCP 常名存实亡却不触发 onclose,旧实现永远不重连 →
  // 卡片推不到、点了也发不出(手机端"卡片不出来/没反应"的根因)。
  const lastMsgRef = useRef(Date.now());
  const setCurrentModel = useStore((s) => s.setCurrentModel);

  useEffect(() => {
    function clearPongTimer() {
      if (pongTimerRef.current) {
        clearTimeout(pongTimerRef.current);
        pongTimerRef.current = null;
      }
    }

    if (!enabled) {
      clearPongTimer();
      pongTimedOutRef.current = false;
      if (reconnectRef.current) {
        clearTimeout(reconnectRef.current);
        reconnectRef.current = null;
      }
      if (wsRef.current) {
        if (activeWsForFocus === wsRef.current) {
          activeWsForFocus = null;
          clearSessionPeersCache();
        }
        wsRef.current.onclose = null;
        try { wsRef.current.close(); } catch {}
        wsRef.current = null;
      }
      return undefined;
    }

    let cancelled = false;
    let sessionRevoked = false;
    // r250:connect 改为异步等窗口凭证后,等待期间可能再次被调用(如 visibilitychange);只认最后一次调用,旧的放弃建连。
    let connectSeq = 0;
    // 是否已成功连过一次:重连成功(非首连)才发 cgui:ws-reconnected 让各处对账,
    // 首连不发(组件挂载本来就全量拉取,再发一次是浪费)。
    let hadConnected = false;

    function markInboundActivity() {
      lastMsgRef.current = Date.now();
      pongTimedOutRef.current = false;
      clearPongTimer();
    }

    function runSilentResync() {
      window.dispatchEvent(new CustomEvent('cgui:ws-reconnected'));
      void useAutomationStore.getState().reconcileOnReconnect();
      void useStore.getState().hydratePinned?.({ includeMeta: true });
      void useStore.getState().hydrateSidebarView?.();
      void useStore.getState().hydrateSideBranches?.();
      void useStore.getState().hydrateBusySendMode?.();
      const openSids = new Set();
      for (const p of (useStore.getState().paneSessions || [])) {
        if (p?.sessionId && !p.draft) openSids.add(p.sessionId);
      }
      for (const sid of openSids) {
        void useStore.getState().fetchSubsessionProposals?.(sid, { silent: true });
      }
    }

    function sendPingWithPongCheck(ws) {
      clearPongTimer();
      try {
        ws.send('{"type":"ping"}');
      } catch {
        return;
      }
      pongTimerRef.current = setTimeout(() => {
        pongTimerRef.current = null;
        if (cancelled || wsRef.current !== ws || ws.readyState !== 1) return;
        pongTimedOutRef.current = true;
        refetchPendingPermissions();
      }, WS_PONG_FAST_CHECK_MS);
    }

    async function connect() {
      if (cancelled) return;
      const seq = ++connectSeq;
      // r250:原生 Tauri 窗口建连前先取窗口凭证(写入同源 Cookie,随握手自动发送;非 Tauri 立即返回,
      // 失败照常建连由服务端决定)。每次建连都强制重新读取:后端重启后面板凭证会换新,沿用缓存的旧值会被窗口凭证门拒绝。
      try { await refreshCuGrantTokenFromTauri(); } catch { /* 失败照常建连 */ }
      if (cancelled || seq !== connectSeq) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        activeWsForFocus = ws;
        if (reconnectRef.current) {
          clearTimeout(reconnectRef.current);
          reconnectRef.current = null;
        }
        markInboundActivity();
        // r250:原生 Tauri 外壳宿主经原生命令取面板凭证(非 Tauri 立即返回空串,WS 帧路径保留在下方 switch)。
        const tokenReady = loadCuGrantTokenFromTauri();
        const sendFocusNow = () => {
          if (ws.readyState !== 1 || wsRef.current !== ws) return;
          if (latestFocusSessionIds.length > 0) {
            try {
              ws.send(JSON.stringify({ type: 'session-focus', sessionIds: latestFocusSessionIds }));
            } catch {}
          }
        };
        // r366 M10: Tauri 跨源桌面协议必须先等待原生令牌并先发首条 { type: 'auth', grantToken }，严禁 session-focus 抢跑触发 4003
        if (isTauriCrossOriginPage()) {
          ws._cguiTauriAuthPending = true;
          Promise.resolve(tokenReady).then((loadedTok) => {
            if (ws.readyState !== 1 || wsRef.current !== ws) return;
            const tok = loadedTok || getCuGrantToken();
            if (tok) {
              try { ws.send(JSON.stringify({ type: 'auth', grantToken: tok })); } catch {}
              ws._cguiTauriAuthPending = false;
              sendFocusNow();
            }
          }).catch(() => {});
        } else {
          sendFocusNow();
        }
        // 重连成功即补拉断线期间错过的权限卡(首连时列表通常为空,幂等无害)。
        refetchPendingPermissions();
        // r363 M2: 首连与断线重连均立即拉取 /api/agents/active 并按调用前 wsSeq 对账 sdkSessionState。
        void fetchAndReconcileSdkSessionStates();
        // r298: 首连与断线重连均异步水合联网歌词开关态至宿主模块私有通道，实现首载/刷新即同步双端短路。
        // 携带调用前 seq 防止晚回来的初始 GET 覆盖期间发生的本地切换或 WS 广播。
        // r398 M2: readonly-approve 不放行 /api/prefs/media-lyrics，跳过以避免无意义 403。
        if (useStore.getState().remoteAccessProfile !== 'readonly-approve') {
          const prefSeq = getMediaLyricsPrefSeq();
          fetch('/api/prefs/media-lyrics', { cache: 'no-store' })
            .then((r) => (r.ok ? r.json() : null))
            .then((body) => {
              if (prefSeq === getMediaLyricsPrefSeq() && typeof body?.enabled === 'boolean') {
                syncMediaLyricsEnabled(body.enabled);
              }
            })
            .catch(() => {});
        }
        // 断线期间的 file-change 等广播已永久丢失(Tailscale 半死连接常态)→ 重连
        // 即广播一次对账事件,SessionDetail/侧栏各自 silent refetch,与权限卡同构。
        if (hadConnected) {
          runSilentResync();
        }
        hadConnected = true;
      };

      ws.onmessage = (event) => {
        markInboundActivity();
        try {
          const data = JSON.parse(event.data);
          switch (data.type) {
            case 'resync-required': {
              // r398 M5: 慢连接 normal 队列溢出后服务端在排空时发出的增量对齐信号（≥3s 节流，不重建 WS、不中断流式）
              const now = Date.now();
              if (now - lastResyncAtRef.current < WS_RESYNC_THROTTLE_MS) break;
              lastResyncAtRef.current = now;
              runSilentResync();
              break;
            }
            case 'model':
              setCurrentModel(data.model);
              break;
            // r151b:跨会话消息。xs:message 按 message.to.sessionId 收敛进各会话自己的收件箱(不读当前选中会话)。
            // r151c:xs:turn(服务端开始了自动处理的回合)、xs:inbound(接收设置变化)同样按事件里的 sessionId 收敛。
            case 'xs:message':
            case 'xs:config':
            case 'xs:turn':
            case 'xs:inbound':
              handleXsWsEvent(data);
              break;
            case 'subsession-proposals:delta': {
              useStore.getState().applySubsessionProposalDelta?.(data);
              break;
            }
            case 'subsession-proposals:token': {
              // r366 M5: 非 Tauri 非本机非受限浏览器（如 LAN）接收独立提案访问令牌并补拉已打开母会话提案
              setProposalToken(data.token);
              const stProp = useStore.getState();
              const sids = new Set();
              for (const p of (stProp.paneSessions || [])) {
                if (p?.sessionId && !p.draft) sids.add(p.sessionId);
              }
              for (const sid of sids) {
                void stProp.fetchSubsessionProposals?.(sid, { silent: true });
              }
              break;
            }
            case 'side-branches:delta': {
              const st = useStore.getState();
              const prevBranch = data.sessionId
                ? (st.sideBranchesById?.[String(data.sessionId).toLowerCase()] || null)
                : null;
              st.applySideBranchDelta?.(data);
              // 已展开项目出现本地尚未知晓的新支线或发生解绑/升格移除时，300ms 防抖静默刷新该项目会话列表
              const ph = data.branch?.projectHash || prevBranch?.projectHash || null;
              const targetSid = String(data.branch?.sessionId || data.sessionId || '').toLowerCase();
              const scheduleRefresh = (hash) => {
                if (!hash) return;
                const prevT = sbRefreshTimers.get(hash);
                if (prevT) clearTimeout(prevT);
                sbRefreshTimers.set(hash, setTimeout(() => {
                  sbRefreshTimers.delete(hash);
                  void useStore.getState().fetchSessionsForPanel?.(hash);
                }, 300));
              };
              if (ph) {
                const list = st.sessionsByProject?.[ph];
                const known = targetSid && Array.isArray(list)
                  ? list.some((s) => s?.sessionId?.toLowerCase() === targetSid)
                  : false;
                const shouldRefresh = !known
                  || data.op === 'detach'
                  || (data.op === 'remove' && (Array.isArray(list) || st.selectedProject?.hash === ph || (Array.isArray(st.expandedProjects) && st.expandedProjects.includes(ph))));
                if (shouldRefresh) scheduleRefresh(ph);
              } else if ((data.op === 'detach' || data.op === 'remove') && Array.isArray(st.expandedProjects)) {
                for (const h of st.expandedProjects) {
                  const list = st.sessionsByProject?.[h];
                  if (data.op === 'remove' && targetSid && Array.isArray(list) && list.some((s) => s?.sessionId?.toLowerCase() === targetSid)) {
                    continue;
                  }
                  scheduleRefresh(h);
                }
              }
              break;
            }
            case 'automation:task-changed':
            case 'automation:run-updated':
            case 'automation:runs-deleted':
            case 'automation:summary':
              useAutomationStore.getState().handleWsEvent(data);
              break;
            // r151a:审核状态(切换 provider / 改审核模型后服务端推)与第三方 auto 总开关变化。
            case 'auto-audit':
              useStore.getState().setAutoAuditStatus?.(data.status);
              break;
            case 'third-party-auto':
              useStore.getState().setThirdPartyAutoEnabled?.(data.enabled);
              break;
            case 'busy-send-mode':
              useStore.getState().applyRemoteBusySendMode?.(data.value);
              break;
            // r193:「发送时直接带上图片」开关被改了(可能是别的窗口)。设置页打开着就跟着变;没打开没人听,不做事。
            case 'image-inline':
              if (typeof data.enabled === 'boolean') window.dispatchEvent(new CustomEvent('cgui:image-inline', { detail: { enabled: data.enabled } }));
              break;
            // r312:「禁用模型响应压缩」开关多窗口实时同步。
            case 'disable-response-compression':
              if (typeof data.enabled === 'boolean') window.dispatchEvent(new CustomEvent('cgui:disable-response-compression', { detail: { enabled: data.enabled } }));
              break;
            // r344:「派子代理前先询问我」开关多窗口实时同步。
            case 'subagent-spawn-approval':
              if (typeof data.enabled === 'boolean') window.dispatchEvent(new CustomEvent('cgui:subagent-spawn-approval', { detail: { enabled: data.enabled } }));
              break;
            // r362: 本机浏览器偏好变更通知（仅服务端 broadcastLocalOnly 推送，前端按 isLocal 守卫消费）。
            case 'browser-prefs-changed':
              window.dispatchEvent(new CustomEvent('cgui:browser-prefs-changed'));
              break;
            // r298:「允许联网获取同步歌词（lrclib.net）」开关经模块私有通道跨窗口实时同步（防皮肤伪造全局事件）。
            case 'media-lyrics':
              if (typeof data.enabled === 'boolean') syncMediaLyricsEnabled(data.enabled);
              break;
            case 'provider-change':
              // ~/.claude/settings.json changed (e.g. `cc switch`). Tell any
              // component that cares to refetch — handled via a window event so
              // we don't have to thread refetch callbacks through state.
              // W3①:server 带 provider 指纹时,与上次比较 —— 指纹真的变了(终端
              // cc switch 等 GUI 之外的切换)才清模型钉选 + 推进 providerEpoch,
              // 与 GUI 内切换的失效语义对齐;首次见到指纹只记录不清(避免误伤)。
              try {
                const fp = data.providerFp;
                if (fp) {
                  const prev = localStorage.getItem('cgui-provider-fp');
                  if (prev && prev !== fp) useStore.getState().clearModelOverrides?.();
                  localStorage.setItem('cgui-provider-fp', fp);
                }
              } catch {}
              window.dispatchEvent(new CustomEvent('cgui:provider-change', {
                detail: { providerFp: data.providerFp || null },
              }));
              break;
            case 'session-peers':
              // r319: 同一会话被多宿主/多窗口同时打开时的实时连接数通知（仅接收当前仍在聚焦列表中的会话，忽略迟到帧）
              if (
                typeof data.sessionId === 'string'
                && Number.isFinite(Number(data.peers))
                && latestFocusSessionIds.includes(data.sessionId)
              ) {
                const peers = Math.max(0, Number(data.peers));
                latestPeersBySession.set(data.sessionId, peers);
                window.dispatchEvent(new CustomEvent('cgui:session-peers', {
                  detail: { sessionId: data.sessionId, peers },
                }));
              }
              break;
            case 'file-change':
              // When a .jsonl session log changes/appears under ~/.claude/projects/,
              // tell the sidebar to silent-refresh the project's session list.
              // This is what makes a newly-spawned session appear in history
              // immediately (instead of waiting for the post-chat setTimeout).
              // 兼容 Windows 反斜杠路径(chokidar 在 Windows 上发回 `\projects\`),
              // 此前只检查 `/projects/` → Windows 端新会话出现后侧栏列表不刷新。
              if (typeof data.path === 'string'
                  && (data.path.includes('/projects/') || data.path.includes('\\projects\\'))
                  && data.path.endsWith('.jsonl')) {
                const segs = data.path.split(/[/\\]/).filter(Boolean);
                const baseName = segs[segs.length - 1] || '';
                const changedSid = baseName.endsWith('.jsonl') ? baseName.slice(0, -'.jsonl'.length) : '';
                const stWs = useStore.getState();
                const subIdx = segs.lastIndexOf('subagents');
                const parentSid = (subIdx >= 1 && segs[subIdx - 1] && segs[subIdx - 1] !== 'projects') ? segs[subIdx - 1] : '';
                if ((changedSid && (stWs.isSessionPendingDelete?.(changedSid) || isRecentlyDeleted(changedSid)))
                    || (parentSid && (stWs.isSessionPendingDelete?.(parentSid) || isRecentlyDeleted(parentSid)))) {
                  break;
                }
                // r364: 任何会话文件（含 subagents/<agent>.jsonl）落盘变动同步将前端内存缓存对应会话与母会话标脏（跨平台按 [/\\] 切段）
                if (changedSid) stWs.markSessionHistoryDirty?.(changedSid);
                if (parentSid) stWs.markSessionHistoryDirty?.(parentSid);
                window.dispatchEvent(new CustomEvent('cgui:sessions-changed', {
                  detail: { path: data.path, internal: data.guiManaged === true },
                }));
              }
              break;
            case 'session-updated':
              if (typeof data.sessionId === 'string' && data.sessionId) {
                useStore.getState().markSessionHistoryDirty?.(data.sessionId, data.projectHash || null);
              }
              break;
            case 'project-file-change':
              // 项目工作目录文件变动(server /api/files/watch 的递归 watcher,已 500ms
              // 聚合)。转成 window 事件让 FileExplorerPanel 刷新已展开目录。
              window.dispatchEvent(new CustomEvent('cgui:project-file-change', {
                detail: { root: data.root, paths: data.paths || [] },
              }));
              break;
            case 'permission:request':
              handlePermissionRequest(data.request);
              break;
            case 'permission:resolved':
              useStore.getState().removePendingPermission(data.id);
              break;
            case 'cu:grant-token':
              // r154:电脑操控面板凭证(连接建立时对本连接单发一次;重连收到新值直接覆盖)。只放内存。
              setCuGrantToken(data.token);
              {
                const stTok = useStore.getState();
                const sids = new Set();
                for (const p of (stTok.paneSessions || [])) {
                  if (p?.sessionId && !p.draft) sids.add(p.sessionId);
                }
                for (const sid of sids) {
                  void stTok.fetchSubsessionProposals?.(sid, { silent: true });
                }
              }
              break;
            case 'cu:access-request':
            case 'cu:access-resolved':
              // r250 T5:电脑操控确认卡事件转给对话区底部的 CuAccessCard(按会话过滤)。
              window.dispatchEvent(new CustomEvent(`cgui:${data.type}`, { detail: data.payload || data }));
              break;
            case 'custom-titles':
              // Another device renamed a session. Adopt the server's full map
              // so titles converge live (no refresh needed).
              useStore.getState().applyRemoteTitles(data.titles || {});
              break;
            case 'auto-titles':
              // W4:AI 自动标题在任一端生成后,所有端实时收敛。
              useStore.getState().applyRemoteAutoTitles(data.titles || {});
              break;
            case 'sidebar-view':
              // r13-②:侧栏分组/排序偏好任一端改动后全端收敛。
              useStore.getState().applyRemoteSidebarView(data);
              break;
            case 'display-name':
              // r11-⑫:称呼(prefs.displayName)任一端改动后全端收敛(Home 问候即时更新)。
              useStore.getState().applyRemoteDisplayName(data.displayName);
              break;
            case 'context-1m':
              // 1M 上下文会话标记(服务端持久化)在任一端改动后全端收敛。
              useStore.getState().applyRemoteContext1m(data.sessions || {});
              break;
            case 'session-sync':
              // 审计批A2:会话级偏好(权限档/模型 pin/力度 pin)任一端改动后全端收敛。
              // 提交中的键不被覆盖(store 内 in-flight 记账),不打断用户手上操作。
              useStore.getState().applyRemoteSessionSync(data);
              break;
            case 'pinned': {
              // r10-11/r302:置顶(项目/会话)变更广播——先收敛再基于收敛后的 pinnedSessions 判定是否缺失元数据。
              const st = useStore.getState();
              st.applyPinned(data);
              const nextSt = useStore.getState();
              const meta = nextSt.pinnedSessionMeta || {};
              const needMeta = Array.isArray(nextSt.pinnedSessions)
                && nextSt.pinnedSessions.some((sid) => typeof sid === 'string' && !Object.hasOwn(meta, sid));
              if (needMeta) void nextSt.hydratePinned?.({ includeMeta: true });
              break;
            }
            case 'skins-changed':
              // r26-D7(契约 C-D7):皮肤在他端被删 → 若当前正用着它,静默回默认
              // (否则图标 mask 404 变实心方块,要到下次 reconcile 才自愈)。
              // payload 形状固定 { type:'skins-changed', deletedId }。
              try {
                if (data.deletedId && getSkinState().id === data.deletedId) deactivateSkin();
              } catch {}
              break;
            case 'hidden-projects':
              // r26-I2(契约 C-I2):隐藏项目任一端改动后全端收敛。
              // payload 形状固定 { type:'hidden-projects', hidden }。
              useStore.getState().applyHiddenProjects(data.hidden);
              break;
            case 'repair-hint':
              // r10-12:官方 400 空内容块的服务端体检结果。result 后 0ms finalize 会关 SSE,
              // 异步体检多数经此 WS 兜底到达;SessionDetail 监听按 sessionId 入位(keyed 无串扰)。
              window.dispatchEvent(new CustomEvent('cgui:repair-hint', { detail: data }));
              break;
            case 'task-notification-bg':
              // 停止链路 #3:回合间(无活跃 SSE)到达的子代理权威终态通知,server 经全局
              // WS 兜底送达。App.jsx 顶层监听此事件按 tool_use_id 调 finalizeAgent(幂等,
              // 终态守卫防重;SSE 在线时通知走原 SSE 路径,server 不广播此类型)。
              window.dispatchEvent(new CustomEvent('cgui:task-notification-bg', { detail: data }));
              break;
            case 'queue-lifecycle':
              // r223(接口 3.6、3.9.5):交给命令行排队的消息状态变了(queued / started / completed / cancelled)。App.jsx 顶层一处
              // 监听:按事件里的 sessionId 与编号改状态库里的排队条目(全部会话,不读当前选中会话),再通知显示该会话的窗格。
              window.dispatchEvent(new CustomEvent('cgui:queue-lifecycle', { detail: data }));
              break;
            case 'subagent-usage-bg':
              // 直播补齐(2026-09-13):子代理完成时服务端定向读来的金额条目,在【无活跃
              // SSE】时经此类型兜底(跨回合跑完的后台子代理正走这条)。与同批的终态通知
              // 分开:那个事件在客户端会调 finalizeAgent,这里只写金额不动状态。
              window.dispatchEvent(new CustomEvent('cgui:subagent-usage-bg', { detail: data }));
              break;
            case 'prompt-suggestion-bg': {
              // 输入预测兜底(批K K2) + r372 异步旁路建议：按 data.sessionId（大小写无关）守卫删除态与活跃流式态，防迟到建议污染。
              const sugSid = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
              if (!sugSid) break;
              const sugLow = sugSid.toLowerCase();
              const stSug = useStore.getState();
              if (stSug.isSessionPendingDelete?.(sugSid) || isRecentlyDeleted(sugSid)) break;
              let isSidRunning = false;
              if (stSug.runningSessionIds instanceof Set) {
                for (const rid of stSug.runningSessionIds) {
                  if (typeof rid === 'string' && rid.trim().toLowerCase() === sugLow) {
                    isSidRunning = true;
                    break;
                  }
                }
              }
              if (!isSidRunning && stSug.sdkSessionStateBySid && typeof stSug.sdkSessionStateBySid === 'object') {
                for (const [k, v] of Object.entries(stSug.sdkSessionStateBySid)) {
                  if (k.trim().toLowerCase() !== sugLow) continue;
                  const stateStr = typeof v === 'string' ? v : v?.state;
                  if (stateStr === 'running' || stateStr === 'requires_action') {
                    isSidRunning = true;
                  }
                  break;
                }
              }
              if (isSidRunning) break;
              useStore.getState().setPromptSuggestionFor(data.sessionId, data.suggestion);
              break;
            }
            case 'input-predict-prefs':
              // r372: 输入预测增强偏好跨窗口实时同步。
              window.dispatchEvent(new CustomEvent('cgui:input-predict-prefs', { detail: data }));
              break;
            case 'control-feed:updated':
              // r377: 总控推送更新与每日金句摘要变更轻量广播。
              window.dispatchEvent(new CustomEvent('cgui:control-feed-updated', { detail: data }));
              break;
            case 'workflow-progress-bg':
              // r114:工作流跨回合在后台跑时(回合的 SSE 已关),CLI 仍每 ~10s 往父流推
              // 一份全量阶段/助手表。服务端只在【无 SSE 监听】时经此类型兜底广播,
              // App.jsx 顶层监听按 tool_use_id 落条目(缺条目时按广播的会话归属补建一条
              // 最小形态的 —— 刷新/重开后条目随内存丢了,见 utils/workflowEntry.js)。
              window.dispatchEvent(new CustomEvent('cgui:workflow-progress-bg', { detail: data }));
              break;
            case 'background-tasks':
              // 批A:服务端按 CLI 的 background_tasks_changed(全量存活集快照)对完账后广播。
              // App.jsx 顶层监听:settled 的直接收尾,本会话不在集内的僵尸卡剪掉。纯 UI 收敛,
              // 不驱动任何停止动作。卡片可能属于已切走/已关的窗格,那些窗格没有 SSE 通道,
              // 所以必须走全局 WS 而不是流内事件。
              window.dispatchEvent(new CustomEvent('cgui:background-tasks', { detail: data }));
              break;
            case 'usage-updated':
              // 用量统计的后台重算落地了(磁盘回放期间的旧值已被换掉)。UsagePanel
              // 监听此事件静默重取,不必等"最多 30 秒"那一轮轮询才收敛。
              window.dispatchEvent(new CustomEvent('cgui:usage-updated'));
              break;
            case 'plugins-changed':
              // r318: 插件变更或热重载完成广播，驱动斜杠命令、插件面板、扩展市场与子代理面板联动刷新。
              window.dispatchEvent(new CustomEvent('cgui:plugins-changed', { detail: data }));
              break;
            case 'mcp-synced':
              // r353: MCP 后台健康检查与同步完成广播，驱动前端静默刷新并收敛 syncing 态。
              window.dispatchEvent(new CustomEvent('cgui:mcp-synced', { detail: data }));
              break;
            case 'plugins-available-synced':
              // r353: 含自添市场或过期磁盘快照的插件市场后台合并完成广播（仅本机下发），驱动本机前端静默刷新。
              window.dispatchEvent(new CustomEvent('cgui:plugins-available-synced', { detail: data }));
              break;
            case 'cli-installer-changed':
              // r327: 托管 CLI 安装/激活切换/卸载跨标签页状态联动广播（标记 fromWs 防前端事件自激循环）。
              window.dispatchEvent(new CustomEvent('cgui:cli-status-changed', { detail: { ...data, fromWs: true } }));
              break;
            case 'tunnel:status':
              // r335: 公网加密隧道状态实时推送（仅本机客户端收到）。
              window.dispatchEvent(new CustomEvent('cgui:tunnel-status', { detail: data.status }));
              break;
            case 'session-state': {
              // r363 M2: SDK 会话实时状态推送（running / requires_action / idle），单调递增 wsSeq 防重连对账倒灌与 idle 复活。
              const sid = typeof data.sessionId === 'string' ? data.sessionId : '';
              const state = data.state;
              const projectHash = typeof data.projectHash === 'string' && data.projectHash ? data.projectHash : null;
              if (!sid || !['idle', 'running', 'requires_action'].includes(state)) break;
              const st = useStore.getState();
              if (state !== 'idle' && (st.isSessionPendingDelete?.(sid) || isRecentlyDeleted(sid))) break;
              st.applyWsSessionState?.({ sessionId: sid, state, projectHash });
              if (state !== 'idle') {
                const loaded = findLoadedSession(useStore.getState(), sid, projectHash);
                if (!loaded) {
                  if (projectHash) {
                    void useStore.getState().fetchSessionsForPanel?.(projectHash);
                  } else {
                    if (pendingSdkMetaTimer) clearTimeout(pendingSdkMetaTimer);
                    pendingSdkMetaTimer = setTimeout(() => {
                      pendingSdkMetaTimer = null;
                      void fetchAndReconcileSdkSessionStates();
                    }, 300);
                  }
                }
              }
              break;
            }
            case 'sessions-batch-changed':
              // r363 M2: 批量归档/恢复/删除单次聚合变更通知，驱动受影响工作区静默刷新一次。
              window.dispatchEvent(new CustomEvent('cgui:sessions-batch-changed', {
                detail: {
                  action: typeof data.action === 'string' ? data.action : '',
                  projectHashes: Array.isArray(data.projectHashes) ? data.projectHashes : [],
                  sessionIds: Array.isArray(data.sessionIds) ? data.sessionIds : [],
                },
              }));
              break;
            case 'turn-complete': {
              // T2: 非聚焦会话回合完成 → 顶部悬浮提醒(标题+摘要,5s,点击跳转)。
              // 由服务端广播驱动 —— 切走会话时前端的 SSE fetch 已被切会话 effect
              // abort,流闭包末尾的完成代码永远到不了,只能依赖服务端信号。
              const st = useStore.getState();
              const sid = data.sessionId;
              if (!sid) break;
              // r68:回合真结束 ⇒ 该会话的直播快照作废(历史已全量,再种回就是双份)。
              // 这条广播是唯一可靠信号:服务端在 result 时无条件发,不依赖本端有没有 SSE 在线。
              dropStreamSnapshot(sid);
              // r363: 已永久删除或删除中的会话忽略晚到的回合完成广播，避免触发 404 拉取与误标未读
              if (st.isSessionPendingDelete?.(sid) || isRecentlyDeleted(sid)) break;
              // CM-3:任何回合完成都刷新侧栏会话列表 —— 新会话的首个回合在此被广播到**所有**
              // 连接的客户端(手机/电脑),于是另一端无需"退出再进项目"就能看到新会话。
              // 原来只靠文件 watcher 轮询(2.5s、大目录易漏/滞后),跨设备常不刷新(用户报告)。
              window.dispatchEvent(new CustomEvent('cgui:sessions-changed', { detail: { projectHash: data.projectHash || null } }));
              const focused = st.paneSessions[st.activeTabIndex]?.sessionId;
              if (sid === focused) break; // 正在看的会话,回复就在眼前,不打扰
              // r302: 非聚焦会话完成时同步记录完成未读与 projectHash，保证折叠工作区也能被「待处理 / 未读」精准反查。
              completionTracker.markCompletedUnread(sid, data.projectHash || null);
              // r194:会话对象按编号到已加载的会话列表里找,找不到先拉所在工作区的列表再找(见文件顶部)。
              void pushTurnCompleteToast(sid, data);
              break;
            }
          }
        } catch {}
      };

      ws.onclose = (ev) => {
        clearPongTimer();
        if (activeWsForFocus === ws) {
          activeWsForFocus = null;
          clearSessionPeersCache();
        }
        if (cancelled) return;
        // r335: 隧道关闭/紧急熔断/踢下线/会话过期导致服务端以 4001/session_revoked 断开，
        // 立即终止退避重连风暴并通知 App 切回登录页显示清晰原因。
        if (ev?.code === 4001 || ev?.reason === 'session_revoked') {
          sessionRevoked = true;
          if (reconnectRef.current) {
            clearTimeout(reconnectRef.current);
            reconnectRef.current = null;
          }
          window.dispatchEvent(new CustomEvent('cgui:session-revoked', {
            detail: { code: ev?.code || 4001, reason: ev?.reason || 'session_revoked' },
          }));
          return;
        }
        reconnectRef.current = setTimeout(connect, 3000);
      };

      ws.onerror = () => {
        clearPongTimer();
        try { ws.close(); } catch {}
      };
    }

    connect();

    // 心跳探活:每 25s 发应用层 ping(服务端回 pong,onmessage 刷新 lastMsgRef)。
    // 到点检查距上次任何入站消息 >40s(≥1 个 ping 周期无回音)→ 判定半死连接,
    // 主动 close 触发既有 onclose 3s 重连。CONNECTING/CLOSED 状态不动。
    // A3 节流防误杀:窗口最小化 >5min 后浏览器把定时器节流到 ~60s+,tick 间连
    // ping 都没发过,"40s 无消息"必然成立 → 误杀健康连接。记录 lastTickAt,本次
    // tick 距上次实际间隔 >35s(被节流的实锤)则本轮跳过判死、仍照常 ping+对账;
    // 只有本轮间隔正常(说明 ping 确实按周期发过)且仍 >40s 无入站才判死。
    // r398 M5: 主 /ws 健康存活（OPEN、非待 Tauri 认证、最近 35s 有入站且无 8s pong 超时）时
    // 跳过 25s 周期内的 /api/permissions/pending 冗余轮询；发 ping 后 8s 内无入站则立即快检兜底。
    let lastTickAt = Date.now();
    const hb = setInterval(() => {
      if (cancelled) return;
      const now = Date.now();
      const tickGap = now - lastTickAt;
      lastTickAt = now;
      const ws = wsRef.current;
      const wsHealthy = isWsConnectionHealthy({
        readyState: ws?.readyState,
        tauriAuthPending: Boolean(ws?._cguiTauriAuthPending),
        pongTimedOut: pongTimedOutRef.current,
        lastMsgAt: lastMsgRef.current,
        now,
      });
      if (!wsHealthy) {
        refetchPendingPermissions();
      }
      if (!ws || ws.readyState !== 1) return;
      if (ws._cguiTauriAuthPending) return;
      if (tickGap <= 35_000 && now - lastMsgRef.current > 40_000) {
        clearPongTimer();
        try { ws.close(); } catch {}
        return;
      }
      sendPingWithPongCheck(ws);
    }, 25_000);

    // 手机切回前台:后台期间 WS 多被系统冻结/掐死且无事件,interval 也被暂停。
    // 立即处置:已死 → 马上重连(不等 3s 定时器);还开着 → 发 ping 探活 + 补拉
    // 错过的权限卡(半死连接随后会被心跳判死重连)。
    const onVisible = () => {
      if (cancelled || sessionRevoked || document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      if (!ws || ws.readyState === 2 || ws.readyState === 3) { // CLOSING/CLOSED/无
        // 判官建议1:先摘掉老 socket 的 onclose 再重连 —— 否则切前台时老 socket 的
        // onclose 事件可能在 connect() 之后补触发、再排一个 3s 重连定时器;弱网下新
        // 连接握手 >3s 时定时器先响 → 双连接(重复广播/toast)。摘掉后彻底无竞态。
        clearPongTimer();
        if (ws) {
          if (activeWsForFocus === ws) {
            activeWsForFocus = null;
            clearSessionPeersCache();
          }
          ws.onclose = null;
          try { ws.close(); } catch {}
        }
        if (reconnectRef.current) { clearTimeout(reconnectRef.current); reconnectRef.current = null; }
        connect();
      } else if (ws.readyState === 1) {
        if (ws._cguiTauriAuthPending) return;
        sendPingWithPongCheck(ws);
        refetchPendingPermissions();
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      clearInterval(hb);
      clearPongTimer();
      document.removeEventListener('visibilitychange', onVisible);
      if (reconnectRef.current) {
        clearTimeout(reconnectRef.current);
        reconnectRef.current = null;
      }
      for (const t of sbRefreshTimers.values()) clearTimeout(t);
      sbRefreshTimers.clear();
      if (pendingSdkMetaTimer) {
        clearTimeout(pendingSdkMetaTimer);
        pendingSdkMetaTimer = null;
      }
      if (wsRef.current) {
        if (activeWsForFocus === wsRef.current) {
          activeWsForFocus = null;
          clearSessionPeersCache();
        }
        wsRef.current.onclose = null; // prevent reconnect after unmount
        try { wsRef.current.close(); } catch {}
      }
    };
  }, [setCurrentModel, enabled, authEpoch]);

  return wsRef;
}
