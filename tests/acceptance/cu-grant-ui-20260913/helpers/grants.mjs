// 授权真源的备份/还原（r250 新接口：运行时目录在隔离家目录的 .claude-gui/cu-runtime/grants.json）。
// 仍保留 setup 备份、teardown 按原字节还原的保险做法；夹具家目录由 run-isolated.sh 经
// CGUI_TEST_HOME 传入，绝不读写真实家目录。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifacts } from './harness.mjs';

const testHome = process.env.CGUI_TEST_HOME
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.artifacts', 'runtime-data', 'home');
export const GRANTS_FILE = path.join(testHome, '.claude-gui', 'cu-runtime', 'grants.json');
const BACKUP_FILE = path.join(artifacts, 'grants-backup.json');

/** 备份当前 grants.json 的原字节(不存在也记下来,还原时删掉测试期间新建的那份)。 */
export function backupGrants() {
  fs.mkdirSync(artifacts, { recursive: true });
  const existed = fs.existsSync(GRANTS_FILE);
  fs.writeFileSync(BACKUP_FILE, JSON.stringify({
    existed, bytes: existed ? fs.readFileSync(GRANTS_FILE, 'utf8') : null, at: new Date().toISOString(),
  }, null, 2));
  return { existed, path: GRANTS_FILE };
}

export function hasBackup() {
  return fs.existsSync(BACKUP_FILE);
}

/** 按备份还原(字面还原,不重新序列化 —— 原文件怎么写回去就怎么回来)。 */
export function restoreGrants() {
  if (!hasBackup()) return { restored: false, reason: '没有备份' };
  const backup = JSON.parse(fs.readFileSync(BACKUP_FILE, 'utf8'));
  if (!backup.existed) {
    fs.rmSync(GRANTS_FILE, { force: true });
    return { restored: true, existed: false };
  }
  fs.mkdirSync(path.dirname(GRANTS_FILE), { recursive: true });
  fs.writeFileSync(GRANTS_FILE, backup.bytes);
  return { restored: true, existed: true };
}

/** 还原成功后删掉备份:下一次跑重新按"当时的真状态"备份,不会拿旧备份盖掉这期间的正当改动。 */
export function clearBackup() {
  fs.rmSync(BACKUP_FILE, { force: true });
}

export function readGrants() {
  try { return JSON.parse(fs.readFileSync(GRANTS_FILE, 'utf8')); } catch { return null; }
}
