// 接口文件「目录名规则」的测试侧实现(只依据接口文件写,不看产品代码)。
//   oldName(p)    旧(p):只做第 3 步。
//   nameOfReal(r) N 的第 2~4 步(r 已经是真实路径时用,不碰磁盘)。
//   nameOf(p)     N 的第 1~4 步(第 1 步取真实路径,取不到就用 p 本身);第 5 步(与 projects 下已有目录只差大小写)由用例自己处理。
// 模块加载时先用接口文件的两个示例自检,不符就抛错(夹具自检失败,不是产品问题)。
import fs from 'node:fs';

export const COMBINING_ACUTE = String.fromCharCode(0x301);

export const oldName = (p) => String(p).replace(/[^a-zA-Z0-9]/g, '-');

export function nameOfReal(real) {
  const s = process.platform === 'darwin' ? real.normalize('NFC') : real;
  const c = oldName(s);
  if (c.length <= 200) return c;
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${c.slice(0, 200)}-${Math.abs(h).toString(36)}`;
}

export function realOf(p) {
  try { return fs.realpathSync.native(p); } catch { return p; }
}
export const nameOf = (p) => nameOfReal(realOf(p));

// ───────── 自检:接口文件的两个示例 ─────────
{
  const longPath = `/r219-example/${'abcdefghij'.repeat(20)}/tail`;
  if (longPath.length !== 219) throw new Error(`夹具自检失败:示例 1 的路径应共 219 个字符,实际 ${longPath.length}`);
  const got = nameOfReal(longPath);
  const want = `${oldName(longPath).slice(0, 200)}-jh5hog`;
  if (got !== want || got.length !== 207) throw new Error(`夹具自检失败:示例 1 应得 ${want}(207 字符),实际 ${got}(${got.length} 字符)`);
  const decomposed = `/r219-example/caf${'e'}${COMBINING_ACUTE}`;
  if (nameOfReal(decomposed) !== '-r219-example-caf-') throw new Error(`夹具自检失败:示例 2 的 N 应为 -r219-example-caf-,实际 ${nameOfReal(decomposed)}`);
  if (oldName(decomposed) !== '-r219-example-cafe-') throw new Error(`夹具自检失败:示例 2 的旧应为 -r219-example-cafe-,实际 ${oldName(decomposed)}`);
}
