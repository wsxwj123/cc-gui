// r217 起回退改走命令行原生的截断式续接(接口 3.1):提交不再改写会话记录、不写备份,只在 ~/.claude-gui/rewind-points/<会话号>.json 记下回退点;
// 之后发送(或这里的续接用例直接用命令行的续接选项)才从那一点另起分支。
// 预览 + 提交一遍,把「与接口约定 3.1 不符的地方」收集成一个问题清单(空清单 = 放行且回退点正确)。
// 收集而不是遇错即停:这样修复前的红,失败信息里能同时看到预览与提交各自的实际表现。
import fs from 'node:fs';
import path from 'node:path';
import { HOME, backupsOf, readSession } from './env.mjs';

export const rewindPointFile = (sid) => path.join(HOME, '.claude-gui', 'rewind-points', `${sid}.json`);
export function readRewindPoint(sid) { try { return JSON.parse(fs.readFileSync(rewindPointFile(sid), 'utf8')); } catch { return null; } }

/** 对 uuid 锚点做预览 + 提交。返回 { problems, preview, submit, point }。 */
export async function nativeRollback(ctx, sess, anchorUuid) {
  const problems = [];
  const hash = sess.hash;
  const original = readSession(hash, sess.sid);
  const pv = await ctx.post(sess.sid, 'trim', { projectHash: hash, dryRun: true, uuid: anchorUuid });
  if (pv.status !== 200 || !pv.json || pv.json.ok !== true) {
    problems.push(`预览应为 200,实际 ${pv.status} ${pv.text.slice(0, 160)}`);
    return { problems, preview: pv, submit: null, point: null };
  }
  if (pv.json.compatibility !== 'compatible') problems.push(`预览 compatibility 应为 'compatible',实际 ${JSON.stringify(pv.json.compatibility)}`);
  if (pv.json.requiresNewSession !== false) problems.push(`预览 requiresNewSession 应为 false,实际 ${pv.json.requiresNewSession}`);
  if (readSession(hash, sess.sid) !== original) problems.push('预览不应改会话文件,但文件变了');
  if (readRewindPoint(sess.sid)) problems.push('预览不应写回退点,但出现了回退点文件');
  const sub = await ctx.post(sess.sid, 'trim', { projectHash: hash, dryRun: false, baseVersion: pv.json.baseVersion, previewToken: pv.json.previewToken, uuid: anchorUuid });
  if (sub.status !== 200 || !sub.json || sub.json.ok !== true) {
    problems.push(`提交应为 200,实际 ${sub.status} ${sub.text.slice(0, 160)}`);
    return { problems, preview: pv, submit: sub, point: null };
  }
  if (sub.json.compatibility !== 'compatible') problems.push(`提交 compatibility 应为 'compatible',实际 ${JSON.stringify(sub.json.compatibility)}`);
  if (sub.json.backupRef !== null) problems.push(`提交不再写备份,backupRef 应为 null,实际 ${JSON.stringify(sub.json.backupRef)}`);
  if (sub.json.resultSessionId !== sess.sid) problems.push(`resultSessionId 应为原会话号,实际 ${sub.json.resultSessionId}`);
  if (backupsOf(hash, sess.sid).length !== 0) problems.push('不应写备份文件');
  const after = readSession(hash, sess.sid);
  if (!after.startsWith(original)) problems.push('会话记录原有字节应原样保留(不再截断),但开头变了');
  const point = readRewindPoint(sess.sid);
  if (!point) problems.push('提交后应有回退点文件');
  else if (point.targetUuid !== anchorUuid || point.sessionId !== sess.sid || point.v !== 1) problems.push(`回退点文件字段不对:${JSON.stringify(point).slice(0, 200)}`);
  return { problems, preview: pv, submit: sub, point };
}

/** 目标提问不在当前分支上(接口 3.0.3、3.0.4):预览 404 SESSION_NOT_FOUND「会话里找不到该锚点」,会话文件不变、没有回退点、没有备份。返回问题清单。 */
export async function expectAnchorNotFound(ctx, sess, anchorUuid) {
  const problems = [];
  const hash = sess.hash;
  const original = readSession(hash, sess.sid);
  const pv = await ctx.post(sess.sid, 'trim', { projectHash: hash, dryRun: true, uuid: anchorUuid });
  if (pv.status !== 404 || !pv.json || pv.json.ok !== false || pv.json.code !== 'SESSION_NOT_FOUND' || pv.json.error !== '会话里找不到该锚点') {
    problems.push(`预览应为 404 SESSION_NOT_FOUND「会话里找不到该锚点」,实际 ${pv.status} ${pv.text.slice(0, 200)}`);
  }
  if (readSession(hash, sess.sid) !== original) problems.push('会话文件应逐字不变,但变了');
  if (readRewindPoint(sess.sid)) problems.push('不应写回退点,但出现了回退点文件');
  if (backupsOf(hash, sess.sid).length !== 0) problems.push('不应写备份文件');
  return problems;
}
