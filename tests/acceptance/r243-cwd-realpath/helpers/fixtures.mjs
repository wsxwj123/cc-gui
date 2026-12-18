#!/usr/bin/env node
// run.sh 起后端之前跑一次:写隔离家目录里的首启状态,并放一个只记录调用的假 claude(shell 脚本)。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKTREE, guiConfigDir, fakebinDir, homeDir, callsLog } from './env.mjs';

export function ensureFixtures() {
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  fs.mkdirSync(path.dirname(callsLog()), { recursive: true });
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  // --version 类调用照常回答;其余调用把「物理工作目录 + 参数」追加进 calls.log,然后退出。
  // r249c:`workspace-trust --json`(后端查信任记录用)交给共用的假应答、不进 calls.log;其余调用照旧只记录。
  const trustFake = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fake-workspace-trust.mjs');
  fs.writeFileSync(shim, `#!/bin/sh\ncase "$1" in --version|-v) echo "99.0.0 (Claude Code)"; exit 0;; workspace-trust) exec "${process.execPath}" "${trustFake}" "$@";; esac\necho "$(pwd -P) $*" >> "${callsLog()}"\nexit 0\n`);
  fs.chmodSync(shim, 0o755);
  return { home: homeDir(), fakebin: fakebinDir() };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
