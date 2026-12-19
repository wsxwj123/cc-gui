#!/usr/bin/env node
// r142-wincu 夹具（r250 新接口）：准备隔离家目录与自备假驱动。
//
//   node helpers/prepare-home.mjs <home> <worktree> [--no-venv]
//
// 旧引擎的 venv/依赖戳/解释器候选与 ~/.claude.json 旧登记已随 r250 删除；现在只造：
//   · .claude-gui/network.json（回环）、grants.json（v2 形态）；
//   · cua-driver/cua-driver 自备假驱动（按 INTERFACE §6：--version 输出 cua-driver <版本>），
//     由 run-isolated.sh 用 CCGUI_CUA_DRIVER 指给实例；
//   · .claude.json 不登记旧 ccgui-computer-use（legacyRegistration 应为 false）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [home, worktree] = process.argv.slice(2);
if (!home || !worktree) { console.error('用法: prepare-home.mjs <home> <worktree>'); process.exit(2); }
const here = path.dirname(fileURLToPath(import.meta.url));
const fakeDriverSource = path.resolve(here, '..', '..', 'r250-cu-embed', 'helpers', 'fake-driver.mjs');

fs.rmSync(home, { recursive: true, force: true });
const runtime = path.join(home, '.claude-gui', 'cu-runtime');
fs.mkdirSync(runtime, { recursive: true });
fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
fs.writeFileSync(path.join(home, '.claude.json'), `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`);
fs.writeFileSync(path.join(runtime, 'grants.json'), `${JSON.stringify({
  version: 2,
  screenScope: { granted: true, grantedAt: new Date().toISOString() },
  clipboard: { granted: false, grantedAt: null },
  browserProfile: { granted: false, grantedAt: null },
  foreground: { granted: false, grantedAt: null, expiresAt: null },
  apps: {
    'C:\\Windows\\System32\\notepad.exe': { name: 'Notepad', grantedAt: new Date().toISOString() },
    'com.apple.TextEdit': { name: 'TextEdit', grantedAt: new Date().toISOString() },
  },
}, null, 2)}\n`);

const driverDir = path.join(home, 'cua-driver');
fs.mkdirSync(driverDir, { recursive: true });
const driver = path.join(driverDir, 'cua-driver');
fs.writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fakeDriverSource}" "$@"\n`);
fs.chmodSync(driver, 0o755);

console.log(`[r142-wincu] 夹具家目录就绪:${home}（平台 ${process.env.CGUI_TEST_PLATFORM || 'win32'}，假驱动 ${driver}）`);
