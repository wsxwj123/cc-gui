import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(suiteDir, '../../../client');
const DENY = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

function assertIsolatedPort(name, raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 6700 || port > 6999 || DENY.has(port)) {
    throw new Error(`${name}=${raw} 不合规：仅允许 6700–6999 且不得占用受保护端口`);
  }
  return port;
}

const backendPort = assertIsolatedPort('R275_BACKEND_PORT', process.env.R275_BACKEND_PORT);
const proxyPort = process.env.R275_PROXY_PORT
  ? assertIsolatedPort('R275_PROXY_PORT', process.env.R275_PROXY_PORT)
  : backendPort;

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const cacheDir = process.env.R275_VITE_CACHE || '/tmp/pw-results-r275-layout-c/vite-cache';

export default {
  ...base,
  cacheDir,
  server: {
    ...(base.server || {}),
    host: '127.0.0.1',
    fs: {
      allow: [
        ...((base.server && base.server.fs && base.server.fs.allow) || []),
        cacheDir,
        real(path.join(clientDir, 'node_modules')),
        real(path.resolve(clientDir, '..', 'node_modules')),
      ].filter(Boolean),
    },
    proxy: {
      '/api': `http://127.0.0.1:${proxyPort}`,
      '/ws': { target: `ws://127.0.0.1:${backendPort}`, ws: true },
    },
  },
};
