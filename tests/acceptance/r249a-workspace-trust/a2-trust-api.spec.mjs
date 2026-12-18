// 行为清单 20–25:信任接口 GET / POST /api/workspace-trust 的错误契约与写入行为。条目编号 = 接口文件第 4 节编号。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { makeEnv, sleep, jsonEq } from './helpers/env.mjs';

let env = null;
test.afterEach(async () => { if (env) { await env.cleanup(); env = null; } });
const sameBytes = (a, b, msg) => expect(Buffer.compare(a, b) === 0, msg).toBe(true);

test('T20 信任接口的路径错误:cwd 缺失或相对路径 400 INVALID,目录不存在 400 NOT_FOUND,~/.claude.json 不变', async () => {
  env = makeEnv('t20'); env.warmUp();
  await env.start();
  const before = env.claudeJsonBytes();
  const missingDir = path.join(env.work, 'not-exist-r249');
  const cases = [
    ['GET 缺 cwd', () => env.trustGet(undefined), 'INVALID'],
    ['GET 相对路径', () => env.trustGet('some/relative/dir'), 'INVALID'],
    ['GET 目录不存在', () => env.trustGet(missingDir), 'NOT_FOUND'],
    ['POST 缺 cwd', () => env.http('POST', '/api/workspace-trust', { expectRoot: '/x' }), 'INVALID'],
    ['POST 相对路径', () => env.trustPost('some/relative/dir', 'some/relative/dir'), 'INVALID'],
    ['POST 目录不存在', () => env.trustPost(missingDir, missingDir), 'NOT_FOUND'],
  ];
  for (const [name, call, code] of cases) {
    const r = await call();
    expect(r.status, `${name}:应 400,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(400);
    expect(r.body.ok, `${name}:ok 应为 false`).toBe(false);
    expect(r.body.code, `${name}:code`).toBe(code);
    expect(typeof r.body.error, `${name}:error 应为字符串`).toBe('string');
  }
  sameBytes(env.claudeJsonBytes(), before, '~/.claude.json 应逐字节不变');
});

test('T21 expectRoot 与实际的根不同(git 子目录却传子目录本身):409 TRUST_SCOPE_CHANGED,~/.claude.json 不变', async () => {
  env = makeEnv('t21'); env.warmUp();
  const g = env.ws('g21', { git: true, sub: 'pkg' });
  await env.start();
  const before = env.claudeJsonBytes();
  const r = await env.trustPost(g.sub, g.sub);
  expect(r.status, `应 409,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(409);
  expect(r.body.code).toBe('TRUST_SCOPE_CHANGED');
  sameBytes(env.claudeJsonBytes(), before, '~/.claude.json 应逐字节不变');
});

test('T22 ~/.claude.json.lock 一直新鲜:约 5 秒后 423 CONFIG_LOCKED 且文件不变;请求期间锁被删:200 并写入', async () => {
  env = makeEnv('t22'); env.warmUp();
  const w = env.ws('w22', { plainOnly: true });
  await env.start();
  const lock = `${env.claudeJson}.lock`;
  const before = env.claudeJsonBytes();
  fs.mkdirSync(lock);
  const keep = setInterval(() => { try { const n = new Date(); fs.utimesSync(lock, n, n); } catch { /* 锁已删 */ } }, 1000);
  let r1;
  try { r1 = await env.trustPost(w.dir, w.dir, { timeoutMs: 40_000 }); } finally { clearInterval(keep); }
  expect(r1.status, `应 423,实际 ${r1.status} ${r1.text.slice(0, 200)}`).toBe(423);
  expect(r1.body.code).toBe('CONFIG_LOCKED');
  expect(r1.ms, `应等约 5 秒才放弃,实际 ${r1.ms}ms`).toBeGreaterThanOrEqual(4000);
  expect(r1.ms, `等待不应远超 5 秒,实际 ${r1.ms}ms`).toBeLessThan(12_000);
  sameBytes(env.claudeJsonBytes(), before, '被锁时 ~/.claude.json 应逐字节不变');
  fs.rmSync(lock, { recursive: true, force: true });
  // 第二段:请求发出后很快删掉锁 → 写入成功
  fs.mkdirSync(lock);
  const pending = env.trustPost(w.dir, w.dir, { timeoutMs: 40_000 });
  await sleep(700);
  fs.rmSync(lock, { recursive: true, force: true });
  const r2 = await pending;
  expect(r2.status, `锁删掉后应 200,实际 ${r2.status} ${r2.text.slice(0, 200)}`).toBe(200);
  expect(r2.body.written).toBe(true);
  expect(env.claudeJsonObj().projects[w.dir].hasTrustDialogAccepted).toBe(true);
});

test('T23 ~/.claude.json 不是合法 JSON:409 CONFIG_UNREADABLE 且逐字节不变;文件不存在:200 并新建只含该条目的文件', async () => {
  env = makeEnv('t23'); env.warmUp();
  const w = env.ws('w23', { plainOnly: true });
  await env.start();
  fs.writeFileSync(env.claudeJson, '{ this is : not json,,');
  const bad = env.claudeJsonBytes();
  const r1 = await env.trustPost(w.dir, w.dir);
  expect(r1.status, `应 409,实际 ${r1.status} ${r1.text.slice(0, 200)}`).toBe(409);
  expect(r1.body.code).toBe('CONFIG_UNREADABLE');
  sameBytes(env.claudeJsonBytes(), bad, '不可解析的文件应逐字节不变');
  fs.rmSync(env.claudeJson);
  const r2 = await env.trustPost(w.dir, w.dir);
  expect(r2.status, `文件不存在应 200,实际 ${r2.status} ${r2.text.slice(0, 200)}`).toBe(200);
  const parsed = env.claudeJsonObj();
  expect(parsed, '应新建出可解析的 JSON 文件').not.toBeNull();
  expect(parsed.projects, 'projects 里应只有这一个条目,且只含这一项').toEqual({ [w.dir]: { hasTrustDialogAccepted: true } });
});

test('T24 ~/.claude.json 是符号链接:信任后仍是链接、指向原目标,目标文件里有这条记录', async () => {
  env = makeEnv('t24'); env.warmUp();
  const w = env.ws('w24', { plainOnly: true });
  const target = path.join(env.home, 'real-claude-config.json');
  fs.renameSync(env.claudeJson, target);
  fs.symlinkSync(target, env.claudeJson);
  await env.start();
  const before = JSON.parse(fs.readFileSync(target, 'utf8'));
  const r = await env.trustPost(w.dir, w.dir);
  expect(r.status, `应 200,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(200);
  expect(fs.lstatSync(env.claudeJson).isSymbolicLink(), '~/.claude.json 应仍是符号链接').toBe(true);
  expect(fs.readlinkSync(env.claudeJson), '应仍指向原来的目标').toBe(target);
  const after = JSON.parse(fs.readFileSync(target, 'utf8'));
  expect(after.projects[w.dir].hasTrustDialogAccepted, '目标文件里应有这条信任记录').toBe(true);
  delete after.projects[w.dir];
  expect(jsonEq(after, before), '目标文件其余内容应保持不变').toBe(true);
});

test('T25 命令行版本低于 2.1.341:信任接口 200 且 source 为 cc-gui,~/.claude.json 不变,不调用 workspace-trust,发消息仍得到回复', async () => {
  env = makeEnv('t25', { oldCli: true }); env.warmUp();
  const w = env.ws('w25');
  await env.start();
  const before = env.claudeJsonBytes();
  const r = await env.trustPost(w.dir, w.dir);
  expect(r.status, `应 200,实际 ${r.status} ${r.text.slice(0, 200)}`).toBe(200);
  expect(r.body.source).toBe('cc-gui');
  sameBytes(env.claudeJsonBytes(), before, '~/.claude.json 应逐字节不变');
  const t = await env.chat({ cwd: w.dir, prompt: `R249T25-${crypto.randomUUID()}`, clientTurnId: crypto.randomUUID() });
  expect(t.status, `信任后发消息应 200,实际 ${t.status} ${t.text}`).toBe(200);
  expect(t.ok, `应得到回复:${t.text}`).toBe(true);
  const lines = env.callLines();
  expect(lines.length, '命令行记录脚本应被后端调用过(否则本用例没有鉴别力)').toBeGreaterThan(0);
  expect(lines.filter((l) => /\tworkspace-trust\b/.test(l)), '参数记录里不应有 workspace-trust').toEqual([]);
});
