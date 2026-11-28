#!/usr/bin/env node
// 单测 r216 T2:检查点按消息编号(server/routes/checkpoints.js)。
//   建检查点:messageUuid / prevPromptUuid 三种 400(不拍快照、meta.json 与检查点目录都不变),合法时写进条目、原有字段照旧。
//   列表:有这两个字段的条目原样带上,没有的不加。
//   挑快照:① 按编号精确命中(同编号取最后存的)② 编号没命中又没有可解析的时间 → 404 ③ 打分:新条目用 meta.ts 比较
//          (发送设备快 2 分钟也挑得中),旧条目照旧用 messageTimestamp ④ git 回落不变;uuid 格式错 → 400。
// 路由挂在 127.0.0.1 的临时端口上;HOME 指到系统临时目录(工作区建在 HOME 里,检查点根随 HOME)。
// 跑法:node tests/unit/check-r216-checkpoint-anchor.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cgui-r216-t2-'));
const home = path.join(tmpRoot, 'home');
const work = path.join(home, 'work');
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(path.join(home, '.claude-gui'), { recursive: true });
fs.writeFileSync(path.join(work, 'note.txt'), 'v0\n');
process.env.HOME = home; // 检查点根在模块加载时按 HOME 算,必须先设
process.env.USERPROFILE = home;

const express = (await import('express')).default;
const cp = await import('../../server/routes/checkpoints.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e}`); }
}

const app = express();
app.use(express.json());
app.use('/api', cp.default);
const server = await new Promise((resolve, reject) => {
  const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  srv.once('error', reject);
});
const base = `http://127.0.0.1:${server.address().port}`;
async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, text, json };
}
const J = (o) => JSON.stringify(o);
const newSid = () => crypto.randomUUID();
const cpRoot = path.join(home, '.claude', 'gui', 'checkpoints');
const metaOf = (sid) => { try { return JSON.parse(fs.readFileSync(path.join(cpRoot, sid, 'meta.json'), 'utf8')).entries; } catch { return null; } };
let noteN = 0;
async function mk(sid, extra) {
  noteN += 1;
  fs.writeFileSync(path.join(work, 'note.txt'), `v${noteN}\n`);
  const r = await api('POST', '/api/checkpoints', { sessionId: sid, cwd: work, clientMessageId: `cm-${noteN}`, messageTimestamp: Date.now(), ...extra });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true, r.text);
  assert.ok(r.json.sha, r.text);
  return r.json.sha;
}
const resolve = (sid, q) => api('GET', `/api/checkpoints/${sid}/resolve?${new URLSearchParams(q)}`);
const NOT_FOUND = J({ error: 'checkpoint not found' });

try {
  await check('建检查点的三种 400(另含空字符串):不拍快照、meta.json 与检查点目录都不变', async () => {
    const sid = newSid();
    const dirBefore = fs.existsSync(path.join(cpRoot, sid));
    const baseBody = { sessionId: sid, cwd: work, promptPreview: 't2', messageTimestamp: Date.now(), clientMessageId: 't2' };
    const cases = [
      [{ messageUuid: crypto.randomUUID().toUpperCase() }, 'messageUuid 必须是小写的第 4 版标准 UUID'],
      [{ messageUuid: '' }, 'messageUuid 必须是小写的第 4 版标准 UUID'],
      [{ messageUuid: crypto.randomUUID(), prevPromptUuid: 'bad id!' }, 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -'],
      [{ messageUuid: crypto.randomUUID(), prevPromptUuid: '' }, 'prevPromptUuid 必须是 1 到 128 位字母、数字、_ 或 -'],
      [{ prevPromptUuid: 'ok-id' }, 'prevPromptUuid 只能与 messageUuid 一起给'],
    ];
    for (const [extra, error] of cases) {
      const r = await api('POST', '/api/checkpoints', { ...baseBody, ...extra });
      assert.equal(r.status, 400, `${J(extra)}:${r.text}`);
      assert.equal(r.text, J({ error }), J(extra));
    }
    assert.equal(dirBefore, false);
    assert.equal(fs.existsSync(path.join(cpRoot, sid)), false, '被拒的请求不建检查点目录');
    assert.equal(metaOf(sid), null);
  });

  const sidA = newSid();
  const M1 = crypto.randomUUID();
  const M2 = crypto.randomUUID();
  let s1; let s2; let s3; let sOld;
  await check('合法时条目写入 messageUuid(给了才写 prevPromptUuid),原有字段照旧;不带编号的是旧条目', async () => {
    s1 = await mk(sidA, { promptPreview: '一', messageUuid: M1, prevPromptUuid: 'prev-1' });
    s2 = await mk(sidA, { promptPreview: '二', messageUuid: M2, prevPromptUuid: null });
    sOld = await mk(sidA, { promptPreview: '旧', label: '手动' });
    s3 = await mk(sidA, { promptPreview: '三', messageUuid: M1 });
    const entries = metaOf(sidA);
    const e1 = entries.find((e) => e.sha === s1);
    assert.equal(e1.messageUuid, M1);
    assert.equal(e1.prevPromptUuid, 'prev-1');
    assert.equal(typeof e1.messageTimestamp, 'number');
    assert.equal(e1.clientMessageId.startsWith('cm-'), true);
    assert.equal(e1.promptPreview, '一');
    assert.equal(typeof e1.ts, 'number');
    const e2 = entries.find((e) => e.sha === s2);
    assert.ok(!('prevPromptUuid' in e2), 'null 算不给,不写');
    const eOld = entries.find((e) => e.sha === sOld);
    assert.ok(!('messageUuid' in eOld) && !('prevPromptUuid' in eOld), '旧条目两个字段都没有');
  });

  await check('列表:带编号的条目原样加上同名字段,没有的不加;顺序新的在前,ts 取法不变', async () => {
    const r = await api('GET', `/api/checkpoints/${sidA}`);
    assert.equal(r.status, 200);
    const list = r.json.entries;
    assert.deepEqual(list.map((e) => e.sha), [s3, sOld, s2, s1]);
    const meta = metaOf(sidA);
    const byShaMeta = new Map(meta.map((e) => [e.sha, e]));
    for (const e of list) assert.equal(e.ts, byShaMeta.get(e.sha).messageTimestamp || byShaMeta.get(e.sha).ts);
    const l1 = list.find((e) => e.sha === s1);
    assert.equal(l1.messageUuid, M1);
    assert.equal(l1.prevPromptUuid, 'prev-1');
    assert.ok(!('prevPromptUuid' in list.find((e) => e.sha === s2)));
    assert.equal(J(Object.keys(list.find((e) => e.sha === sOld))), J(['sha', 'ts', 'label']), '旧条目的键与改动前相同');
  });

  await check('挑快照 ①②:按编号精确命中(同编号取最后存的);没命中又没有可解析的时间 → 404;uuid 格式错 → 400', async () => {
    assert.equal((await resolve(sidA, { uuid: M2 })).text, J({ sha: s2, source: 'uuid' }));
    assert.equal((await resolve(sidA, { uuid: M1, text: '一', timestamp: new Date().toISOString(), before: 'true' })).text, J({ sha: s3, source: 'uuid' }));
    const miss = await resolve(sidA, { uuid: crypto.randomUUID(), text: '一', before: 'true' });
    assert.equal(miss.status, 404);
    assert.equal(miss.text, NOT_FOUND);
    assert.equal((await resolve(sidA, { uuid: crypto.randomUUID(), timestamp: 'not-a-time' })).text, NOT_FOUND, '解析不了的时间算没有');
    for (const bad of ['bad id!', '', 'a'.repeat(129)]) {
      const r = await api('GET', `/api/checkpoints/${sidA}/resolve?uuid=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400, J(bad));
      assert.equal(r.text, J({ error: 'uuid 必须是 1 到 128 位字母、数字、_ 或 -' }));
    }
  });

  await check('挑快照 ③④:新条目的发送设备快 2 分钟时按 meta.ts 仍挑中;同样的旧条目照旧被 before 排除、回落 git', async () => {
    const sidNew = newSid();
    const text = '设备时钟快两分钟';
    const shaNew = await mk(sidNew, { promptPreview: text, messageUuid: crypto.randomUUID(), messageTimestamp: Date.now() + 120_000 });
    const q = { timestamp: new Date().toISOString(), text, before: 'true' };
    assert.equal((await resolve(sidNew, q)).text, J({ sha: shaNew, source: 'meta' }));
    assert.equal((await resolve(sidNew, { ...q, uuid: crypto.randomUUID() })).text, J({ sha: shaNew, source: 'meta' }), '编号没命中但给了时间 → 走打分');
    const sidOld = newSid();
    const shaOld = await mk(sidOld, { promptPreview: text, messageTimestamp: Date.now() + 120_000 });
    const r = await resolve(sidOld, { timestamp: new Date().toISOString(), text, before: 'true' });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.source, 'log', '旧条目按 messageTimestamp 比较,被 before 排除(与改动前相同)');
    assert.equal(r.json.sha, shaOld);
    const t = Date.now() - 5_000;
    const sidOld2 = newSid();
    const shaOld2 = await mk(sidOld2, { promptPreview: '旧条目', messageTimestamp: t });
    assert.equal((await resolve(sidOld2, { timestamp: new Date(t + 1000).toISOString(), text: '旧条目', before: 'true' })).text, J({ sha: shaOld2, source: 'meta' }), '不带 uuid 的老调用对旧条目照旧');
  });
} finally {
  await new Promise((resolveClose) => server.close(resolveClose));
}

fs.rmSync(tmpRoot, { recursive: true, force: true }); // 只删本次 mkdtemp 建的临时目录
const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
