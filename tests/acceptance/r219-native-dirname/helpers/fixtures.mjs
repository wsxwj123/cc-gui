#!/usr/bin/env node
// run.sh 起后端之前跑一次:往隔离家目录写「首启浮层已看过」状态、钉成回环免密,并在 .artifacts/fakebin 放一个假 claude(shell 薄壳 -> helpers/fake-claude.mjs)。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKTREE, guiConfigDir, fakebinDir, fakeCtlDir, homeDir, FAKE_CLAUDE } from './env.mjs';

export function ensureFixtures() {
  fs.mkdirSync(fakeCtlDir(), { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.mkdirSync(guiConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(guiConfigDir(), 'prefs.json'), `${JSON.stringify({ releaseNotesSeen: version })}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'permission-guide-shown.flag'), `${new Date().toISOString()}\n`);
  fs.writeFileSync(path.join(guiConfigDir(), 'network.json'), JSON.stringify({ host: '127.0.0.1' }));
  fs.mkdirSync(fakebinDir(), { recursive: true });
  const shim = path.join(fakebinDir(), 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return { home: homeDir(), fakebin: fakebinDir() };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.stdout.write(`${JSON.stringify(ensureFixtures(), null, 2)}\n`);
}
