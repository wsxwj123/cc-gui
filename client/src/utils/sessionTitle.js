// 会话标题的优先级链在 server/utils/session-title.js(前后端共用一份,服务端的跨会话目标列表也用它),
// 这里只转出;改优先级去那边改。
import { resolveSessionTitle } from '../../../server/utils/session-title.js';

export { resolveSessionTitle };

// r194:同一个会话在完成浮条、会话标题、顶栏、侧栏要显示同一个名字。
// 会话名有两个来源(会话记录里的 custom-title → 列表项的 customTitle;偏好里的 customTitles),
// 列表项上的优先。所以显示什么取决于手里拿的是哪一份会话对象:侧栏拿的是最新列表项,
// 而浮条 / 会话标题 / 顶栏手里的常常是只有编号的对象(从浮条、后台代理面板打开),
// 或打开那一刻存下的旧快照(之后改了名)。收口办法:凡是要显示会话名的地方,
// 先按会话编号到已加载的会话列表里找最新的那一项,找到就用它解析,找不到才用手里的对象。

// 按会话编号找已加载的列表项:先找它所在工作区那一组 sessionsByProject[projectHash],
// 再找旧单值槽 sessions(当前选中工作区),再找其余各组;都没有返回 null。
// 没有会话编号(草稿)返回 null。只读不写,不新建对象。
function ownMapGet(map, key) {
  if (!map || typeof map !== 'object' || typeof key !== 'string' || !key) return undefined;
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export function findLoadedSession(st, sessionId, projectHash) {
  if (!st || !sessionId) return null;
  const byProject = (st.sessionsByProject && typeof st.sessionsByProject === 'object') ? st.sessionsByProject : {};
  const findIn = (list) => (Array.isArray(list) ? (list.find((x) => x && x.sessionId === sessionId) || null) : null);
  if (projectHash && Object.hasOwn(byProject, projectHash)) {
    const own = findIn(byProject[projectHash]);
    if (own) return own;
  }
  const fromSlot = findIn(st.sessions);
  if (fromSlot) return fromSlot;
  for (const hash of Object.keys(byProject)) {
    if (hash === projectHash) continue;
    const hit = findIn(byProject[hash]);
    if (hit) return hit;
  }
  return null;
}

// 按会话编号解析会话名(与侧栏同口径):已加载列表里最新的那一项优先,找不到用手里的对象。
// 返回字符串(基元),可以直接放进 zustand 选择器 —— 不新建对象,值没变就不触发重渲染;
// 选择器读了列表与两张标题表,列表刷新 / 改名后跟着变。
export function resolveLatestSessionTitle(st, session) {
  const sid = session?.sessionId;
  if (!sid) return resolveSessionTitle(session, undefined, undefined);
  const latest = findLoadedSession(st, sid, session.projectHash);
  return resolveSessionTitle(latest || session, ownMapGet(st?.customTitles, sid), ownMapGet(st?.autoTitles, sid));
}

// r325b C5: 判定独立打开的会话是否为子代理会话，并反查其主会话对象与实时标题。
// 严格使用 Object.hasOwn 查表防原型污染（constructor / toString / __proto__），
// 并按 [/\\] 切分兼容 Windows 反斜杠 filePath。
export function resolveSubagentBreadcrumb(st, session) {
  if (!session || typeof session !== 'object') return null;
  const sid = typeof session.sessionId === 'string' ? session.sessionId : '';
  const isSubagent = Boolean(
    session.isSubagent
    || session.parentSessionId
    || (sid && /^agent-/.test(sid)),
  );
  if (!isSubagent) return null;

  const byProject = (st?.sessionsByProject && typeof st.sessionsByProject === 'object') ? st.sessionsByProject : {};
  let parentSessionId = typeof session.parentSessionId === 'string' && session.parentSessionId ? session.parentSessionId : '';
  let parentSession = parentSessionId ? findLoadedSession(st, parentSessionId, session.projectHash) : null;

  if (!parentSession && sid) {
    const matchInList = (list) => {
      if (!Array.isArray(list)) return null;
      for (const s of list) {
        if (!s || !Array.isArray(s.subagents)) continue;
        if (s.subagents.some((sub) => sub && sub.sessionId === sid)) return s;
      }
      return null;
    };
    if (session.projectHash && Object.hasOwn(byProject, session.projectHash)) {
      parentSession = matchInList(byProject[session.projectHash]);
    }
    if (!parentSession) parentSession = matchInList(st?.sessions);
    if (!parentSession) {
      for (const hash of Object.keys(byProject)) {
        if (hash === session.projectHash) continue;
        parentSession = matchInList(byProject[hash]);
        if (parentSession) break;
      }
    }
    if (parentSession?.sessionId) parentSessionId = parentSession.sessionId;
  }

  if (!parentSessionId) {
    const fp = typeof session.filePath === 'string' ? session.filePath : '';
    const m = fp.match(/[/\\]([^/\\]+)[/\\]subagents[/\\]/i);
    if (m && m[1]) {
      parentSessionId = m[1];
      parentSession = findLoadedSession(st, parentSessionId, session.projectHash);
    }
  }

  let parentTitle = '';
  if (parentSession) {
    parentTitle = resolveLatestSessionTitle(st, parentSession);
  } else if (parentSessionId) {
    const ct = ownMapGet(st?.customTitles, parentSessionId);
    const at = ownMapGet(st?.autoTitles, parentSessionId);
    if (typeof ct === 'string' && ct.trim()) parentTitle = ct.trim();
    else if (typeof at === 'string' && at.trim()) parentTitle = at.trim();
  }
  if (!parentTitle && typeof session.parentTitle === 'string' && session.parentTitle.trim()) {
    parentTitle = session.parentTitle.trim();
  }
  if (!parentTitle) parentTitle = '主会话';

  return {
    isSubagent: true,
    parentSessionId,
    parentSession,
    parentTitle,
  };
}

// r11-⑪:会话行单行化(只显状态点+标题+置顶角标)后,模型/消息数/子任务数/时间
// 收进行的原生 title tooltip。纯函数组装,缺项跳过;model 剥 [1m] 后缀(与徽章同口径)。
export function sessionRowTooltip({ model, messageCount, subagentCount, timeText, projectName, worktreeBranch } = {}) {
  const parts = [];
  const pn = typeof projectName === 'string' ? projectName.trim() : '';
  if (pn) parts.push(pn);
  const wb = typeof worktreeBranch === 'string' ? worktreeBranch.trim() : '';
  if (wb) parts.push(`Worktree: ${wb}`);
  const m = typeof model === 'string' ? model.replace(/\[1m\]/i, '').trim() : '';
  if (m) parts.push(m);
  if (Number.isFinite(messageCount)) parts.push(`${messageCount} 条消息`);
  if (Number.isFinite(subagentCount) && subagentCount > 0) parts.push(`${subagentCount} 个子任务`);
  if (timeText) parts.push(timeText);
  return parts.join(' · ');
}
