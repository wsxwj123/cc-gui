// 页面来源 = dev server(源码直出),不是 client/dist。/api、/ws 代理到本套件的隔离后端;cacheDir 指到本套件 .artifacts。
import { fileURLToPath } from 'node:url';
import base from '../../../client/vite.config.js';

const apiPort = Number(process.env.R230_API_PORT || 0);
const uiPort = Number(process.env.R230_UI_PORT || 0);
if (!apiPort || !uiPort) throw new Error('R230_API_PORT / R230_UI_PORT 必须先设置(run.sh 负责)');
for (const p of [apiPort, uiPort]) {
  if (p < 6711 || p > 6999) throw new Error(`端口 ${p} 不在允许范围(6711–6999)`);
}

export default {
  ...base,
  root: fileURLToPath(new URL('../../../client', import.meta.url)),
  cacheDir: fileURLToPath(new URL('.artifacts/vite-cache', import.meta.url)),
  server: {
    ...base.server,
    host: '127.0.0.1',
    port: uiPort,
    strictPort: true,
    proxy: {
      '/api': `http://127.0.0.1:${apiPort}`,
      '/ws': { target: `ws://127.0.0.1:${apiPort}`, ws: true },
    },
  },
};
