#!/usr/bin/env node
// r225 错误契约:强制确认卡 15 分钟没人点 → 按拒绝(沿用现有挂起时限,强制确认不豁免)。用 node:test 的假时钟,import 之前装好。
// node tests/unit/check-r225-forced-ttl.mjs
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { requestPermission } = await import(join(root, 'server/routes/permissions.js'));
let settled = null;
requestPermission({ toolName: 'Bash', toolInput: { command: 'rm victim.txt' }, sessionId: 'sid-ttl', forcedConfirm: true, noAlways: true, decisionReasonType: 'hook' })
  .then((r) => { settled = r; });
mock.timers.tick(14 * 60 * 1000);
await Promise.resolve();
assert.equal(settled, null, '14 分钟时仍在等');
mock.timers.tick(2 * 60 * 1000);
for (let i = 0; i < 5 && !settled; i += 1) await Promise.resolve();
assert.ok(settled, '超过 15 分钟应已结束');
assert.equal(settled.decision, 'deny', '按拒绝');
assert.match(settled.reason, /15 分钟/);
mock.timers.reset();
console.log('check-r225-forced-ttl: 全部通过');
process.exit(0);
