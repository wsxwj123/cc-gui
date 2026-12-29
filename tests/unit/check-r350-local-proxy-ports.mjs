#!/usr/bin/env node
// r350 守卫：校验前端 LOCAL_PROXY_PORTS 与服务端三路本地代理及常驻 daemon 默认端口常量完全一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_PROXY_PORTS } from '../../client/src/utils/apiErrorActions.js';
import { PROXY_PORT } from '../../server/services/openai-proxy.js';
import { ANTHROPIC_PROXY_PORT } from '../../server/services/anthropic-proxy.js';
import { DEFAULT_GEMINI_PROXY_PORT } from '../../server/services/gemini-proxy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const settingsSrc = fs.readFileSync(path.join(ROOT, 'server/routes/settings.js'), 'utf8');
const providerEnvSrc = fs.readFileSync(path.join(ROOT, 'server/utils/provider-env.js'), 'utf8');

const readPortConst = (src, name) => {
  const m = new RegExp(`\\bconst\\s+${name}\\s*=\\s*(\\d+)\\s*;`).exec(src);
  assert.ok(m, `找不到常量 ${name}`);
  return Number(m[1]);
};

const daemonOpenAI = readPortConst(settingsSrc, 'DAEMON_OPENAI_PORT');
const daemonAnthropic = readPortConst(settingsSrc, 'DAEMON_ANTHROPIC_PORT');

const serverPorts = [
  PROXY_PORT,
  ANTHROPIC_PROXY_PORT,
  DEFAULT_GEMINI_PROXY_PORT,
  daemonOpenAI,
  daemonAnthropic,
].sort((a, b) => a - b);

const clientPorts = [...LOCAL_PROXY_PORTS].sort((a, b) => a - b);
assert.deepEqual(clientPorts, serverPorts, `前后端本地代理端口不一致: client=${clientPorts} server=${serverPorts}`);
assert.deepEqual(clientPorts, [8788, 8789, 8790, 8798, 8799]);

for (const name of ['ANTHROPIC_PROXY_PORTS', 'GEMINI_PROXY_PORTS']) {
  const m = new RegExp(`const\\s+${name}\\s*=\\s*new Set\\(\\[([^\\]]+)\\]\\)`).exec(providerEnvSrc);
  assert.ok(m, `provider-env.js 找不到 ${name}`);
  const ports = [...m[1].matchAll(/\d+/g)].map((x) => Number(x[0]));
  for (const p of ports) {
    assert.ok(clientPorts.includes(p), `provider-env.js ${name} 端口 ${p} 未出现在 LOCAL_PROXY_PORTS`);
  }
}

console.log('PASS: check-r350-local-proxy-ports (5/5 端口与 provider-env 一致)');
