#!/usr/bin/env node
// r225 T7 前端:强制确认卡不吃会话白名单、不随别的窗格一并裁决、按普通卡显示且不给「始终允许」;界面应答带 userConfirmed;
// 409 终态不重试、卡保留;拒绝行认执行前检查来源,原生「不打扰」档的英文原文换成中文(原文悬停)。纯函数直接断言,组件按源码锚核对。
// node tests/unit/check-r225-frontend.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { sessionWhitelistAllows, batchWhitelistTargets } = await import(join(root, 'client/src/utils/sessionAllow.js'));
const { isDontAskDenial, DONT_ASK_DENY_TEXT } = await import(join(root, 'server/utils/cli-strings.js'));
const src = (p) => readFileSync(join(root, p), 'utf8');
let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n')[0]}`); } };

check('会话白名单不代答强制确认卡;批量补扫也跳过', () => {
  assert.equal(sessionWhitelistAllows({ toolName: 'Bash' }, ['Bash']), true);
  assert.equal(sessionWhitelistAllows({ toolName: 'Bash', forcedConfirm: true }, ['Bash']), false);
  const req = { id: 'a', sessionId: 's', toolName: 'Bash' };
  const list = [{ id: 'b', sessionId: 's', toolName: 'Bash', forcedConfirm: true }, { id: 'c', sessionId: 's', toolName: 'Bash' }];
  assert.deepEqual(batchWhitelistTargets(req, list, () => false).map((p) => p.id), ['c']);
});
check('原生「不打扰」档拒绝原文 → 中文;其他来源与其他原文不换', () => {
  const en = "Permission to use Write has been denied because Claude Code is running in don't ask mode. IMPORTANT: You *may* attempt";
  assert.equal(isDontAskDenial('mode', en), true);
  assert.equal(isDontAskDenial('hook', en), false);
  assert.equal(isDontAskDenial('mode', 'Permission denied by rule'), false);
  assert.equal(DONT_ASK_DENY_TEXT, '当前为「不打扰」档:未预授权的操作一律拒绝。切换权限档位后重试。');
});
check('源码锚:界面应答带 userConfirmed;强制确认卡按普通卡显示、无「始终允许」、不跨窗格裁决;409 不撤卡;拒绝行来源与中文替换', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.match(pp, /nonce: req\.nonce,[\s\S]{0,200}userConfirmed: true,/);
  // r241(R225-1):工作区外路径卡改按服务端的 insideWorkspace 标记区分,取代 9.10-11「强制确认卡一律按普通卡显示」
  assert.match(pp, /mine\[0\]\.blockedPath && mine\[0\]\.insideWorkspace !== true \?/);
  assert.match(pp, /const noAlways = [^\n]*req\.noAlways === true \|\| req\.forcedConfirm === true;/);
  assert.match(pp, /&& p\.forcedConfirm !== true && req\.forcedConfirm !== true/);
  const ws = src('client/src/hooks/useWebSocket.js');
  const i409 = ws.indexOf('if (r.status === 409)');
  assert.ok(i409 > 0, '应处理 409');
  const block = ws.slice(i409, ws.indexOf('}', ws.indexOf('return false;', i409)));
  assert.ok(!block.includes('removePendingPermission'), '409 不撤卡');
  // r241:前端危险判断改引共用的 isDangerousCommand(传工具名)
  assert.match(ws, /import \{ isDangerousCommand as isDangerousToolCommand \} from '\.\.\/\.\.\/\.\.\/server\/utils\/perm-shared\.js';/);
  // r244:MessageList、DenialNotice、TaskNoticeRow 从 App.jsx 搬到 components/MessageList.jsx(主会话与子代理页面共用),两份源码拼起来查。
  const app = src('client/src/App.jsx') + '\n' + src('client/src/components/MessageList.jsx');
  assert.match(app, /hook: '执行前检查'/);
  assert.match(app, /const shown = dontAsk \? DONT_ASK_DENY_TEXT : denial\.message;/);
  assert.match(app, /title=\{dontAsk \? denial\.message : undefined\}/);
});
// r225 9.10 第 20c、20f 条:「始终允许」选中时显示将写入的规则(等宽);不允许整体授权的说明含家目录的上级目录。
check('第 20c 条:卡片「记住」选中「始终允许」时显示「将写入权限规则:<规则原文>」(规则用等宽字体,只认服务端给的 alwaysRules)', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.match(pp, /const alwaysRules = Array\.isArray\(req\.alwaysRules\)/);
  assert.match(pp, /\{remember === 'always' && !noAlways && alwaysRules\.length > 0 && \(/);
  assert.match(pp, /data-testid="always-rule-preview"[^\n]*\n\s*将写入权限规则:\{alwaysRules\.map/);
  assert.match(pp, /<span className="font-mono text-ink">\{rule\}<\/span>/);
});
check('第 20f 条:不允许整体授权时的说明', () => {
  const pp = src('client/src/components/PermissionPrompt.jsx');
  assert.ok(pp.includes('不能整体授权根目录、家目录或家目录的上级目录,可仅本次允许'));
  assert.ok(!pp.includes('不能整体授权根目录或家目录,可仅本次允许'), '旧说明应已替换');
});
if (failed) { console.log(`check-r225-frontend: ${failed} 项失败`); process.exit(1); }
console.log('check-r225-frontend: 全部通过');
