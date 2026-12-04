// 收尾:只删本套件自己建的夹具工作区(记在 .artifacts/ws-list.txt,且必须在系统临时目录物理路径下、目录名以 r223-ws- 开头)。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { wsListPath, stopAllHolders } from './helpers/fixtures.mjs';

export default async function globalTeardown() {
  stopAllHolders();
  const tmp = fs.realpathSync(os.tmpdir());
  let list = [];
  try { list = fs.readFileSync(wsListPath(), 'utf8').split('\n').filter(Boolean); } catch { /* 没有 */ }
  for (const d of new Set(list)) {
    if (path.dirname(d) === tmp && path.basename(d).startsWith('r223-ws-')) fs.rmSync(d, { recursive: true, force: true });
  }
}
