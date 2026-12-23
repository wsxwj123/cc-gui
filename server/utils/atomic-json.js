// r300: 公共 0600 原子写盘工具（与 workspace-trust.js 同源模式：open('wx', mode) -> write -> sync -> close -> rename）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
