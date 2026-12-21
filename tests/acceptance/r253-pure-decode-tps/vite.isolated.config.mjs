import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(suiteDir, '../../../client');
const backendPort = Number(process.env.R253_BACKEND_PORT);
const DENY = [6677, 6689, 6710, 8788, 8789, 8798, 8799];
const inRange = (p) => Number.isInteger(p) && ((p >= 6700 && p <= 6999) || (p >= 7800 && p <= 7999)) && !DENY.includes(p);
if (!inRange(backendPort)) {
  throw new Error(`R253_BACKEND_PORT=${process.env.R253_BACKEND_PORT} 不合规: 只许 6700-6999 或 7800-7999 且不得是 ${DENY.join('/')}`);
}
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const cacheDir = path.join(suiteDir, '.artifacts', 'vite-cache');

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
