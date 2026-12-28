#!/usr/bin/env node
// r241 T3:前端两处 —— useWebSocket.js 危险判断改引共用的 isDangerousCommand(传工具名);PermissionPrompt.jsx 工作区内的路径询问
// (服务端标 insideWorkspace)画普通确认卡样式,「记住」只有「仅此次」;「规划」档 PowerShell 卡同样没有「始终允许」。
// 卡片组件依赖浏览器与状态库,这里用源码锚 + 共用纯函数行为检查;界面行为由 tests/acceptance/r241-delete-confirm 覆盖。
// node tests/unit/check-r241-frontend.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p) => readFileSync(join(root, p), 'utf8');
const { sessionWhitelistAllows, batchWhitelistTargets } = await import(join(root, 'client/src/utils/sessionAllow.js'));
const shared = await import(join(root, 'server/utils/perm-shared.js'));
let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); }
};

check('useWebSocket:危险判断改引共用函数并传工具名,不再只认 Bash', () => {
  const ws = src('client/src/hooks/useWebSocket.js');
  assert.match(ws, /import \{ isDangerousCommand as isDangerousToolCommand \} from '\.\.\/\.\.\/\.\.\/server\/utils\/perm-shared\.js';/);
  const fn = ws.slice(ws.indexOf('export function isDangerousCommand(req)'), ws.indexOf('}', ws.indexOf('export function isDangerousCommand(req)')) + 1);
  assert.match(fn, /return isDangerousToolCommand\(req\?\.toolName, req\?\.toolInput\);/);
  assert.ok(!/DANGEROUS_BASH/.test(ws), '不再直接用 DANGEROUS_BASH');
  // 共用函数的口径(前端红卡 / 白名单豁免与服务端一致)
  assert.equal(shared.isDangerousCommand('PowerShell', { command: 'Remove-Item a.txt' }), true);
  assert.equal(shared.isDangerousCommand('Bash', { command: "git commit -m \"$(cat <<'EOF'\nx\n\nrm -rf build\nEOF\n)\"" }), false);
});

check('PermissionPrompt:工作区外路径卡只给没有 insideWorkspace 标记的 blockedPath 请求', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.match(pp, /\) : mine\[0\]\.blockedPath && mine\[0\]\.insideWorkspace !== true \? \(/);
  assert.ok(!/mine\[0\]\.blockedPath && mine\[0\]\.forcedConfirm !== true/.test(pp), '强制确认不再决定卡片类型');
});

check('PermissionPrompt:带 blockedPath 的普通卡「记住」只有「仅此次」(不给「本会话内允许」与「始终允许」两个选项)', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.match(pp, /const noSession = !!req\.blockedPath \|\| req\.noSession === true;/);
  assert.match(pp, /const noAlways = dangerous \|\| planNoAlways \|\| !!req\.bgAgent \|\| noSession \|\| req\.noAlways === true \|\| req\.forcedConfirm === true;/);
  // 选项不出现,remember 到不了 'session';doAllow 的分发判据保持原样(r55 红线)
  assert.match(pp, /if \(remember === 'session'\) onWhitelistAndAllow\(req\);/);
  assert.match(pp, /\{req\.sessionId != null && !noSession && <option value="session">本会话内允许 \{req\.toolName\}<\/option>\}/);
  assert.match(pp, /\{!noAlways && <option value="always">始终允许（写入权限规则）<\/option>\}/);
});

check('PermissionPrompt:「规划」档 PowerShell 卡与 Bash 一样不给「始终允许」', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.match(pp, /const planNoAlways = guiMode === 'plan' && \(PLAN_WRITE_CLASS\.has\(req\.toolName\) \|\| req\.toolName === 'Bash' \|\| req\.toolName === 'PowerShell'\);/);
});

check('会话白名单:工作区内的路径询问(带 insideWorkspace)仍带 blockedPath,照旧不代答;批量补扫同样跳过', () => {
  const inside = { id: 'a', sessionId: 's', toolName: 'Bash', blockedPath: '/w/f.txt', insideWorkspace: true };
  assert.equal(sessionWhitelistAllows(inside, ['Bash']), false);
  const cur = { id: 'cur', sessionId: 's', toolName: 'Bash' };
  assert.deepEqual(batchWhitelistTargets(cur, [inside, { id: 'b', sessionId: 's', toolName: 'Bash' }], () => false).map((p) => p.id), ['b']);
  assert.deepEqual(batchWhitelistTargets(cur, [{ id: 'c', sessionId: 's', toolName: 'Bash', toolInput: { command: 'rm a' } }],
    (req) => shared.isDangerousCommand(req.toolName, req.toolInput)), [], '删除命令(危险判断命中)不随批量补扫放行');
});

if (failed) { console.log(`check-r241-frontend: ${failed} 项失败`); process.exit(1); }
console.log('check-r241-frontend: 全部通过');
