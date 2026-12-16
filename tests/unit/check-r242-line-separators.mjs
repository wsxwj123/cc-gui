#!/usr/bin/env node
// r242:读会话记录只按 \n 切行(与命令行、开发包同口径)。JSON.stringify 不转义 U+2028 / U+2029,
// 改前 readline 把它们当换行,含它们的记录被切成几段坏行、整条丢掉(分叉新文件缺这条、后一条成了无父的新根)。锁住:
//   ① forEachLineNL:跨块的行、\r\n 去 \r、记录里的 U+2028 / U+2029 与单独的 \r 不切行、末段没有 \n 也算一行、
//      多字节字符跨块(流没设编码时自己按 utf8 解码)、返回 false 提前收工并销毁流、onLine 抛错 / 流出错 → 拒绝;
//   ② parseJsonl(含 limit / skip)/ streamJsonl / readJsonlEdges / scanJsonlRange / readTailWindow:
//      含这两个字符的 6 条记录整条读到(\n 行尾、\r\n 行尾、末行没换行、5MB 长行);
//   ③ 分叉(forkCore,整份与锚点):新文件 6 条消息记录,含该记录,父链不断。
// 隔离家目录(带 cu-preload 重跑自己,同 check-r222-native-fork)。node tests/unit/check-r242-line-separators.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
if (process.platform === 'win32') {
  console.log('check-r242-line-separators: skipped on win32(分叉段依赖 POSIX 夹具)');
  process.exit(0);
}
if (!process.env.CU_TEST_HOME) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'cgui-r242-unit-')));
  const home = join(tmp, 'home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CU_TEST_HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CGUI_DISABLE_FILE_WATCHER: '1' };
  for (const k of Object.keys(env)) if (k.startsWith('ANTHROPIC_') || k.startsWith('CU_ALLOW_') || k === 'CLAUDE_CODE_OAUTH_TOKEN' || k === 'CGUI_ENABLE_LOCAL_ROUTES') delete env[k];
  const preload = pathToFileURL(join(dirname(SELF), 'q8-helpers', 'cu-preload.mjs')).href;
  const r = spawnSync(process.execPath, ['--import', preload, SELF], { env, stdio: 'inherit' });
  rmSync(tmp, { recursive: true, force: true });
  process.exit(r.status ?? 1);
}

const HOME = realpathSync(process.env.CU_TEST_HOME);
assert.equal(homedir(), process.env.CU_TEST_HOME, 'cu-preload 生效:homedir 指到隔离目录');
const TMP = dirname(HOME);
const { forEachLineNL, parseJsonl, streamJsonl, readJsonlEdges, scanJsonlRange, readTailWindow } = await import('../../server/utils/jsonl-parser.js');

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed += 1; };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed += 1; };
let fileNo = 0;
const write = (content) => { const f = join(TMP, `f${fileNo++}.jsonl`); writeFileSync(f, content); return f; };
const collect = async (readable, stopAfter = Infinity) => {
  const lines = [];
  const res = await forEachLineNL(readable, (line) => { lines.push(line); return lines.length < stopAfter; });
  return { lines, ...res };
};

// ── ① forEachLineNL ──────────────────────────────────────────────────────
{
  const chunks = ['{"a":1}\r', '\n{"b":"x', `${LS}y${PS}z"}\n`, '\n', '{"c":1}\r{"d":2}\n{"e":', '5}'];
  const r = await collect(Readable.from(chunks, { objectMode: false }));
  eq(r.lines, ['{"a":1}', `{"b":"x${LS}y${PS}z"}`, '', '{"c":1}\r{"d":2}', '{"e":5}'],
    '跨块拼行;\r\n 去 \r(\r 与 \n 分在两块也一样);U+2028 / U+2029 与单独的 \r 不切行;空行照交;末段没有 \n 也算一行');
  eq(r.stopped, false, '读到结尾 → stopped:false');
  eq((await collect(Readable.from(['a\n', 'b\r'], { objectMode: false }))).lines, ['a', 'b'], '末段的行尾 \r 去掉');
  eq((await collect(Readable.from(['a\n'], { objectMode: false }))).lines, ['a'], '以 \n 结尾:不多交一个空行');
  // 流没设编码(Buffer 块):多字节字符与 U+2028 被块边界切开也能拼对
  const bytes = Buffer.from(`{"t":"中${LS}文😀"}\n{"u":1}\n`);
  const bufChunks = [];
  for (let i = 0; i < bytes.length; i += 1) bufChunks.push(bytes.subarray(i, i + 1));
  eq((await collect(Readable.from(bufChunks, { objectMode: false }))).lines, [`{"t":"中${LS}文😀"}`, '{"u":1}'], '逐字节送入的 Buffer 流');
  // 返回 false → 同一块里剩下的行不再交出,流被销毁(文件流 = 关 fd)
  const many = write(Array.from({ length: 500 }, (_, i) => `{"i":${i}}`).join('\n'));
  const fsStream = createReadStream(many, { encoding: 'utf-8' });
  const early = await collect(fsStream, 3);
  eq(early.lines.length, 3, '返回 false 后不再交出');
  eq(early.stopped, true, '提前收工 → stopped:true');
  ok(fsStream.destroyed, '提前收工销毁了流');
  // 调用方销毁流(中止)→ stopped:true
  const aborted = createReadStream(many, { encoding: 'utf-8' });
  const pending = forEachLineNL(aborted, () => {});
  aborted.destroy();
  eq((await pending).stopped, true, '流被调用方销毁 → stopped:true');
  // onLine 抛错 / 流出错 → 拒绝
  await assert.rejects(forEachLineNL(createReadStream(many, { encoding: 'utf-8' }), () => { throw new Error('boom'); }), /boom/); passed += 1;
  const missing = createReadStream(join(TMP, 'nope.jsonl'), { encoding: 'utf-8' });
  await assert.rejects(forEachLineNL(missing, () => {}), { code: 'ENOENT' }); passed += 1;
}

// ── ② 各读取函数:6 条记录,第 3 条带 U+2028、第 4 条带 U+2029 ───────────────
const recs = (fill = '') => [
  { type: 'user', n: 1, text: '第一条' },
  { type: 'assistant', n: 2, text: '第二条' },
  { type: 'user', n: 3, text: `前半${LS}后半${fill}` },
  { type: 'assistant', n: 4, text: `甲${PS}乙` },
  { type: 'user', n: 5, text: '第五条' },
  { type: 'assistant', n: 6, text: '第六条' },
];
for (const [label, eol, finalEol, fill] of [
  ['\\n 行尾', '\n', true, ''],
  ['\\r\\n 行尾', '\r\n', true, ''],
  ['末行没换行', '\n', false, ''],
  ['5MB 长行', '\n', true, 'x'.repeat(5 * 1024 * 1024)],
]) {
  const want = recs(fill);
  const content = want.map((r) => JSON.stringify(r)).join(eol) + (finalEol ? eol : '');
  ok(content.includes(LS) && content.includes(PS), `${label}:夹具里两个字符以原始字符落盘`);
  const file = write(content);
  const size = statSync(file).size;
  eq(await parseJsonl(file), want, `${label}:parseJsonl 6 条齐全、第 3、4 条完整`);
  eq(await parseJsonl(file, { limit: 3 }), want.slice(0, 3), `${label}:parseJsonl limit 3`);
  eq(await parseJsonl(file, { skip: 2 }), want.slice(2), `${label}:parseJsonl skip 2`);
  const streamed = [];
  eq(await streamJsonl(file, (r) => streamed.push(r)), 6, `${label}:streamJsonl 计 6 条`);
  eq(streamed, want, `${label}:streamJsonl 逐条相同`);
  const raw = [];
  const edges = await readJsonlEdges(file, 3, (line) => raw.push(line));
  eq({ head: edges.head, tail: edges.tail, totalLines: edges.totalLines }, { head: want.slice(0, 3), tail: want.slice(3), totalLines: 6 }, `${label}:readJsonlEdges 行数 6、头尾完整`);
  ok(raw.every((l) => !l.endsWith('\r')), `${label}:readJsonlEdges 交出的原始行不带行尾 \r`);
  const scanned = [];
  await scanJsonlRange(file, { requireNewline: false, onRecord: (r) => scanned.push(r) });
  eq(scanned, want, `${label}:scanJsonlRange 6 条齐全`);
  // 5MB 那行用默认块大小:1KB 块往回读 5MB 的单行要拼几千次缓冲,与本条要锁的断行口径无关
  const tw = await readTailWindow(file, size, { minLines: 40, blockBytes: fill ? 256 * 1024 : 1024 });
  eq(tw.lines.map((l) => JSON.parse(l)), want, `${label}:readTailWindow 6 行、每行可解析`);
  eq(tw.startOffset, 0, `${label}:readTailWindow 从文件头起`);
}

// ── ③ 分叉:新文件含带 U+2028 的记录,父链不断 ─────────────────────────────
{
  const native = await import('../../server/services/fork-native.js');
  const { resolveProjectDirName } = await import('../../server/utils/safe-path.js');
  const sentinelDir = await native.forkSentinelDir();
  const cwd = join(TMP, 'ws', 'r242-fork');
  mkdirSync(cwd, { recursive: true });
  const pdir = join(HOME, '.claude', 'projects', (await resolveProjectDirName(cwd)).name);
  mkdirSync(pdir, { recursive: true });
  const sid = randomUUID();
  let clock = Date.parse('2026-12-16T00:00:00.000Z');
  const base = () => ({ isSidechain: false, userType: 'external', cwd, sessionId: sid, version: '2.1.341', gitBranch: '', uuid: randomUUID(), timestamp: new Date((clock += 1000)).toISOString() });
  const user = (p, content) => ({ parentUuid: p, ...base(), type: 'user', message: { role: 'user', content } });
  const asst = (p, content) => ({ parentUuid: p, ...base(), type: 'assistant', message: { id: `msg_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', model: 'claude-x', content } });
  const text = (t) => [{ type: 'text', text: t }];
  const chain = [];
  chain.push(user(null, '第一条提问'));
  chain.push(asst(chain[0].uuid, [{ type: 'tool_use', id: 'toolu_r242unit', name: 'Bash', input: { command: 'echo' } }]));
  chain.push(user(chain[1].uuid, [{ type: 'tool_result', tool_use_id: 'toolu_r242unit', content: `前半${LS}后半` }]));
  chain.push(asst(chain[2].uuid, text('第四条答复')));
  chain.push(user(chain[3].uuid, '第五条提问'));
  chain.push(asst(chain[4].uuid, text('第六条答复')));
  const srcFile = join(pdir, `${sid}.jsonl`);
  writeFileSync(srcFile, chain.map((r) => JSON.stringify(r)).join('\n') + '\n');
  ok(readFileSync(srcFile, 'utf8').includes(LS), '夹具:U+2028 以原始字符落盘');
  for (const [label, anchor] of [['整份', null], ['锚点在第 6 条', chain[5].uuid]]) {
    const tmpPath = join(pdir, `.${randomUUID()}${native.FORK_TMP_SUFFIX}`);
    await native.forkCore({ srcFile, sessionId: sid, upToUuid: anchor, title: 't', sentinelDir, tmpPath });
    const out = readFileSync(tmpPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
      .filter((r) => r.type === 'user' || r.type === 'assistant');
    unlinkSync(tmpPath);
    eq(out.length, 6, `${label}:新文件 6 条消息记录`);
    ok(out[2].message.content[0].content === `前半${LS}后半`, `${label}:第 3 条工具结果文字完整`);
    eq(out.slice(1).map((r) => r.parentUuid), out.slice(0, 5).map((r) => r.uuid), `${label}:父链不断(第 4 条的上一条是第 3 条)`);
  }
}

// ── ④ chat.js readHistoricalContextMeta:取 cwd 与模型的记录里带 U+2028 / U+2029(\r\n 行尾)也读得到 ─────
//   改前 readline 把这两行各切成两段坏行:cwd 取不到('')、模型取不到(null)。
{
  const chat = await import('../../server/routes/chat.js');
  const proj = '-tmp-r242-meta';
  const dir = join(HOME, '.claude', 'projects', proj);
  mkdirSync(dir, { recursive: true });
  const sid = 'r242-meta';
  writeFileSync(join(dir, `${sid}.jsonl`), [
    JSON.stringify({ type: 'user', message: { role: 'user', content: `问${LS}题` }, cwd: '/tmp/r242-meta-cwd' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `答${PS}复` }], model: 'model-r242' } }),
  ].join('\r\n') + '\r\n');
  eq(await chat.readHistoricalContextMeta(sid), { sessionId: sid, projectHash: proj, cwd: '/tmp/r242-meta-cwd', model: 'model-r242' },
    'readHistoricalContextMeta 只按 \\n 切:cwd 与模型都取到');
}

// ── ⑤ computer-use MCP 服务读标准输入只按 \n 切:参数里带 U+2028 / U+2029 的请求不丢 ────────────────
//   改前 readline 把这一行请求切成两段,两段都解析失败,id=1 收不到结果。子进程沿用本进程的 execArgv(cu-preload 与隔离家目录)。
{
  const { spawn } = await import('node:child_process');
  const script = join(dirname(SELF), '..', '..', 'server', 'computer-use', 'mcp-server.js');
  const child = spawn(process.execPath, [...process.execArgv, script], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  const replies = [];
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    out += d;
    for (let i = out.indexOf('\n'); i !== -1; i = out.indexOf('\n')) {
      try { replies.push(JSON.parse(out.slice(0, i))); } catch { /* 非 JSON 输出不计 */ }
      out = out.slice(i + 1);
    }
  });
  const req = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: `unit${LS}r242${PS}`, version: '0' } } };
  const line = JSON.stringify(req);
  ok(line.includes(LS) && line.includes(PS), '夹具:请求行里两个字符是原始字符');
  child.stdin.write(`${line}\n`);
  const t0 = Date.now();
  while (!replies.some((m) => m.id === 1) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 50));
  child.kill('SIGTERM');
  const reply = replies.find((m) => m.id === 1);
  ok(reply && reply.result, `参数里带 U+2028 / U+2029 的 initialize 得到 id=1 的结果(收到 ${JSON.stringify(replies).slice(0, 200)})`);
  ok(!replies.some((m) => m.error && m.error.code === -32700), '没有半截请求的解析错误');
}

// chat.js 载入后可能留着定时器等句柄:写完结果再显式退出
process.stdout.write(`check-r242-line-separators: PASS(${passed} 项)\n`, () => process.exit(0));
