// 夹具大小校准:接口口径的「单条消息大小」= 单条消息序列化成 JSON 后的 UTF-8 字节数。
// 先用一条小探针会话量出「回复正文每个字符 → 接口里那条消息多少字节」的比例,再据此造出目标大小的回复;
// 造完用不带 limit 的全量应答再量一次,大小不在要求范围里就是夹具错误(不是被测行为红)。
import { expect } from '@playwright/test';
import { MB, seedSession, dropSession, uniqueTag, sizeOf, labelOf, qLabel, aLabel } from './fixtures.mjs';
import { getMessages } from './runtime.mjs';

let factorCache = null;
/** 探针:一轮、回复正文 20 万个字符,量出接口里那条回复消息的字节数 / 字符数。 */
export async function sizeFactor() {
  if (factorCache) return factorCache;
  const probeChars = 200_000;
  const ctx = seedSession(`probe${uniqueTag()}`, [{ replyChars: probeChars }]);
  try {
    const r = await getMessages(ctx);
    if (r.status !== 200 || !r.body) throw new Error(`夹具错误:探针会话读全量返回 HTTP ${r.status}`);
    const turn = r.body.messages.find((m) => m.type === 'turn');
    if (!turn) throw new Error('夹具错误:探针会话里没读出回复消息');
    factorCache = sizeOf(turn) / probeChars;
  } finally { dropSession(ctx); }
  return factorCache;
}
/** 要让接口里那条回复消息达到 targetBytes 字节,回复正文需要多少个重复字符。 */
export async function charsFor(targetBytes) { return Math.round(targetBytes / (await sizeFactor())); }

export const SMALL = {};
/** 每轮一问一答的会话规格:bigAt 里的轮次回复变大。返回 rounds 数组(给 seedSession 用)。 */
export async function roundsSpec(count, bigAt = {}) {
  const rounds = [];
  for (let n = 0; n < count; n += 1) rounds.push(bigAt[n] ? { replyChars: await charsFor(bigAt[n]) } : SMALL);
  return rounds;
}
export const expectedLabels = (tag, count) => Array.from({ length: count }, (_, n) => [qLabel(tag, n), aLabel(tag, n)]).flat();

/** 读不带 limit 的全量,校验轮数 / 标记顺序,并校验指定那条回复的大小在 [lo, hi] 内(夹具自检)。返回 body.messages。 */
export async function readFullAndCheck(ctx, count, big) {
  const r = await getMessages(ctx);
  expect(r.status, '夹具自检:不带 limit 读全量应为 200').toBe(200);
  const msgs = r.body.messages;
  expect(msgs.map(labelOf), '夹具自检:全量的消息顺序应是 问0 答0 问1 答1 …').toEqual(expectedLabels(ctx.tag, count));
  expect(r.body.total, '夹具自检:全量 total 应等于消息条数').toBe(count * 2);
  if (big) {
    const size = sizeOf(msgs[big.index * 2 + 1]);
    expect(size, `夹具自检:第 ${big.index} 轮的回复应在 ${(big.lo / MB).toFixed(1)}–${(big.hi / MB).toFixed(1)}MB,实测 ${(size / MB).toFixed(2)}MB`).toBeGreaterThanOrEqual(big.lo);
    expect(size, `夹具自检:第 ${big.index} 轮的回复应在 ${(big.lo / MB).toFixed(1)}–${(big.hi / MB).toFixed(1)}MB,实测 ${(size / MB).toFixed(2)}MB`).toBeLessThanOrEqual(big.hi);
  }
  return msgs;
}
/** 「约 9MB」的校验范围。 */
export const ABOUT_9MB = { lo: 8.4 * MB, hi: 11 * MB };
/** 「超过 50MB」的校验范围。 */
export const OVER_50MB = { lo: 51 * MB, hi: 75 * MB };
