#!/usr/bin/env node
// 批L L1-b:后台代理的权限应答通道(PermissionRequest hook bridge)。
// 端到端真跑 server/hooks/permission-request-hook.mjs —— 起一个假 bridge(临时口),
// 用真 stdin 喂 hook 输入,断言 stdout 的裁决形态。三条出路都要覆盖:
//   allow / deny / GUI 不可达(必须 fail-safe 拒绝,绝不 fail-open)。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(root, 'server/hooks/permission-request-hook.mjs');
// 端口一律取 OS 临时口:写死会被同跑的用例抢,制造随机假红。
// 「确定没人听」的死口:起来拿到号立刻关掉。
async function closedPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
const DEAD_PORT = await closedPort();

const HOOK_INPUT = {
  session_id: 'bg-sid-1',
  transcript_path: '/tmp/x.jsonl',
  cwd: '/tmp/proj',
  permission_mode: 'default',
  hook_event_name: 'PermissionRequest',
  tool_name: 'Write',
  tool_input: { file_path: '/tmp/proj/a.txt', content: 'hi' },
};

// hook 脚本跑一遍:喂 stdin,收 stdout。
function runHook(port, { timeoutMs = 8000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [HOOK, String(port)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CGUI_HOOK_TIMEOUT_MS: '3000', ...env },
    });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} reject(new Error('hook 未在预期时间内退出')); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ out, err, code }); });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.stdin.end(JSON.stringify(HOOK_INPUT));
  });
}

// 假 bridge:记录收到的请求体,按 reply 回应(reply=null → 一直挂起不回)。
function startBridge(reply) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      // 只记授权端点的请求:端口上若正好有别的东西在轮询,会把"hook 发了几次请求"的
      // 断言搅成随机值。
      if (req.url === '/api/permissions/request') {
        received.push({ url: req.url, body: (() => { try { return JSON.parse(body); } catch { return null; } })() });
      }
      if (reply === null) return; // 挂起(模拟"等用户点击"),永不响应
      res.writeHead(reply.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.json ?? {}));
    });
  });
  return new Promise((resolve, reject) => {
    // unref:端口上若有别的东西在轮询,它挂起的连接会让 server.close() 迟迟不放手、
    // 测试进程永不退出。listen 失败必须 reject —— 否则端口被占时这个 Promise 永远不
    // resolve,测试表现为"卡住"而不是"失败",最难查。
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.unref(); resolve({ server, received, port: server.address().port }); });
  });
}

// 关闭假 bridge:必须连带掐断已建立的连接。case ⑦ 故意不响应,连接会一直挂着 ——
// 只 close() 的话端口不会真正释放,下一个用例(或下一次运行)bind 就 EADDRINUSE。
function stopBridge(server) {
  try { server.closeAllConnections?.(); } catch {}
  server.close();
}

const decisionOf = (out) => {
  const parsed = JSON.parse(out);
  assert.equal(parsed.hookSpecificOutput?.hookEventName, 'PermissionRequest', 'hookEventName 必须是 PermissionRequest');
  return parsed.hookSpecificOutput.decision;
};

// ── ① allow:用户在界面点了允许 ─────────────────────────────────────────
{
  const { server, received, port } = await startBridge({ json: { decision: 'allow' } });
  const { out, code } = await runHook(port);
  stopBridge(server);
  assert.equal(code, 0, 'hook 必须以 0 退出(非 0 会被 CLI 当执行失败)');
  assert.deepEqual(decisionOf(out), { behavior: 'allow' });
  // 请求体要能被 GUI 的挂起式端点直接消费
  assert.equal(received.length, 1, '必须只 POST 一次');
  assert.equal(received[0].url, '/api/permissions/request');
  assert.deepEqual(received[0].body, {
    toolName: 'Write',
    toolInput: { file_path: '/tmp/proj/a.txt', content: 'hi' },
    sessionId: 'bg-sid-1',
    cwd: '/tmp/proj',
    hookEvent: 'PermissionRequest',
    bgAgent: true,
  }, 'hook 输入必须完整翻译成 bridge 请求体(bgAgent 标记决定卡片可见性)');
}

// ── ② allow + updatedInput:用户改过入参后允许 ───────────────────────────
{
  const upd = { file_path: '/tmp/proj/a.txt', content: 'edited' };
  const { server, port } = await startBridge({ json: { decision: 'allow', updatedInput: upd } });
  const { out } = await runHook(port);
  stopBridge(server);
  assert.deepEqual(decisionOf(out), { behavior: 'allow', updatedInput: upd }, '改过的入参要带回 CLI');
}

// ── ③ deny:用户拒绝,理由要带回去 ───────────────────────────────────────
{
  const { server, port } = await startBridge({ json: { decision: 'deny', reason: '不要动这个文件' } });
  const { out } = await runHook(port);
  stopBridge(server);
  const d = decisionOf(out);
  assert.equal(d.behavior, 'deny');
  assert.equal(d.message, '不要动这个文件');
}

// ── ④ fail-safe:GUI 不可达 → 必须 deny,绝不 fail-open ──────────────────
{
  // 没有任何东西监听 DEAD_PORT(拿到端口号后立刻关掉)
  const { out, code } = await runHook(DEAD_PORT);
  assert.equal(code, 0);
  const d = decisionOf(out);
  assert.equal(d.behavior, 'deny', 'GUI 不可达必须拒绝(放行=静默绕过整个权限体系)');
  assert.ok(/无法连接/.test(d.message), '拒绝理由要说清是连不上 GUI');
}

// ── ⑤ fail-safe:非 2xx → deny ─────────────────────────────────────────
{
  const { server, port } = await startBridge({ status: 403, json: { error: 'nope' } });
  const { out } = await runHook(port);
  stopBridge(server);
  const d = decisionOf(out);
  assert.equal(d.behavior, 'deny');
  assert.ok(/403/.test(d.message), '拒绝理由要带上状态码');
}

// ── ⑥ fail-safe:响应不是 JSON → deny ──────────────────────────────────
{
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('not json'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  const { out } = await runHook(server.address().port);
  stopBridge(server);
  assert.equal(decisionOf(out).behavior, 'deny', '响应不可解析同样按拒绝处理');
}

// ── ⑦ fail-safe:一直挂着不回(用户没应答)→ 自己超时后 deny ─────────────
// 真实配置里 hook timeout=300s、脚本自己 295s 先超时;这里用 CGUI_HOOK_TIMEOUT_MS=3s 压缩。
{
  const { server, port } = await startBridge(null);
  const t0 = Date.now();
  const { out } = await runHook(port, { timeoutMs: 12000 });
  stopBridge(server);
  const d = decisionOf(out);
  assert.equal(d.behavior, 'deny', '超时必须自己吐 deny —— 被 hook timeout 杀掉就没有任何输出');
  assert.ok(/等待授权超过/.test(d.message), '超时理由要说清是等太久');
  assert.ok(Date.now() - t0 >= 2500, '必须真的等满超时窗口,不能立刻放弃');
}

// ── ⑧ fail-safe:stdin 读不出工具名 → 直接 deny,不弹"unknown"卡 ──────────
{
  // r241:本脚本同时挂 PreToolUse,stdin 读不懂时分不清是哪个事件,只能走两个事件下都算拦下的出口:退出码 2 + stderr。
  const { server, received, port } = await startBridge({ json: { decision: 'allow' } });
  const feed = (text) => new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK, String(port)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ out, err, code }));
    p.stdin.end(text);
  });
  const bad = await feed('not json at all');
  assert.equal(bad.code, 2, 'stdin 读不懂必须以退出码 2 结束(两个事件下都是拦下)');
  assert.ok(/按拒绝处理/.test(bad.err), 'stderr 要说清按拒绝处理');
  assert.equal(bad.out, '', '退出码 2 时不输出 JSON(命令行不解析 stdout)');
  // PermissionRequest 事件但读不出工具名:照旧 deny,不弹"unknown"卡。
  const noTool = await feed(JSON.stringify({ ...HOOK_INPUT, tool_name: undefined }));
  stopBridge(server);
  const d = decisionOf(noTool.out);
  assert.equal(d.behavior, 'deny', '解析不出工具名必须拒绝');
  assert.ok(/缺少工具名/.test(d.message), '理由要说清是没解析出工具名');
  assert.equal(received.length, 0, '不得为这种请求弹卡(用户看到 unknown 无从判断)');
}

// ── ⑨ 派发侧接线守卫(agents.js 里的 hook 挂载与档位)─────────────────────
{
  const src = readFileSync(join(root, 'server/routes/agents.js'), 'utf8');
  assert.ok(/BG_PERMISSION_MODES = new Set\(\['default', 'acceptEdits', 'plan'\]\)/.test(src), '三档白名单');
  // r241:不带档位时仍是 acceptEdits;白名单外回 400(不再静默按 acceptEdits);三档都挂钩子(acceptEdits 挂 PreToolUse)。
  assert.ok(/if \(permissionMode != null && !BG_PERMISSION_MODES\.has\(permissionMode\)\) \{\s*return res\.status\(400\)/.test(src),
    '白名单外的档位必须回 400');
  assert.ok(/const mode = permissionMode \?\? 'acceptEdits';/.test(src), '不带档位时仍是 acceptEdits');
  assert.ok(/const hookArgs = \['--settings', hookSettings\.file\];/.test(src), '三档都经 --settings 挂钩子(先入账)');
  assert.ok(/bgHookSettings\(\{ mode, port: req\.socket\?\.localPort,/.test(src), '端口取服务端真实监听端口');
  assert.ok(/args\.push\('--settings', await writeBgHookSettings\(hookSettings\)\)/.test(src),
    'hook 配置经 --settings 挂上');
  assert.ok(/return res\.status\(500\)\.json\(\{ error: `无法写入授权 hook 配置/.test(src),
    '挂不上 hook 必须拒绝派发,不能降级成"永久等待"');
  // 配置形态用真实调用核对(源码锁换成行为断言):default / plan → PermissionRequest + matcher '*'(r241 安全审计重要 3 起另挂 PreToolUse);
  // matcher '*' = 所有工具(CLI 的匹配函数 matcher 缺省或 '*' 直接 true)。时限显式设定。
  const { bgHookSettings, BG_HOOK_TIMEOUT_S } = await import('../../server/utils/bg-hook-settings.js');
  for (const mode of ['default', 'plan']) {
    const cfg = JSON.parse(bgHookSettings({ mode, port: 6677, node: '/n', script: '/s', dir: '/d' }).text);
    assert.deepEqual(Object.keys(cfg.hooks).sort(), ['PermissionRequest', 'PreToolUse'], `${mode}:挂 PermissionRequest 与 PreToolUse`);
    assert.equal(cfg.hooks.PermissionRequest[0].matcher, '*', `${mode}:matcher '*'`);
    assert.equal(cfg.hooks.PermissionRequest[0].hooks[0].timeout, BG_HOOK_TIMEOUT_S, `${mode}:hook 阻塞窗口须显式设定`);
  }
  assert.ok(/for \(const sid of await bgSessionIdsFor\(id\)\) dropPendingForSession\(sid\)/.test(src),
    '停后台代理必须连带清它的权限卡(卡片是独立态,不随进程停止消失)');
  assert.ok(/checkSettingsMergeSentinel/.test(src), '--settings 合并语义须有哨兵');
  // 路径动态解析:打包后资源在 Contents/Resources/_up_/server/hooks/,不能硬编码
  assert.ok(/HOOK_SCRIPT = join\(dirname\(fileURLToPath\(import\.meta\.url\)\), '\.\.', 'hooks'/.test(src),
    'hook 脚本路径必须由 import.meta.url 推导');
  const perm = readFileSync(join(root, 'server/routes/permissions.js'), 'utf8');
  assert.ok(/req\.body\?\.bgAgent === true \? \{ bgAgent: true \} : \{\}/.test(perm), 'bgAgent 标记要透传给前端');
  const prompt = readFileSync(join(root, 'client/src/components/PermissionPrompt.jsx'), 'utf8');
  // 单窗格分支 / 分屏分支各自都要接住(分屏还必须在 paneIsActive 门控之后,防每格弹一遍)
  const single = prompt.slice(prompt.indexOf('const mine = paneCount === 1'), prompt.indexOf(': all.filter((p) => {'));
  const split = prompt.slice(prompt.indexOf(': all.filter((p) => {'), prompt.indexOf('if (mine.length === 0) return null;'));
  assert.ok(/if \(p\.bgAgent\) return true;/.test(single), '单窗格:后台代理的卡片一律可见');
  assert.ok(split.indexOf('if (!paneIsActive) return false;') < split.indexOf('if (p.bgAgent) return true;'),
    '分屏:后台代理的卡片由活动窗格接住,必须排在 paneIsActive 门控之后');
  assert.ok(/{req\.bgAgent && \(/.test(prompt), '卡片必须标明来自后台代理');

  // P1:批准后台代理的计划卡不得动【当前窗格】的权限档。/chat/permission-mode 打的是
  // SDK 活跃 query(后台代理不在其中),onExecutePlan 更是直接改本窗格会话档位 →
  // 批准别人的计划、污染自己的档位(项目史上 per-pane 泄漏同类)。
  const approve = prompt.slice(prompt.indexOf('const approvePlan = async (req) => {'), prompt.indexOf('const answerQuestion ='));
  assert.ok(/if \(req\.bgAgent\) return;/.test(approve), '后台代理的计划卡:allow 完就返回');
  assert.ok(approve.indexOf('if (req.bgAgent) return;') < approve.indexOf("fetch('/api/chat/permission-mode'"),
    'bgAgent 早退必须排在 /chat/permission-mode 之前');
  assert.ok(approve.indexOf('if (req.bgAgent) return;') < approve.indexOf('onExecutePlan?.()'),
    'bgAgent 早退必须排在 onExecutePlan 之前(它会改当前窗格档位)');

  // P2:hook 只读 decision/updatedInput,always 会被静默丢弃 → 后台代理的卡不得给
  // "始终允许"。并进 noAlways 而不是只藏 option:doAllow 也读它,分开写会漂移
  // (卡片实例被 React 复用,remember='always' 能从上一张普通卡带过来)。
  // r225:末尾另并入服务端标的 noAlways / forcedConfirm(强制确认卡),bgAgent 仍在同一个 noAlways 里。
  // r227:先截取 `const noAlways =` 那一句,只断言其中含 !!req.bgAgent:与 bgAgent 无关的条件增删不让这条失败,
  // 别的语句里出现 bgAgent 也不会冒充。noAlways 改写成多句或换变量名时截取不到,这条会失败,需同步改。
  const noAlwaysStmt = (prompt.match(/const noAlways = [^;]*;/) || [''])[0];
  assert.ok(noAlwaysStmt.includes('!!req.bgAgent'), 'bgAgent 必须并进 noAlways(同时挡住 option 渲染与 doAllow 分支)');
  assert.ok(/\{!noAlways && <option value="always">/.test(prompt), '"始终允许" option 受 noAlways 门控');
  assert.ok(/remember === 'always' && !noAlways\) onAlwaysAllow\(req\)/.test(prompt),
    'doAllow 的 always 分支同样受 noAlways 门控');
}

console.log('✓ check-permission-hook-bridge: allow/deny/不可达/非2xx/坏响应/超时/无工具名 七态 + 派发接线 + 卡片行为全过');
