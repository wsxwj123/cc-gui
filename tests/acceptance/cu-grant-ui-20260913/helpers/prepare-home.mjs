// 夹具 HOME 的准备（r250 新接口）：
//   · 隔离家目录 + 回环 network.json；
//   · state.json 预置 enabled:true（应用授权区块在「已安装」时渲染）；
//   · 准备一个自备假驱动（按 INTERFACE §6：--version 输出 cua-driver <版本>），由 run-isolated.sh
//     通过 CCGUI_CUA_DRIVER 指给隔离实例；
//   · grants.json 按 v2 写空授权；不再向 ~/.claude.json 写旧引擎的 ccgui-computer-use 登记。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = process.argv[2];
const worktree = process.argv[3];
if (!home || !worktree) {
  console.error('用法: node helpers/prepare-home.mjs <home> <worktree>');
  process.exit(2);
}
const here = path.dirname(fileURLToPath(import.meta.url));
const fakeDriverSource = path.resolve(here, '..', '..', 'r250-cu-embed', 'helpers', 'fake-driver.mjs');

fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
fs.mkdirSync(path.join(home, '.claude-gui', 'cu-runtime'), { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2));
// network.json 钉成回环:公开版首启会自愈成 0.0.0.0 + 随机密码(写盘 + 抢真实端口)
fs.writeFileSync(path.join(home, '.claude-gui', 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
fs.writeFileSync(
  path.join(home, '.claude-gui', 'cu-runtime', 'state.json'),
  `${JSON.stringify({ enabled: true, thirdPartyLoad: true, migratedFrom: null }, null, 2)}\n`,
);
fs.writeFileSync(
  path.join(home, '.claude-gui', 'cu-runtime', 'grants.json'),
  `${JSON.stringify({
    version: 2,
    screenScope: { granted: false, grantedAt: null },
    clipboard: { granted: false, grantedAt: null },
    browserProfile: { granted: false, grantedAt: null },
    foreground: { granted: false, grantedAt: null, expiresAt: null },
    apps: {},
  }, null, 2)}\n`,
);

const driverDir = path.join(home, 'cua-driver');
fs.mkdirSync(driverDir, { recursive: true });
const driver = path.join(driverDir, 'cua-driver');
fs.writeFileSync(driver, `#!/bin/sh\nexec "${process.execPath}" "${fakeDriverSource}" "$@"\n`);
fs.chmodSync(driver, 0o755);
console.log(`[cu-grant-ui] 夹具 HOME 就绪:${home}（假驱动 ${driver}）`);
