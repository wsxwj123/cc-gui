// 行为 11-14 是 Windows 条目(gui.bat),本机是 macOS 跑不了,统一跳过,须在 Windows 真机核对。
import test from 'node:test';

const skip = 'Windows 真机核对';
test('行为11:Windows 占用 P 双击 gui.bat,提示行(Windows 格式)D 序列 1,2,4,8,16,30,30,30,C 为 1', { skip }, () => {});
test('行为12:Windows 在 Git Bash 中运行 gui.bat 占用 P,D 序列同上且相邻启动实际间隔与 D 相符', { skip }, () => {});
test('行为13:Windows 等待期间 Ctrl-C 出现 Terminate batch job (Y/N)?,按 Y 后脚本结束且不再出现提示行', { skip }, () => {});
test('行为14:Windows 后端运行满 30 秒后点重启 / 应用绑定,提示行 code 0 after >=30s - relaunching in 1s...,页面 20 秒内自动刷新', { skip }, () => {});
