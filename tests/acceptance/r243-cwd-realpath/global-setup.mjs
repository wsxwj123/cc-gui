// 预检:只连本套件自己的隔离后端(7793),健康才放行。
import { BACKEND_PORT, EnvironmentBlocked } from './helpers/env.mjs';

export default async function globalSetup() {
  const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/health`).catch((e) => { throw new EnvironmentBlocked(`health unreachable: ${e.message}`); });
  if (!res.ok) throw new EnvironmentBlocked(`health returned HTTP ${res.status}`);
  const info = await res.json();
  process.stdout.write(`[R243] 预检通过:后端 127.0.0.1:${BACKEND_PORT} version=${info.version}\n`);
}
