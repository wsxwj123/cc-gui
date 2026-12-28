# r324-ui-layout-and-tauri-chrome 验收测试

纯黑盒 Playwright 验收套件，依据 `.devflow/r324-ui-layout-and-tauri-chrome-接口.md`（B1–B20 及第 2 节错误契约与兼容约束），验证单窗格默认阅读宽度、用户消息操作入口悬停显露、用量行去线弱化、三档圆角规范、会话头瘦身与诊断信息收纳、核心控件两档高度统一、侧栏与设置/右侧面板减线增白及窄宽兼容，以及桌面窗口融合的 Web 侧契约与纯浏览器静默降级。

## 目录结构

- `run.sh`：一键隔离启动与执行脚本（端口严格限定在 `6711–6739`，硬拒 `6677/6689/6710/8788/8789/8798/8799`；自动复用或构建当前工作树 `client/dist`；临时 `HOME` 建在 `/private/var/tmp/cgui-r324-runtime-$$`；结果输出落主仓 `.devflow/pw-results-r324/test-output`；收尾仅按 `PIDFILE` 清理自启进程，不在 `tests/acceptance/` 遗留临时文件）。
- `playwright.config.mjs`：Playwright 配置（默认 Chromium，可通过 `R324_BROWSER=webkit` 切换 WebKit）。
- `r324-ui-layout-and-tauri-chrome.spec.mjs`：20 条纯黑盒端到端验收用例（`T01–T20`）。

## 运行方式

```bash
# 默认 Chromium 全量执行
bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh

# 切换 WebKit 引擎执行全量或指定用例
R324_BROWSER=webkit bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh
R324_BROWSER=webkit bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh -g "T01|T04|T08|T15"

# 强制重新构建 client/dist 后执行
R324_FORCE_BUILD=1 bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh

# 仅列出全部用例
bash tests/acceptance/r324-ui-layout-and-tauri-chrome/run.sh --list
```
