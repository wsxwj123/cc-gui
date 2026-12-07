// r217 各 spec 共用:文案常量、页面请求记录、发送 / 回退预览 / 提交 / 读历史 / 等一轮跑完。只走隔离后端的公开接口与页面。
import crypto from 'node:crypto';
import { expect } from '@playwright/test';
import { api, userCards } from './runtime.mjs';
import { readFile, recordsOf, seedSession, writeScenario, requestAbort, uniqueTag } from './fixtures.mjs';

export const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
export const REASONS = {
  REJECTED: '原因：命令行拒绝了这次回退（要丢弃的部分含有这一轮之外的内容，例如回合中途并入的消息）。',
  BEFORE_COMPACT: '原因：这条消息在最近一次压缩之前，命令行只能从压缩之后续接。',
  UNSUPPORTED: '原因：当前命令行版本不支持原生回退，请升级到 2.1.318 或更新的版本。',
  UNCONFIRMED: '原因：命令行没有确认这次回退，请稍后再试。',
  MISMATCH: '原因：命令行与 CC-GUI 对当前对话的判断不一致，请重新打开这个会话后再试。',
  VIEW_STALE: '原因：会话里有页面还没显示的新内容，请重新打开这个会话后再回退。',
};
export const REJECT_TEXT = 'Resume rejected by --resume-drops-turn: r217 测试用拒绝文案';
// r228:检查点条目不再有快照编号(接口 3.1.5)。失败句接口没有给出全文,按子句认;压缩之前只还原文件的成功句见接口 3.1.3(句末带句号)。
export const cpFailNotice = () => '会话回退没有完成，文件与对话都保持原样。';
export const cpFileOnlyNotice = () => '已回到检查点：文件已还原，对话保持原样（这条检查点在最近一次压缩之前）。';
export const COMPACT_CONFIRM = '这条检查点在最近一次压缩之前，对话不能回退。只还原文件吗？';
export const REWIND_CLEARED = '回退没有生效：命令行没有按回退点续接，对话已恢复为回退前的内容，这条消息没有发出。';
export const cardCount = (page, text) => userCards(page).filter({ hasText: text }).count();

const isChatReq = (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat';
/** 记录页面发出的 POST /api/chat 请求体与应答(状态 + JSON)。 */
export function trackChat(page) {
  const rec = { bodies: [], responses: [] };
  page.on('request', (r) => { if (isChatReq(r)) { let b = null; try { b = JSON.parse(r.postData() || 'null'); } catch { /* 非 JSON */ } rec.bodies.push(b); } });
  page.on('response', async (res) => {
    if (!isChatReq(res.request())) return;
    let j = null; try { j = await res.json(); } catch { /* 无正文 */ }
    rec.responses.push({ status: res.status(), json: j });
  });
  return rec;
}

let EPOCH = null;
export async function chatBody(ctx, prompt, extra = {}) {
  if (!EPOCH) EPOCH = (await api('GET', '/api/health')).json.serverEpoch;
  return { prompt, clientTurnId: `ct${crypto.randomBytes(5).toString('hex')}`, serverEpoch: EPOCH, sessionId: ctx.sid, cwd: ctx.workspace, model: 'claude-sonnet-4-6', permissionMode: 'default', globalRead: true, keepAlive: true, promptSuggestions: 'auto', genui: true, ...extra };
}
export const chat = async (ctx, prompt, extra) => api('POST', '/api/chat', await chatBody(ctx, prompt, extra));
export const trim = (ctx, body) => api('POST', `/api/sessions/${ctx.sid}/trim`, { projectHash: ctx.hash, ...body });
export const messagesOf = (ctx, qs = '') => api('GET', `/api/sessions/${ctx.sid}/messages?projectHash=${encodeURIComponent(ctx.hash)}${qs}`);
export const newMsgUuid = () => crypto.randomUUID();

/** 重试 SESSION_RUNNING(提示建议开着时,服务端收到结果后最多再等约 4 秒才结算这一轮),有上限。 */
async function retrying(fn, ms = 14_000) {
  const end = Date.now() + ms;
  let r = await fn();
  while (r.status === 409 && r.json && r.json.code === 'SESSION_RUNNING' && Date.now() < end) { await sleepMs(300); r = await fn(); }
  return r;
}
/** 预览 + 提交。anchor 如 { uuid },extra 如 { seenUuids, probe }。返回 { pv, sub }(预览不是 200 时 sub 为 null)。 */
export async function previewAndCommit(ctx, anchor, extra = {}) {
  const pv = await retrying(() => trim(ctx, { ...anchor, dryRun: true, ...extra }));
  if (pv.status !== 200) return { pv, sub: null };
  const { probe: _probe, ...rest } = extra;
  const sub = await retrying(() => trim(ctx, { ...anchor, ...rest, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken }));
  return { pv, sub };
}
/** 等假命令行把 text 这一轮跑完(会话记录里出现该提问行之后的 last-prompt)。 */
export async function waitRoundOver(ctx, text) {
  await expect.poll(() => {
    const recs = recordsOf(readFile(ctx));
    const at = recs.findIndex((r) => r && r.type === 'user' && r.message && r.message.content === text);
    return at >= 0 && recs.slice(at).some((r) => r && r.type === 'last-prompt');
  }, { message: `「${text}」这一轮应跑完`, timeout: 30_000 }).toBe(true);
}
/** 接口类用例:建一个全新工作区与会话,写场景,收场让假命令行把遗留回合收尾。 */
export const withApiCtx = (fn, opts, scenario) => async () => {
  const ctx = seedSession(uniqueTag(), opts);
  try { writeScenario(scenario || { chunkCount: 3, chunkIntervalMs: 100 }); await fn(ctx); } finally { requestAbort(ctx.workspaceName); }
};
export const sha256 = (t) => crypto.createHash('sha256').update(t).digest('hex');
