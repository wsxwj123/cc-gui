import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(suiteDir, '../../../client');
const DENY = new Set([6677, 6689, 6710, 8788, 8789, 8798, 8799]);

function assertPort(name, raw) {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 6700 || port > 6999 || DENY.has(port)) {
    throw new Error(`${name}=${raw} 不合规（须在 6700-6999 且避开受保护端口）`);
  }
  return port;
}

const backendPort = assertPort('ISO_BACKEND_PORT', process.env.ISO_BACKEND_PORT);
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const cacheDir = process.env.ISO_VITE_CACHE || '/private/var/tmp/pw-results-r306-artifacts-scope-resize/vite-cache';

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
      '/api': `http://127.0.0.1:${backendPort}`,
      '/ws': { target: `ws://127.0.0.1:${backendPort}`, ws: true },
    },
  },
};
