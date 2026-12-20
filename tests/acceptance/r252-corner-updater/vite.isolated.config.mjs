import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(suiteDir, '../../../client');
const backendPort = Number(process.env.R252_BACKEND_PORT);
const proxyPort = Number(process.env.R252_PROXY_PORT);
if (backendPort !== 7871) throw new Error(`R252_BACKEND_PORT=${process.env.R252_BACKEND_PORT} 不合规:只许 7871`);
if (proxyPort !== 7873) throw new Error(`R252_PROXY_PORT=${process.env.R252_PROXY_PORT} 不合规:只许 7873`);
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
      '/api': `http://127.0.0.1:${proxyPort}`,
      '/ws': { target: `ws://127.0.0.1:${backendPort}`, ws: true },
    },
  },
};
