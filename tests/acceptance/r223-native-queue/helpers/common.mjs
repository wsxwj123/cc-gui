// r223 各 spec 共用:接口调用、等待、记录读取。只走隔离后端的公开接口与页面。
import { expect } from '@playwright/test';
import { api } from './runtime.mjs';
import { seedSession, recordsOf, rid, uniqueTag, stdinLog, turnLog, controlLog, writeScenario, sleepMs } from './fixtures.mjs';
export { sleepMs, rid };

export const E = {
  INV_Q: '排队请求参数无效', INV_W: '撤回请求参数无效', INV_P: '并入请求参数无效', INV_S: '核对请求参数无效',
  WITHDRAWN: '这条消息已经回退，没有交给命令行', CONFLICT: '排队编号冲突', NOACTIVE: '当前没有在运行的回合',
  STARTED: '这条消息命令行已经开始处理', UNCONFIRMED: '没能确认撤回结果，消息仍在命令行队列中', UNKNOWN_ITEM: '服务端没有这条消息的交付记录',
  QTR: '命令行正在处理排队的消息，这条消息留在队列中',
};
export const err = (code, error) => ({ ok: false, code, error });

export async function chat(ctx, prompt, extra = {}) {
  const epoch = (await api('GET', '/api/health')).json.serverEpoch;
  return api('POST', '/api/chat', { prompt, clientTurnId: `ct${rid().slice(0, 10)}`, serverEpoch: epoch, sessionId: ctx.sid, cwd: ctx.workspace, model: 'claude-sonnet-4-6', permissionMode: 'default', globalRead: true, keepAlive: true, promptSuggestions: 'auto', genui: true, messageUuid: rid(), ...extra });
}
export const queue = (ctx, uuid, content) => api('POST', '/api/chat/queue', { sessionId: ctx.sid, uuid, content });
export const withdraw = (ctx, uuids) => api('POST', '/api/chat/queue/withdraw', { sessionId: ctx.sid, uuids });
export const promote = (ctx, uuid, newUuid, content) => api('POST', '/api/chat/queue/promote', { sessionId: ctx.sid, uuid, newUuid, content });
export const status = (ctx, uuids, extra = {}) => api('POST', '/api/chat/queue/status', { sessionId: ctx.sid, cwd: ctx.workspace, since: Date.now() - 600_000, uuids, ...extra });
export const messagesOf = (ctx) => api('GET', `/api/sessions/${ctx.sid}/messages?projectHash=${encodeURIComponent(ctx.hash)}`);

/** 提问行(用户真正说的话):排除工具结果、元记录、中断标记、本地命令输出。 */
export function promptRows(ctx) {
  return recordsOf(ctx).filter((r) => {
    if (r.type !== 'user' || r.isMeta || r.isCompactSummary) return false;
    const c = r.message && r.message.content;
    const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => (b && b.text) || '').join('') : '');
    if (Array.isArray(c) && c.every((b) => b && b.type === 'tool_result')) return false;
    return t.trim() !== '' && !/^(\[Request interrupted|<local-command)/.test(t.trim());
  });
}
export const rowText = (r) => (typeof r.message.content === 'string' ? r.message.content : r.message.content.map((b) => b.text || '').join(''));
export const lastPrompts = (ctx) => recordsOf(ctx).filter((r) => r.type === 'last-prompt').length;
export const waitRounds = (ctx, n, timeout = 40_000) => expect.poll(() => lastPrompts(ctx), { message: `会话记录里应有 ${n} 轮跑完(last-prompt)`, timeout }).toBeGreaterThanOrEqual(n);
export const stdinOf = (ctx, uuid) => stdinLog(ctx.workspaceName).filter((e) => e.uuid === uuid);
export const turnStarted = (ctx, uuid) => turnLog(ctx.workspaceName).some((t) => (t.uuids || []).includes(uuid));
export const waitTurnStarted = (ctx, uuid) => expect.poll(() => turnStarted(ctx, uuid), { message: `命令行应已开始处理 ${uuid.slice(0, 8)}`, timeout: 30_000 }).toBe(true);
export const cancelsOf = (ctx) => controlLog(ctx.workspaceName).filter((c) => c.subtype === 'cancel_async_message').map((c) => c.message_uuid);
export const interrupts = (ctx) => controlLog(ctx.workspaceName).filter((c) => c.subtype === 'interrupt');

/** 接口类用例:全新工作区与会话;开始前恢复默认场景。 */
export const withCtx = (fn, scenario) => async () => {
  const ctx = seedSession(uniqueTag());
  writeScenario(scenario || { chunkCount: 3, chunkIntervalMs: 100 });
  await fn(ctx);
};
/** 起第一轮(慢回合),等假命令行真的收到;返回应答。 */
export async function startTurn(ctx, text) {
  const r = await chat(ctx, text);
  expect(r.status, `首发 ${text}(${r.text.slice(0, 200)})`).toBe(200);
  await expect.poll(() => stdinLog(ctx.workspaceName).some((e) => e.text === text), { message: '命令行应收到首发消息', timeout: 20_000 }).toBe(true);
  return r;
}
export function expectBody(r, status, body, what) {
  expect({ status: r.status, json: r.json }, `${what}(原文 ${r.text.slice(0, 160)})`).toEqual({ status, json: body });
}
