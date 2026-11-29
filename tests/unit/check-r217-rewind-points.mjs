// check-r217-rewind-points:server/services/rewind-points.js 白盒单测(r217 S2;接口 3.0.6 文件级、3.7)。
// node tests/unit/check-r217-rewind-points.mjs
// HOME 指向 mkdtemp 临时目录(模块每次调用时按 os.homedir() 定目录),不碰真实 ~/.claude-gui。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'r217-points-')));
process.env.HOME = home; process.env.USERPROFILE = home;
const rp = await import('../../server/services/rewind-points.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 4).join('\n       ')}`); }
}
const rid = () => crypto.randomUUID();
const DIR = path.join(home, '.claude-gui', 'rewind-points');
const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
// 目录里除各会话的正式文件(<编号>.json)以外的东西 = 遗留的临时文件。sid 只用于报错时看是哪个用例。
const leftovers = (sid) => (fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((n) => !/^[0-9a-f-]{36}\.json$/.test(n)).map((n) => `${n}(${sid.slice(0, 8)})`) : []);
const pointFor = (sid, over = {}) => ({ v: 1, sessionId: sid, projectHash: '-tmp-ws', targetUuid: rid(), kind: 'turn', forkAtUuid: rid(), dropsTurnUuid: rid(), leafUuid: rid(), createdAt: 1764000000000, ...over });

await check('rewindPointPath:合法编号拼到 ~/.claude-gui/rewind-points 下;不合格的一律 null', () => {
  const sid = rid();
  assert.equal(rp.rewindPointPath(sid), path.join(DIR, `${sid}.json`));
  for (const bad of ['', 'abc', '../etc/passwd', `${sid}/../x`, `${sid}.json`, 'a b', `${sid.slice(0, 35)}/`, `..${sid.slice(2)}`, null, undefined, 123, {}, [sid]]) {
    assert.equal(rp.rewindPointPath(bad), null, JSON.stringify(bad));
  }
});
await check('写 / 读往返:内容逐字相同、文件 0600、目录 0700、不留临时文件;再写覆盖;已存在的宽权限目录收紧到 0700', async () => {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o755 }); fs.chmodSync(DIR, 0o755);
  const sid = rid(); const p = pointFor(sid);
  assert.equal(rp.readRewindPoint(sid), null);
  await rp.writeRewindPoint(p);
  assert.equal(JSON.stringify(rp.readRewindPoint(sid)), JSON.stringify(p));
  assert.equal(mode(path.join(DIR, `${sid}.json`)), '600'); assert.equal(mode(DIR), '700');
  assert.deepEqual(leftovers(sid), []);
  await rp.writeRewindPoint({ ...p, forkAtUuid: 'second-one', dropsTurnUuid: null });
  assert.equal(rp.readRewindPoint(sid).forkAtUuid, 'second-one'); assert.equal(rp.readRewindPoint(sid).dropsTurnUuid, null);
  assert.deepEqual(leftovers(sid), []);
});
await check('同一会话并发两次写:都成功、结果是其中一份完整内容、不留临时文件', async () => {
  const sid = rid(); const a = pointFor(sid); const b = pointFor(sid);
  await Promise.all([rp.writeRewindPoint(a), rp.writeRewindPoint(b)]);
  const got = JSON.stringify(rp.readRewindPoint(sid));
  assert.ok(got === JSON.stringify(a) || got === JSON.stringify(b));
  assert.deepEqual(leftovers(sid), []);
});
await check('改名失败(目标位置被一个目录占着):抛错、临时文件删掉、原有内容不变', async () => {
  const sid = rid();
  fs.mkdirSync(path.join(DIR, `${sid}.json`, 'blocker'), { recursive: true });
  await assert.rejects(rp.writeRewindPoint(pointFor(sid)));
  assert.deepEqual(leftovers(sid), [], '临时文件应已删掉');
  assert.ok(fs.statSync(path.join(DIR, `${sid}.json`)).isDirectory());
  fs.rmSync(path.join(DIR, `${sid}.json`), { recursive: true, force: true });
});
await check('格式不合格的回退点拒绝写入,什么都不留', async () => {
  const sid = rid();
  for (const bad of [pointFor(sid, { v: 2 }), pointFor(sid, { forkAtUuid: '../x' }), pointFor('not-a-session'), null, pointFor(sid, { dropsTurnUuid: undefined })]) {
    await assert.rejects(rp.writeRewindPoint(bad));
  }
  assert.equal(fs.existsSync(path.join(DIR, `${sid}.json`)), false); assert.deepEqual(leftovers(sid), []);
});
await check('损坏文件按无效:乱码、截断的 JSON、空文件、数组、字符串都读回 null;合法 JSON 但字段不全照原样读回,由文件级有效性判无效', () => {
  const sid = rid(); const f = path.join(DIR, `${sid}.json`);
  for (const text of ['garbage', '{"v":1,"sessionId"', '', '[1,2]', '"x"', 'null']) {
    fs.writeFileSync(f, text); assert.equal(rp.readRewindPoint(sid), null, JSON.stringify(text));
  }
  fs.writeFileSync(f, '{"v":1}');
  assert.deepEqual(rp.readRewindPoint(sid), { v: 1 }); assert.equal(rp.isRewindPointWellFormed(rp.readRewindPoint(sid), sid), false);
  fs.rmSync(f);
});
await check('删除:删后读回 null;不存在时不报错;编号不合格什么都不做', async () => {
  const sid = rid();
  await rp.writeRewindPoint(pointFor(sid));
  await rp.deleteRewindPoint(sid);
  assert.equal(fs.existsSync(path.join(DIR, `${sid}.json`)), false); assert.equal(rp.readRewindPoint(sid), null);
  await rp.deleteRewindPoint(sid); await rp.deleteRewindPoint('../etc/passwd'); await rp.deleteRewindPoint(null);
});
await check('isRewindPointWellFormed 逐条:v、sessionId 与文件名、四个编号字段的 REF_ID、dropsTurnUuid 可为 null(不可缺)', () => {
  const sid = rid(); const p = pointFor(sid);
  const cases = [
    [p, true], [{ ...p, dropsTurnUuid: null }, true], [{ ...p, kind: 'anything', projectHash: 'x'.repeat(300) }, true],
    [{ ...p, v: 2 }, false], [{ ...p, v: '1' }, false], [{ ...p, sessionId: rid() }, false],
    [{ ...p, targetUuid: 'bad id' }, false], [{ ...p, forkAtUuid: '' }, false], [{ ...p, forkAtUuid: 'a'.repeat(129) }, false], [{ ...p, forkAtUuid: 'a'.repeat(128) }, true],
    [{ ...p, leafUuid: undefined }, false], [{ ...p, leafUuid: null }, false], [{ ...p, dropsTurnUuid: 'x/y' }, false], [{ ...p, dropsTurnUuid: undefined }, false],
    [null, false], [[p], false], ['str', false],
  ];
  for (const [point, want] of cases) assert.equal(rp.isRewindPointWellFormed(point, sid), want, JSON.stringify(point)?.slice(0, 120));
  assert.equal(rp.isRewindPointWellFormed(p, undefined), false); assert.equal(rp.isRewindPointWellFormed({ ...p, sessionId: 'abc' }, 'abc'), false);
});

await check('会话号大小写:大写编号写入 → 落在小写文件名、记下小写编号,用小写读出判有效;小写写入用大写读出也判有效;大写删除删掉同一个文件', async () => {
  const lower = rid(); const upper = lower.toUpperCase();
  await rp.writeRewindPoint(pointFor(upper));
  assert.equal(rp.rewindPointPath(upper), path.join(DIR, `${lower}.json`));
  assert.ok(fs.readdirSync(DIR).includes(`${lower}.json`), '文件名应为小写编号');
  const got = rp.readRewindPoint(lower);
  assert.equal(got?.sessionId, lower, '记下的 sessionId 应为小写');
  assert.equal(rp.isRewindPointWellFormed(got, lower), true); assert.equal(rp.isRewindPointWellFormed(got, upper), true);
  assert.deepEqual(rp.readRewindPoint(upper), got);
  await rp.deleteRewindPoint(upper);
  assert.equal(fs.existsSync(path.join(DIR, `${lower}.json`)), false, '大写编号删除应删掉小写文件');
  const sid2 = rid(); const p2 = pointFor(sid2);
  await rp.writeRewindPoint(p2);
  const back = rp.readRewindPoint(sid2.toUpperCase());
  assert.deepEqual(back, p2); assert.equal(rp.isRewindPointWellFormed(back, sid2.toUpperCase()), true);
  // 记录里是大写编号(旧写法写出的)也按同一会话认
  assert.equal(rp.isRewindPointWellFormed({ ...p2, sessionId: sid2.toUpperCase() }, sid2), true);
  assert.equal(rp.isRewindPointWellFormed({ ...p2, sessionId: rid() }, sid2), false, '别的会话号仍判无效');
  await rp.deleteRewindPoint(sid2);
  assert.deepEqual(leftovers(lower), []);
});

fs.rmSync(home, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\ncheck-r217-rewind-points: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
