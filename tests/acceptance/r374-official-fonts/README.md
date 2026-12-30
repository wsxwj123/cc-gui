# r374-official-fonts 黑盒验收测试套件

面向 `r374-official-fonts`（新增官方内置字体预设、连字抑制、中文衬线回退、检索收藏与安全容错）的独立纯黑盒 Playwright 验收测试套件。严格依据主仓 `.devflow/r374-official-fonts-接口.md`（R3 封板版）编写，零内部模块导入、零内部层 Mock，完整覆盖 §3 全部 14 条行为。

## 套件结构（14 条用例：T01–T14）

- `fonts.spec.mjs`：`T01–T14`（`@playwright/test`，覆盖 `B01–B14`）。
- `playwright.config.mjs`：支持 `PLAYWRIGHT_PROJECT` / `BROWSER_PROJECT`（`chromium` / `webkit` / `both`），结果输出到系统临时目录。
- `run.sh`：一键隔离执行入口，创建临时 `HOME`、演示会话夹具、独占端口段 `6750–6759`，收尾仅按记录 PID 精确清理。

## 用例清单

| 编号 | 行为映射 | 核心断言 |
|---|---|---|
| T01 | B01 | 默认态无回归：`DM Sans` 首项含中文无衬线回退、选择器标示默认且选中、`localStorage` 未写入默认值 |
| T02 | B02 | 5 项新增内置预设逐一切换生效，主界面/侧栏/顶栏/输入框/正文/样张即时切换并呈勾选高亮 |
| T03 | B03 | `系统原生 (System UI)` 刷新后零额外自定义字体下载，计算栈采用系统原生与中文无衬线回退 |
| T04 | B04 | `Newsreader`、`Times New Roman`、`Georgia` 统一含 `Noto Serif CJK SC` 与简体中文衬线回退且保持既有顺序 |
| T05 | B05 | 非等宽预设下代码块/行内代码/终端独立等宽；断外网 `JetBrains Mono` 加载真实斜体字面 |
| T06 | B06 | `Google Sans Flex` 非代码区 `no-contextual`、代码/工具输出/终端保持 `normal`，切回其他预设恢复 `normal` |
| T07 | B07 | 中英文大小写不敏感检索（`ANTIGRAVITY`、`codex`、`Claude`、`无障碍`、`  SF Pro  `）、「衬线」/「无衬线」精确隔离、收藏置顶保序持久 |
| T08 | B08 | `window.queryLocalFonts` 桩去重边界：同名开源字体仅出现一次，`System UI` 不误隐藏 `SF Pro Text`/`Segoe UI` |
| T09 | B09 | 首屏仅 1 条 `DM Sans` 字体 preload、控制台零未使用 preload 警告、未打开选择器前零新增字体请求 |
| T10 | B10 | 断外网离线加载 `Inter`、`Atkinson Hyperlegible Next`、`Google Sans Code`（正/斜 400/700）、`Google Sans Flex`（正 400/700）、`JetBrains Mono`（斜 400），响应同源 `200 font/woff2` |
| T11 | B11 | 同源 HTTP 响应核查 7 份 `/fonts/OFL-*.txt`（SIL OFL 1.1）、零外网字体服务域名、`/fonts/` 零专有/OS 字体文件（跳过 `/assets/KaTeX_*.woff2`） |
| T12 | B12 | 设置中心/顶栏弹层/移动端外观页三端同步，刷新首帧即锁定生效计算栈无跳变 |
| T13 | B13 | `Google Sans Flex` / `Atkinson` 与明暗主题、配色家族及皮肤启停共存不被清空 |
| T14 | B14 | 恶意/超长/控制字符注入安全回退默认无衬线不入样式；`localStorage` 抛 `SecurityError` 时首屏正常可用 |

## 运行命令

```bash
bash tests/acceptance/r374-official-fonts/run.sh --list
node --check tests/acceptance/r374-official-fonts/fonts.spec.mjs
PLAYWRIGHT_PROJECT=chromium bash tests/acceptance/r374-official-fonts/run.sh
PLAYWRIGHT_PROJECT=webkit   bash tests/acceptance/r374-official-fonts/run.sh
PLAYWRIGHT_PROJECT=both     bash tests/acceptance/r374-official-fonts/run.sh
```

## 隔离约定

- 独占端口段：`6750–6759`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
- 临时 `HOME`、夹具工作区、日志与 Playwright 产物统一落盘到系统临时目录（默认 `/private/var/tmp/cgui-r374-run-*`），绝不写入 `tests/acceptance/`。
- 收尾仅按脚本写入的 `PIDFILE` 精确回收进程。
