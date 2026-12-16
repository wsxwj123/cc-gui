// 页面来源 = dev server(源码直出)。/api、/ws 代理到本套件固定的隔离后端 7861;缓存目录放本套件 .artifacts。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const suiteDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(suiteDir, '../../../client');
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const cacheDir = path.join(suiteDir, '.artifacts', 'vite-cache');

export default {
  ...base,
  root: clientDir,
  cacheDir,
  server: {
    ...(base.server || {}),
    host: '127.0.0.1',
    port: 7862,
    strictPort: true,
    fs: { allow: [...((base.server && base.server.fs && base.server.fs.allow) || []), clientDir, cacheDir, real(path.join(clientDir, 'node_modules')), real(path.resolve(clientDir, '..', 'node_modules'))].filter(Boolean) },
    proxy: { '/api': 'http://127.0.0.1:7861', '/ws': { target: 'ws://127.0.0.1:7861', ws: true } },
  },
};
