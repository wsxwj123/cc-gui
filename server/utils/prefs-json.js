// r184:偏好文件(~/.claude-gui/prefs.json)的纯解析,各处读取共用。
// 开头的 UTF-8 BOM 先剥掉再解析:Windows 上用记事本 / PowerShell 存过的合法文件开头带 BOM,
// 直接 JSON.parse 会抛错,调用方就各自悄悄回到默认值。
// 只做解析、不读文件、不规范化:内容不是合法 JSON 时照旧抛错,由调用方按各自原有的
// 「读不出回默认」口径处理。不引用 routes 下任何模块(避免循环引用)。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function parsePrefsJson(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf-8') : String(raw);
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

// r312:「禁用模型响应压缩」开关 disableResponseCompression(默认关)的同步读取。
// 放在零外部依赖的 utils/prefs-json.js，确保两路本地代理常驻 daemon 独立闭包不拖入 routes/prefs.js 依赖树。
// 每次调用动态经 homedir() 解析 ~/.claude-gui/prefs.json；文件缺失、损坏、键缺失或值非布尔 true 均返回 false，只读不改写。
export function readDisableResponseCompressionSync() {
  try {
    const file = join(homedir(), '.claude-gui', 'prefs.json');
    return parsePrefsJson(readFileSync(file, 'utf-8'))?.disableResponseCompression === true;
  } catch {
    return false;
  }
}
