// r242-line-separators 验收 6b:含 U+2028 的会话做回退预览,不因「会话记录与当前分支不一致」被拒。
// 只依据 .devflow/r242-line-separators-接口.md 行为清单第 6 条后半句;只通过后端 HTTP、会话文件与假命令行(r217 套件那份,只当可执行程序启动)交互。
// 回退走对外接口 POST /api/sessions/:id/trim(dryRun + probe:预览会起一次校验用的命令行进程)。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LS, postJson, makeRoot, newWorkspace, buildChain, writeChain, writeFakeClaudeShim, startBackendWithFakeClaude, rewindPreview } from './helpers.mjs';

const REFUSE_PHRASE = '会话记录与当前分支不一致';
let ctx; let backend; let seq = 0;

/** 建 6 条记录的会话并写盘;sep 为空串时是不含分隔符的对照夹具 */
function seed(sep) {
  const { W, hash } = newWorkspace(ctx, `rw${++seq}`);
  const sid = randomUUID();
  const { recs } = buildChain({ W, sid, sep });
  writeChain(ctx.home, hash, sid, recs, {}, sep);
  return { sid, hash, recs, ws: path.basename(W) };
}
const ctlDir = () => path.join(ctx.home, 'fake-claude');
/** 假命令行的启动记录(按工作目录名分文件,每次启动一行) */
const launchesOf = (ws) => {
  try { return fs.readFileSync(path.join(ctlDir(), `launch-${ws}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
const argOf = (argv, name) => { // 「参数 值」与「参数=值」两种写法都认
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq === undefined ? undefined : eq.slice(name.length + 1);
};
/** 预览(带校验进程)之后提交 */
async function previewThenCommit(sid, hash, anchor) {
  const pv = await rewindPreview(sid, hash, anchor);
  assert.equal(pv.status, 200, pv.text.slice(0, 300));
  const sub = await postJson(`/api/sessions/${sid}/trim`, { projectHash: hash, uuid: anchor, seenUuids: [anchor], dryRun: false, baseVersion: pv.body.baseVersion, previewToken: pv.body.previewToken });
  return { pv, sub };
}

describe('r242 6b 含 U+2028 的会话做回退', () => {
  before(async () => {
    ctx = makeRoot();
    const bin = writeFakeClaudeShim(path.join(ctx.root, 'fakebin'));
    backend = await startBackendWithFakeClaude(ctx.home, path.join(ctx.root, 'backend.log'), bin, path.join(ctx.home, 'fake-claude'));
  });
  after(async () => {
    if (backend) await backend.stop();
    if (ctx?.root && path.basename(ctx.root).startsWith('r242-')) fs.rmSync(ctx.root, { recursive: true, force: true });
  });

  it('6b 含 U+2028 的会话对第 5 条(第二个提问)做回退预览:200、ok 为 true,应答里没有「会话记录与当前分支不一致」', async () => {
    const { sid, hash, recs, ws } = seed(LS);
    const r = await rewindPreview(sid, hash, recs[4].uuid);
    assert.ok(!r.text.includes(REFUSE_PHRASE), `回退被以「${REFUSE_PHRASE}」拒绝:HTTP ${r.status} ${r.text.slice(0, 300)}`);
    assert.equal(r.status, 200, `回退预览应可进行:${r.text.slice(0, 300)}`);
    assert.equal(r.body?.ok, true, r.text.slice(0, 300));
    const probes = launchesOf(ws).filter((l) => argOf(l.argv, '--resume-session-at') === recs[3].uuid);
    assert.equal(probes.length, 1, `预览应起恰好一次带回退点(第 4 条)的校验进程,实际启动记录 ${JSON.stringify(launchesOf(ws).map((l) => l.argv))}`);
  });

  it('6c 含 U+2028 的会话回退预览:丢弃范围是第 5、6 条两条,回退点是第 4 条', async () => {
    const { sid, hash, recs } = seed(LS);
    const r = await rewindPreview(sid, hash, recs[4].uuid);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.deepEqual(r.body?.affectedRange, { kind: 'branch', forkAtUuid: recs[3].uuid, droppedEntries: 2 });
  });

  it('6b 对照 不含分隔符的同一会话对第 5 条做回退预览:200、ok 为 true,没有「会话记录与当前分支不一致」', async () => {
    const { sid, hash, recs, ws } = seed('');
    const r = await rewindPreview(sid, hash, recs[4].uuid);
    assert.ok(!r.text.includes(REFUSE_PHRASE), `对照组不应被拒:HTTP ${r.status} ${r.text.slice(0, 300)}`);
    assert.equal(r.status, 200, `对照组回退预览应可进行:${r.text.slice(0, 300)}`);
    assert.equal(r.body?.ok, true, r.text.slice(0, 300));
    const probes = launchesOf(ws).filter((l) => argOf(l.argv, '--resume-session-at') === recs[3].uuid);
    assert.equal(probes.length, 1, `预览应起恰好一次带回退点(第 4 条)的校验进程,实际启动记录 ${JSON.stringify(launchesOf(ws).map((l) => l.argv))}`);
  });

  it('6c 对照 不含分隔符的同一会话回退预览:丢弃范围是第 5、6 条两条,回退点是第 4 条', async () => {
    const { sid, hash, recs } = seed('');
    const r = await rewindPreview(sid, hash, recs[4].uuid);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    assert.deepEqual(r.body?.affectedRange, { kind: 'branch', forkAtUuid: recs[3].uuid, droppedEntries: 2 });
  });

  it('6d 含 U+2028 的会话预览后提交回退:提交 200、ok 为 true,没有「会话记录与当前分支不一致」', async () => {
    const { sid, hash, recs } = seed(LS);
    const { sub } = await previewThenCommit(sid, hash, recs[4].uuid);
    assert.ok(!sub.text.includes(REFUSE_PHRASE), `提交被以「${REFUSE_PHRASE}」拒绝:HTTP ${sub.status} ${sub.text.slice(0, 300)}`);
    assert.equal(sub.status, 200, sub.text.slice(0, 300));
    assert.equal(sub.body?.ok, true, sub.text.slice(0, 300));
  });

  it('6d 对照 不含分隔符的同一会话预览后提交回退:提交 200、ok 为 true', async () => {
    const { sid, hash, recs } = seed('');
    const { sub } = await previewThenCommit(sid, hash, recs[4].uuid);
    assert.ok(!sub.text.includes(REFUSE_PHRASE), `对照组提交不应被拒:HTTP ${sub.status} ${sub.text.slice(0, 300)}`);
    assert.equal(sub.status, 200, sub.text.slice(0, 300));
    assert.equal(sub.body?.ok, true, sub.text.slice(0, 300));
  });
});
