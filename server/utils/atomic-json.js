// r300: 公共 0600 原子写盘工具（与 workspace-trust.js 同源模式：open('wx', mode) -> write -> sync -> close -> rename）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepSync = (ms) => {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy fallback */ }
  }
};
const WIN_RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * 原子写入 UTF-8 文本到目标文件（默认 mode 0600，父目录不存在时按 dirMode 0700 自动创建）。
 * 失败时尽力清理临时文件并原样抛错。
 */
export async function atomicWriteText(
  target,
  text,
  {
    mode = 0o600,
    dirMode = 0o700,
    platform = process.platform,
    renameImpl = fsp.rename,
    retryDelayMs = 50,
  } = {},
) {
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true, mode: dirMode });
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.cgui-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let fh = null;
  try {
    fh = await fsp.open(tmp, 'wx', mode);
    await fh.writeFile(text, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameImpl(tmp, target);
        break;
      } catch (err) {
        if (platform !== 'win32' || attempt >= 3 || !WIN_RETRYABLE.has(err?.code)) {
          throw err;
        }
        await sleep(retryDelayMs);
      }
    }
    if (platform !== 'win32') {
      try { await fsp.chmod(target, mode); } catch {}
    }
  } catch (err) {
    try { await fh?.close(); } catch {}
    try { await fsp.unlink(tmp); } catch {}
    throw err;
  }
}

export async function atomicWriteJson(target, data, opts = {}) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  await atomicWriteText(target, text, opts);
}

/**
 * 同步版原子写入 UTF-8 文本（默认 mode 0600，父目录不存在时按 dirMode 0700 自动创建）。
 * 采用 openSync('wx', mode) -> writeFileSync -> fsyncSync -> closeSync -> renameImpl（win32 遇瞬时占用退避重试 3 次）。
 * 失败时关闭 fd、清理临时文件并原样抛错，不破坏原目标文件。
 */
export function atomicWriteTextSync(
  target,
  text,
  {
    mode = 0o600,
    dirMode = 0o700,
    platform = process.platform,
    renameImpl = fs.renameSync,
    retryDelayMs = 20,
  } = {},
) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.cgui-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameImpl(tmp, target);
        break;
      } catch (err) {
        if (platform !== 'win32' || attempt >= 3 || !WIN_RETRYABLE.has(err?.code)) {
          throw err;
        }
        sleepSync(retryDelayMs);
      }
    }
    if (platform !== 'win32') {
      try { fs.chmodSync(target, mode); } catch {}
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function atomicWriteJsonSync(target, data, opts = {}) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  atomicWriteTextSync(target, text, opts);
}
