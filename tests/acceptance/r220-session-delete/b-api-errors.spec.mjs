// 接口 DELETE /api/sessions/:sessionId?projectHash= 的错误路径与跨工作区目录的反向用例。
// 权限类用例(去掉写权限造"删不掉")在 finally 里恢复权限;以 root 身份跑时跳过。
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  api, del, newSid, uniqueTag, makeBase, cleanup, put, exists, snapshot, projectsRoot, claudeDir, sessionsRegDir,
  makeRepoWithWorktree, serverLogs, chmodTree,
} from './helpers/env.mjs';

const projDir = (hash) => path.join(projectsRoot(), hash);
const line = (o) => `${JSON.stringify(o)}\n`;
function mkSession(dir, sid, { withAttach = true } = {}) {
  put(path.join(dir, `${sid}.jsonl`), line({ type: 'user', message: { role: 'user', content: `q-${sid}` } }));
  if (withAttach) {
    put(path.join(dir, sid, 'subagents', 'agent-a1.jsonl'), line({ type: 'user' }));
    put(path.join(dir, sid, 'tool-results', 'out-1.txt'), `BIG OUTPUT ${sid}\n`);
    put(path.join(dir, sid, 'custom-title.json'), '{"title":"t"}\n');
  }
}
const q = (s) => encodeURIComponent(s);

test('E1 缺参与非法参数:缺 projectHash / 空串 → 400 projectHash required;projectHash 或编号含 / \\ .. NUL → 400 invalid;磁盘一个字节不变', async () => {
  const tag = uniqueTag();
  const hash = `r220-${tag}`;
  const dir = projDir(hash);
  const sid = newSid();
  const decoyA = path.join(claudeDir(), `${sid}.jsonl`);                       // projectHash=.. 时会指到这里
  const decoyBName = `r220-dec-${tag}`;
  const decoyB = path.join(claudeDir(), decoyBName, `${sid}.jsonl`);            // projectHash=../r220-dec-<tag> 时会指到这里
  const decoyCName = `r220-dec2-${tag}`;
  const decoyC = path.join(projectsRoot(), `${decoyCName}.jsonl`);              // 编号=../r220-dec2-<tag> 时会指到这里
  try {
    mkSession(dir, sid);
    put(decoyA, 'decoy A\n'); put(decoyB, 'decoy B\n'); put(decoyC, 'decoy C\n');
    const watch = () => [snapshot(dir), snapshot(decoyA), snapshot(decoyB), snapshot(decoyC)];
    const before = watch();

    const missing = [`/api/sessions/${sid}`, `/api/sessions/${sid}?projectHash=`, `/api/sessions/${sid}?other=1`];
    for (const u of missing) {
      const r = await api('DELETE', u);
      expect(r.status, `${u.replace(sid, '<编号>')} 应 400(${r.text.slice(0, 120)})`).toBe(400);
      expect(r.body, `${u.replace(sid, '<编号>')} 响应体`).toEqual({ error: 'projectHash required' });
    }
    const badHash = ['a/b', 'a\\b', 'x..y', '..', `../${decoyBName}`, `a${String.fromCharCode(0)}b`];
    for (const h of badHash) {
      const r = await api('DELETE', `/api/sessions/${sid}?projectHash=${q(h)}`);
      expect(r.status, `projectHash=${JSON.stringify(h)} 应 400(${r.text.slice(0, 120)})`).toBe(400);
      expect(r.body, `projectHash=${JSON.stringify(h)} 响应体`).toEqual({ error: 'invalid projectHash or sessionId' });
    }
    const badSid = ['a/b', 'a\\b', 'x..y', `../${decoyCName}`, `a${String.fromCharCode(0)}b`];
    for (const s of badSid) {
      const r = await api('DELETE', `/api/sessions/${q(s)}?projectHash=${q(hash)}`);
      expect(r.status, `编号=${JSON.stringify(s)} 应 400(${r.text.slice(0, 120)})`).toBe(400);
      expect(r.body, `编号=${JSON.stringify(s)} 响应体`).toEqual({ error: 'invalid projectHash or sessionId' });
    }
    expect(watch(), '会话目录与三处诱饵文件全部原样').toEqual(before);
  } finally {
    fs.rmSync(decoyA, { force: true });
    fs.rmSync(path.join(claudeDir(), decoyBName), { recursive: true, force: true });
    fs.rmSync(decoyC, { force: true });
    cleanup({ hashes: [hash] });
  }
});

test('E4 当前目录里没有这条会话、同编号的一份在同一 git 仓库的另一个目录(主仓库 / 工作树互相)→ 404 session not found,别处那份一个字节不动,也不凭空建目录', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  let hashes = [];
  const ghost = `r220-${tag}-ghost`;
  try {
    const { hashMain, hashWt } = makeRepoWithWorktree(base);
    hashes = [hashMain, hashWt, ghost];
    const sidInWt = newSid();
    const sidInMain = newSid();
    mkSession(projDir(hashWt), sidInWt);
    mkSession(projDir(hashMain), sidInMain);
    const before = { main: snapshot(projDir(hashMain)), wt: snapshot(projDir(hashWt)) };

    const r1 = await del(sidInWt, hashMain);
    expect(r1.status, `主仓库目录里没有它,应 404(${r1.text.slice(0, 200)})`).toBe(404);
    expect(r1.body).toEqual({ error: 'session not found' });
    const r2 = await del(sidInMain, hashWt);
    expect(r2.status, `工作树目录里没有它,应 404(${r2.text.slice(0, 200)})`).toBe(404);
    expect(r2.body).toEqual({ error: 'session not found' });
    const r3 = await del(sidInWt, ghost);
    expect(r3.status, `目录名根本不存在,应 404(${r3.text.slice(0, 200)})`).toBe(404);
    expect(r3.body).toEqual({ error: 'session not found' });

    expect(snapshot(projDir(hashMain)), '主仓库目录原样').toEqual(before.main);
    expect(snapshot(projDir(hashWt)), '工作树目录原样').toEqual(before.wt);
    expect(exists(projDir(ghost)), '404 不应凭空建出目录').toBe(false);
  } finally { cleanup({ base, hashes }); }
});

test('E5 当前目录(工作树)里那份记录是 0 字节、主仓库目录有同编号的完整一份:只删当前目录的记录与附属目录,主仓库那份原样', async () => {
  const tag = uniqueTag();
  const base = makeBase(tag);
  let hashes = [];
  try {
    const { hashMain, hashWt } = makeRepoWithWorktree(base);
    hashes = [hashMain, hashWt];
    const sid = newSid();
    put(path.join(projDir(hashWt), `${sid}.jsonl`), '');
    put(path.join(projDir(hashWt), sid, 'tool-results', 'wt-out.txt'), 'wt output\n');
    mkSession(projDir(hashMain), sid);
    const beforeMain = snapshot(projDir(hashMain));
    const res = await del(sid, hashWt);
    expect(res.status, `0 字节记录也算存在,应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(exists(path.join(projDir(hashWt), `${sid}.jsonl`)), '工作树目录里的 0 字节记录已删').toBe(false);
    expect(exists(path.join(projDir(hashWt), sid)), '工作树目录里的附属目录已删').toBe(false);
    expect(snapshot(projDir(hashMain)), '主仓库目录里同编号的完整一份(记录与附属目录)原样还在').toEqual(beforeMain);
  } finally { cleanup({ base, hashes }); }
});

test('E6 记录文件删不掉(目录去掉写权限):500 + 非空错误文字,记录、附属目录、.archived、备份、sessions 登记全都不变', async () => {
  test.skip(process.getuid && process.getuid() === 0, 'root 身份不受目录写权限限制');
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  const ts = Date.now() - 3_600_000;
  try {
    mkSession(dir, sid);
    put(path.join(dir, `${sid}.jsonl.archived`), 'archived\n');
    put(path.join(dir, `${sid}.jsonl.histbak-${ts}-${'a'.repeat(24)}`), 'bk\n');
    put(path.join(sessionsRegDir(), `${sid}.json`), JSON.stringify({ sessionId: sid }));
    const before = snapshot(dir);
    fs.chmodSync(dir, 0o555);
    const res = await del(sid, hash);
    fs.chmodSync(dir, 0o755);
    expect(res.status, `应 500(${res.text.slice(0, 200)})`).toBe(500);
    expect(typeof res.body?.error, '响应体是 {error:<错误文字>}').toBe('string');
    expect(res.body.error.length, '错误文字非空').toBeGreaterThan(0);
    expect(res.body.error, '不能是 404 的文案').not.toBe('session not found');
    expect(snapshot(dir), '会话目录里一切(记录、附属目录、.archived、备份)原样').toEqual(before);
    expect(exists(path.join(sessionsRegDir(), `${sid}.json`)), 'sessions 登记也没被提前清掉').toBe(true);
  } finally {
    chmodTree(dir);
    cleanup({ hashes: [hash], regIds: [sid] });
  }
});

test('E7 附属目录删不掉(里面有只读子目录):仍 200 {deleted:true},记录已删,.archived 与 sessions 登记照常删,服务端日志不含路径', async () => {
  test.skip(process.getuid && process.getuid() === 0, 'root 身份不受目录写权限限制');
  const hash = `r220-${uniqueTag()}`;
  const dir = projDir(hash);
  const sid = newSid();
  try {
    mkSession(dir, sid);
    put(path.join(dir, sid, 'locked', 'inner.txt'), 'cannot be removed\n');
    put(path.join(dir, `${sid}.jsonl.archived`), 'archived\n');
    put(path.join(sessionsRegDir(), `${sid}.json`), JSON.stringify({ sessionId: sid }));
    fs.chmodSync(path.join(dir, sid, 'locked'), 0o555);
    const res = await del(sid, hash);
    fs.chmodSync(path.join(dir, sid, 'locked'), 0o755);
    expect(res.status, `附属目录删不掉不算失败,应 200(${res.text.slice(0, 200)})`).toBe(200);
    expect(res.body).toEqual({ deleted: true });
    expect(exists(path.join(dir, `${sid}.jsonl`)), '记录文件已删').toBe(false);
    expect(exists(path.join(dir, `${sid}.jsonl.archived`)), '.archived 照常删').toBe(false);
    expect(exists(path.join(sessionsRegDir(), `${sid}.json`)), 'sessions 登记照常删').toBe(false);
    expect(exists(path.join(dir, sid, 'locked', 'inner.txt')), '删不掉的那个文件还在(全部或部分留下)').toBe(true);
    const logs = serverLogs().map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }).join('\n');
    expect(logs.includes(projDir(hash)), '服务端日志里不应出现该会话目录的路径').toBe(false);
  } finally {
    chmodTree(dir);
    cleanup({ hashes: [hash], regIds: [sid] });
  }
});
