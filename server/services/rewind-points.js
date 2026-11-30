// r217:待生效回退点文件(接口 3.0.6 文件级部分、3.7)。
// 位置 ~/.claude-gui/rewind-points/<sessionId>.json:目录 0700、文件 0600;先写同目录的临时文件再改名,写一半断电不会留下半个文件。
// 本模块只管文件的读、写、删与文件级格式;记录级有效性(末端没变、回退点还在会话记录里)见 utils/session-branch.js 的 isRewindPointLive。
// 从不写 ~/.claude 下的任何文件。删除只该由串行的提交、发送、删会话三处调用(接口 3.0.6),读历史遇到无效的只忽略。
import { readFileSync } from 'node:fs';
import { mkdir, chmod, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { isSessionIdShape } from './session-reader.js';
import { isRefId } from '../utils/message-anchor.js';

// 接口 3.6:会话有有效回退点时,改写或复制整份记录的操作(去思考块、分段压缩、修复、分叉)统一回 409 的代码与文案。
export const REWIND_PENDING_CODE = 'SESSION_REWIND_PENDING';
export const REWIND_PENDING_ERROR = '这个会话有一次回退要等下一条消息发出后才生效,请先发送消息再做这项操作';

// 每次调用时取家目录(不在模块加载时定死),与 os.homedir() 的当前值一致。
const pointsDir = () => join(homedir(), '.claude-gui', 'rewind-points');
const isSessionId = (v) => typeof v === 'string' && isSessionIdShape(v);
// 会话编号的格式接受大写,而 macOS 与 Windows 的文件名不分大小写:大写编号写出的回退点与小写读取落在同一个文件,
// 记下的 sessionId 却对不上,回退点被判无效、在下一轮复查时被删,回退悄悄不生效。路径、记录与比较一律按小写编号。
const lowerId = (v) => v.toLowerCase();

/** 回退点文件路径;会话编号不合格(含路径分隔符、点、非字符串等)返回 null,不拼路径。 */
export function rewindPointPath(sessionId) {
  return isSessionId(sessionId) ? join(pointsDir(), `${lowerId(sessionId)}.json`) : null;
}

/** 文件级有效性:v === 1、sessionId 与文件名(参数)一致(不分大小写)、各编号字段符合 REF_ID(dropsTurnUuid 可为 null)。 */
export function isRewindPointWellFormed(point, sessionId) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) return false;
  if (point.v !== 1) return false;
  if (!isSessionId(sessionId) || !isSessionId(point.sessionId) || lowerId(point.sessionId) !== lowerId(sessionId)) return false;
  if (!isRefId(point.targetUuid) || !isRefId(point.forkAtUuid) || !isRefId(point.leafUuid)) return false;
  return point.dropsTurnUuid === null || isRefId(point.dropsTurnUuid);
}

/** 读回退点(同步)。文件不存在、读不了、解析不了或不是对象时返回 null;格式是否有效由调用方再用 isRewindPointWellFormed 判。 */
export function readRewindPoint(sessionId) {
  const file = rewindPointPath(sessionId);
  if (!file) return null;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 写回退点(覆盖本会话原有的)。格式不合格直接拒绝;记下的 sessionId 换成小写;任何一步失败都删掉临时文件并抛出,原有文件不受影响。 */
export async function writeRewindPoint(point) {
  const file = rewindPointPath(point?.sessionId);
  if (!file || !isRewindPointWellFormed(point, point.sessionId)) throw new Error('回退点格式不合格,没有写入');
  const sessionId = lowerId(point.sessionId);
  const dir = pointsDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700); // 目录早已存在时 mkdir 不改权限
  // 临时文件名带进程号与随机串:同一会话的两次写互不覆盖对方的临时文件;以点开头,与正式文件名区分。
  const tmp = join(dir, `.${sessionId}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let handle = null;
  try {
    handle = await open(tmp, 'wx', 0o600);
    await handle.writeFile(JSON.stringify({ ...point, sessionId }), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, file);
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** 删回退点。文件不存在不报错;编号不合格什么都不做。 */
export async function deleteRewindPoint(sessionId) {
  const file = rewindPointPath(sessionId);
  if (!file) return;
  try {
    await unlink(file);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}
