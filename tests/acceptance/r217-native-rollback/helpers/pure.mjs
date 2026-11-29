// r217 纯函数类用例共用:把环境变量临时指到本套件的隔离家目录、懒加载服务端模块(只导入调用,不读源码)、用开发包求「期望的当前分支」。
// 铁规:不碰真实 ~/.claude;开发包读会话记录时 HOME / CLAUDE_CONFIG_DIR 都指向本套件 .artifacts 下的隔离目录。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WORKTREE, homeDir, recordsOf, readFile } from './fixtures.mjs';

let counter = 0;
export async function withEnv(env, fn) {
  const keep = {};
  for (const k of Object.keys(env)) { keep[k] = process.env[k]; process.env[k] = env[k]; }
  try { return await fn(); } finally { for (const k of Object.keys(env)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; } }
}
export const withBackendHome = (fn) => withEnv({ HOME: homeDir(), USERPROFILE: homeDir(), CLAUDE_CONFIG_DIR: path.join(homeDir(), '.claude') }, fn);
/** 懒加载服务端模块(用例里才导入:模块还不存在时只让这一条用例红,不拖垮整个文件)。加查询串让每次都重新求值,这样 HOME 的临时切换对「按 os.homedir() 定目录」的模块生效。 */
export async function loadServer(rel) {
  counter += 1;
  return import(`${pathToFileURL(path.join(WORKTREE, rel)).href}?r217=${counter}`);
}
/** 开发包 getSessionMessages(接口 3.0.3 第 1 步):includeSystemMessages:true,dir = 工作目录。 */
export async function sdkMessages(ctx) {
  return withBackendHome(async () => {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const msgs = await sdk.getSessionMessages(ctx.sid, { dir: ctx.workspace, includeSystemMessages: true });
    if (!Array.isArray(msgs) || !msgs.length) throw new Error(`夹具自检:开发包在隔离目录里没读到会话 ${ctx.sid}(dir=${ctx.workspace})`);
    return msgs;
  });
}
export const recsOf = (ctx) => recordsOf(readFile(ctx)).filter(Boolean);
export const nonSystem = (msgs) => msgs.filter((m) => m.type !== 'system');
/** 页面可见消息列表 M 的近似(接口 3.0.4:筛选后的读取结果):L 的 uuid / type / 并入标记。 */
export const displayedOf = (msgs) => nonSystem(msgs).map((m) => ({ uuid: m.uuid, type: m.type, ...(m.isQueuedCommand ? { isQueuedCommand: true } : {}) }));
/** 建会话:build(mk) 返回 { recs, ...任意编号 };返回 { ctx, ...build 的返回 }。 */
export function buildSession(seedSession, uniqueTag, build) {
  let built = null;
  const ctx = seedSession(uniqueTag(), (c) => { built = build(c.mk, c); return built.recs; });
  return { ctx, ...built };
}
