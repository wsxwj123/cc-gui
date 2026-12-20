#!/usr/bin/env node
// 单测:500 响应不带系统错误原文与路径(R209-4、R220-1⑤、R243-1)。
// 覆盖 11 处:
//   session-history.js 6 处——备份失败、改写失败(包装内返回值)、历史操作失败、体检失败、备份读取失败、打开备份位置失败;
//   sessions.js 删除会话路由 2 处——unlink 失败与外层 catch;
//   memory.js 3 处——PUT /memory、PUT /memory/entries/:file、DELETE /memory/entries/:file。
// 判据:响应体固定文案、不含注入的路径标志(MARK)与隔离临时目录(TMP)、不含系统错误码;日志行同样不出现 MARK 与 TMP。
// 故障注入只针对本测试自己的隔离文件路径;不碰真实 ~/.claude 与 ~/.claude-gui。
// Run: node tests/unit/check-error-no-path.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const MARK = 'SECRETPATH-7f3a';
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-err-nopath-')));
const HOME = path.join(TMP, 'home');
const PROJECTS = path.join(HOME, '.claude', 'projects');
const HASH = 'err-nopath';
const DIR = path.join(PROJECTS, HASH);
for (const d of [DIR, path.join(HOME, '.claude-gui'), path.join(HOME, '.claude', 'sessions')]) fs.mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.CLAUDE_CONFIG_DIR = path.join(HOME, '.claude');
process.env.CGUI_DISABLE_FILE_WATCHER = '1';
process.env.GIT_CEILING_DIRECTORIES = TMP;
delete process.env.CLAUDE_CODE_PROJECT_DIR_NAME;
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k) || /^(https?|all)_proxy$/i.test(k)) delete process.env[k];
if (os.homedir() !== HOME) { console.error('check-error-no-path: 家目录隔离没生效,退出'); process.exit(2); }

const fsp = createRequire(import.meta.url)('fs/promises');
const { default: express } = await import('express');
const SH = await import('../../server/routes/session-history.js');
const { default: sessionRoutes } = await import('../../server/routes/sessions.js');
const { default: memoryRoutes } = await import('../../server/routes/memory.js');
const { projectDirNameOf } = await import('../../server/utils/safe-path.js');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`  ok  ${name}`); }
  catch (e) { results.push(false); console.log(`  FAIL ${name}\n       ${String(e?.stack || e).split('\n').slice(0, 5).join('\n       ')}`); }
}

async function quiet(fn) {
  const lines = [];
  const [ol, oe, ow] = [console.log, console.error, console.warn];
  console.log = (...a) => { lines.push(a.map(String).join(' ')); };
  console.error = console.log;
  console.warn = console.log;
  try { return { v: await fn(), lines }; } finally { console.log = ol; console.error = oe; console.warn = ow; }
}
function clean(text, label) {
  assert.ok(!text.includes(MARK), `${label}:响应/日志回显了系统错误原文(${MARK}):${String(text).slice(0, 240)}`);
  assert.ok(!text.includes(TMP), `${label}:响应/日志回显了隔离路径:${String(text).slice(0, 240)}`);
}

const app = express();
app.use(express.json());
app.use('/api', SH.default);
app.use('/api', sessionRoutes);
app.use('/api', memoryRoutes);
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const port = server.address().port;
const call = (method, p, body) => new Promise((resolve, reject) => {
  const data = body === undefined ? '' : JSON.stringify(body);
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) };
  const req = http.request({ host: '127.0.0.1', port, path: `/api${p}`, method, headers }, (res) => {
    let s = ''; res.on('data', (c) => { s += c; });
    res.on('end', () => { let b = null; try { b = JSON.parse(s); } catch { /* 非 JSON */ } resolve({ status: res.statusCode, body: b, text: s }); });
  });
  req.on('error', reject); req.end(data);
});

async function patchFsp(name, fn) {
  const orig = fsp[name];
  fsp[name] = fn;
  syncBuiltinESMExports();
  return async () => { fsp[name] = orig; syncBuiltinESMExports(); };
}

try {
  // ── session-history.js 包装内返回值(备份失败、改写失败) ──
  await check('① 改写抛错:返回 error 为固定文案「改写失败,原会话可能未改动」,不带系统原文与路径', async () => {
    const sid = randomUUID();
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'hi' } })}\n`);
    const ctx = { file, raw: 'RAW', sid, projectHash: HASH, principal: 'local' };
    const { v: out, lines } = await quiet(() => SH.__runWithHistoryBackup(ctx, async () => {
      throw new Error(`rename boom ${MARK} ${file}`);
    }));
    assert.deepEqual(out, { ok: false, status: 500, code: 'SESSION_WRITE_FAILED', error: '改写失败,原会话可能未改动' });
    clean(lines.join('\n'), '改写抛错的日志');
    assert.ok(!lines.join('\n').includes('rename boom'), '日志不得记系统错误原文');
    assert.ok(lines.join('\n').includes('Error'), '日志应保留错误类名');
  });
  await check('② 写备份抛错:返回 error 为固定文案「备份失败,会话未改动」,不带系统原文与路径', async () => {
    const sid = randomUUID();
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'hi' } })}\n`);
    function* halfThenFail() { yield 'half-'; throw Object.assign(new Error(`disk full ${MARK} ${file}`), { code: 'ENOSPC' }); }
    const ctx = { file, raw: halfThenFail(), sid, projectHash: HASH, principal: 'local' };
    let called = false;
    const { v: out, lines } = await quiet(() => SH.__runWithHistoryBackup(ctx, async () => { called = true; return { outcome: { ok: true } }; }));
    assert.equal(called, false, '备份失败不改写');
    assert.deepEqual(out, { ok: false, status: 500, code: 'SESSION_BACKUP_FAILED', error: '备份失败,会话未改动' });
    clean(lines.join('\n'), '写备份抛错的日志');
    assert.ok(!lines.join('\n').includes('disk full'), '日志不得记系统错误原文');
    assert.ok(lines.join('\n').includes('ENOSPC'), '日志应保留错误码');
  });

  // ── sessions.js 删除会话路由:unlink 失败(697)与外层 catch ──
  await check('③ 删除会话 unlink 失败:500 固定文案「无法删除会话文件」(前端另拼「删除失败：」前缀,避免重复),不带系统原文与路径', async () => {
    const sid = randomUUID();
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.mkdirSync(path.join(file, 'keep'), { recursive: true }); // 目录占用 jsonl 路径 → unlink 失败且错误原文含完整路径
    const { v: r, lines } = await quiet(() => call('DELETE', `/sessions/${sid}?projectHash=${HASH}`));
    assert.equal(r.status, 500, r.text.slice(0, 240));
    assert.deepEqual(r.body, { error: '无法删除会话文件' });
    clean(r.text, '删会话 unlink 失败响应');
    clean(lines.join('\n'), '删会话 unlink 失败日志');
  });
  await check('④ 删除会话路由源码:两处 500(内层 unlink 失败与外层 catch)都回固定文案,路由体内不出现 .message', async () => {
    const src = fs.readFileSync(new URL('../../server/routes/sessions.js', import.meta.url), 'utf8');
    const a = src.indexOf("router.delete('/sessions/:sessionId'");
    assert.ok(a > 0, '找不到删除会话路由');
    const b = src.indexOf('\nrouter.', a + 10);
    assert.ok(b > a, '找不到删除会话路由结束位置');
    const body = src.slice(a, b);
    assert.ok(!body.includes('.message'), '删除会话路由仍把系统错误原文拼进响应');
    assert.equal((body.match(/error: '无法删除会话文件'/g) || []).length, 2, '内层与外层两处 500 都应为固定文案');
    assert.ok(!/error:\s*'[^']*'\s*\+/.test(body) && !/error:\s*`/.test(body), '两处 error 必须是不含拼接的固定字面量');
  });

  // ── memory.js 三处 ──
  await check('⑤ PUT /api/memory 写失败:500 固定文案「保存失败」,不带系统原文与路径', async () => {
    const claudeMd = path.join(HOME, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.join(claudeMd, 'keep'), { recursive: true }); // 目录占用文件路径 → writeFile EISDIR,原文含路径
    const { v: r, lines } = await quiet(() => call('PUT', '/memory', { level: 'user', content: 'x' }));
    assert.equal(r.status, 500, r.text.slice(0, 240));
    assert.deepEqual(r.body, { error: '保存失败' });
    clean(r.text, 'PUT /memory 失败响应');
    clean(lines.join('\n'), 'PUT /memory 失败日志');
    fs.rmSync(claudeMd, { recursive: true, force: true });
  });
  await check('⑥ PUT /api/memory/entries/:file 写失败:500 固定文案「保存失败」,不带系统原文与路径', async () => {
    const W = path.join(HOME, 'ws-mem');
    fs.mkdirSync(W, { recursive: true });
    const mdir = path.join(PROJECTS, projectDirNameOf(fs.realpathSync(W)), 'memory');
    fs.mkdirSync(path.join(mdir, 'note.md', 'keep'), { recursive: true });
    const { v: r, lines } = await quiet(() => call('PUT', '/memory/entries/note.md', { cwd: W, content: 'x' }));
    assert.equal(r.status, 500, r.text.slice(0, 240));
    assert.deepEqual(r.body, { error: '保存失败' });
    clean(r.text, 'PUT 自动记忆失败响应');
    clean(lines.join('\n'), 'PUT 自动记忆失败日志');
  });
  await check('⑦ DELETE /api/memory/entries/:file 失败:500 固定文案「删除失败」,不带系统原文与路径', async () => {
    const W = path.join(HOME, 'ws-mem');
    const mdir = path.join(PROJECTS, projectDirNameOf(fs.realpathSync(W)), 'memory');
    fs.mkdirSync(path.join(mdir, 'note.md', 'keep'), { recursive: true }); // 非空目录占条目路径 → unlink 失败,原文含路径
    const { v: r, lines } = await quiet(() => call('DELETE', `/memory/entries/note.md?cwd=${encodeURIComponent(W)}`));
    assert.equal(r.status, 500, r.text.slice(0, 240));
    assert.deepEqual(r.body, { error: '删除失败' });
    clean(r.text, 'DELETE 自动记忆失败响应');
    clean(lines.join('\n'), 'DELETE 自动记忆失败日志');
  });

  // ── session-history.js 路由级三处 + 源码锚(历史操作失败兜底难注入) ──
  await check('⑧ GET 体检 500:固定文案「服务内部错误」(前端另拼「体检失败：」前缀,避免重复),保持 {ok:false,code,error} 形状,不带系统原文与路径', async () => {
    const sid = randomUUID();
    const file = path.join(DIR, `${sid}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'q' } })}\n`);
    const orig = fsp.readFile;
    const restore = await patchFsp('readFile', async (p, ...rest) => {
      if (p === file) return { toString() { throw new Error(`boom ${MARK} ${file}`); } };
      return orig(p, ...rest);
    });
    try {
      const { v: r, lines } = await quiet(() => call('GET', `/sessions/${sid}/repair-official-compat?projectHash=${HASH}`));
      assert.equal(r.status, 500, r.text.slice(0, 240));
      assert.deepEqual(r.body, { ok: false, code: 'SESSION_OPERATION_FAILED', error: '服务内部错误' });
      clean(r.text, '体检查询失败响应');
      clean(lines.join('\n'), '体检查询失败日志');
    } finally { await restore(); }
  });
  if (process.platform !== 'win32') {
    await check('⑨ POST 打开备份位置 500:固定文案「打开备份位置失败」,不带系统原文与路径(假 open 触发失败)', async () => {
      const sid = randomUUID();
      const now = Date.now() + 1;
      const token = 'c'.repeat(24);
      fs.writeFileSync(path.join(DIR, `${sid}.jsonl`), 'x\n');
      const bak = path.join(DIR, `${sid}.jsonl.histbak-${now}-${token}`);
      fs.writeFileSync(bak, 'raw\n');
      const ref = `bk-${now.toString(36)}-${token}`;
      const fakeBin = path.join(TMP, 'fake-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const flag = path.join(TMP, 'fake-open-called');
      fs.writeFileSync(path.join(fakeBin, 'open'), `#!/bin/sh\necho called > '${flag}'\necho "LSOpenURLsWithRole() failed for ${MARK}" >&2\nexit 1\n`, { mode: 0o755 });
      const oldPath = process.env.PATH;
      process.env.PATH = `${fakeBin}${path.delimiter}${oldPath || '/usr/bin:/bin'}`;
      try {
        const { v: r, lines } = await quiet(() => call('POST', `/sessions/${sid}/backups/${ref}/reveal`, {}));
        assert.ok(fs.existsSync(flag), '故障注入没生效:假 open 没有被调用');
        assert.equal(r.status, 500, r.text.slice(0, 240));
        assert.deepEqual(r.body, { ok: false, code: 'SESSION_OPERATION_FAILED', error: '打开备份位置失败' });
        clean(r.text, '打开备份位置失败响应');
        clean(lines.join('\n'), '打开备份位置失败日志');
      } finally { process.env.PATH = oldPath; }
    });
  } else {
    console.log('  skip ⑨ Windows 下 explorer 失败被吞,「打开备份位置失败」分支不可达');
  }
  // 「历史操作失败」与「备份读取失败」两处是兜底 catch:前者要 handleHistoryOp 自身抛出,后者前面的 stat 失败已被内层
  // 转为 404,难以用故障注入到达;由下面的源码锚与「全文不得拼接错误原文」共同看守。
  await check('⑩ 源码锚:session-history.js 无 ${err.message}/${e.message} 拼接且六条固定文案齐全;memory.js 三处为固定文案且无 err.message', async () => {
    const sh = fs.readFileSync(new URL('../../server/routes/session-history.js', import.meta.url), 'utf8');
    assert.ok(!sh.includes('${err.message}') && !sh.includes('${e.message}'), 'session-history.js 仍把系统错误原文拼进文案');
    for (const re of [
      /error: '备份失败,会话未改动'/,
      /error: '改写失败,原会话可能未改动'/,
      /fail\(res, 500, 'SESSION_OPERATION_FAILED', '历史操作失败'\)/,
      /fail\(res, 500, 'SESSION_OPERATION_FAILED', '服务内部错误'\)/,
      /fail\(res, 500, 'SESSION_OPERATION_FAILED', '备份读取失败'\)/,
      /fail\(res, 500, 'SESSION_OPERATION_FAILED', '打开备份位置失败'\)/,
    ]) {
      assert.match(sh, re, `session-history.js 缺完整固定文案:${re}`);
    }
    const mem = fs.readFileSync(new URL('../../server/routes/memory.js', import.meta.url), 'utf8');
    assert.ok(!mem.includes('err.message'), 'memory.js 仍把系统错误原文回给页面');
    assert.equal((mem.match(/res\.status\(500\)\.json\(\{ error: '保存失败' \}\)/g) || []).length, 2, 'memory.js 两处保存失败应为固定文案');
    assert.equal((mem.match(/res\.status\(500\)\.json\(\{ error: '删除失败' \}\)/g) || []).length, 1, 'memory.js 删除失败应为固定文案');
  });
} finally {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
  fs.rmSync(TMP, { recursive: true, force: true });
}

const passed = results.filter(Boolean).length;
const failed = results.length - passed;
console.log(`check-error-no-path: ${passed} 项通过, ${failed} 项失败`);
process.exit(failed ? 1 : 0);
