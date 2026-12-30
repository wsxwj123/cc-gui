# `r362-browser-ux-redesign` 纯黑盒验收测试套件（T01–T24）

本套件严格依据 `.devflow/r362-browser-ux-redesign-接口.md`（R4 收口定稿）编写，通过真实进程、公开 HTTP / WebSocket 接口、持久化文件与 Playwright 真实浏览器 DOM/ARIA 进行纯黑盒验收，不导入任何内部源码模块、不 mock 内部层、不断言私有状态。

## 隔离与零污染红线

- **独占端口段**：`6941–6979`，硬拒绝受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`。
- **隔离临时环境**：使用 `os.tmpdir()` / `/private/var/tmp` 下独立临时目录作为 `HOME`、`USERPROFILE` 与 `TMPDIR`，绝不触碰宿主机 `~/.claude`、`~/.claude-gui` 或本机 Chrome/Edge 用户数据。
- **精确进程清理**：仅按记录的子进程 PID 树清理，严禁按端口或进程名批杀。
- **产物零污染**：Playwright 产物输出至主仓 `.devflow/pw-results-r362/test-output`（可用 `R362_PW_OUTPUT_DIR` 覆盖），绝不在 `tests/acceptance/` 下落盘任何运行时产物、截图或报告。

## 目录结构（共 24 条用例，覆盖 B01–B24）

- `run.sh`：一键执行入口（支持 `--list`、`--api-only`、`--ui-only`、`--filter <pattern>` 及 `BROWSER_PROJECT=chromium|webkit|both`）。
- `playwright.config.mjs`：Playwright 配置（支持 `chromium` / `webkit` / `both`）。
- `helpers/harness.mjs`：隔离后端实例、受保护端口守卫、HTTP 原始发包、WS 客户端、假 `cloudflared` 与公网隧道边缘代理、假 `cua-driver`、macOS 缺核沙箱。
- `helpers/target-server.mjs`：双栈本地靶标 HTTP 服务（仅 IPv4 `127.0.0.1`、仅 IPv6 `::1`、`/home`、`/other`、`/page-a`、`/page-b`、`/interactive`）。
- `helpers/ui-helpers.mjs`：Playwright 扩展夹具（零 `pageerror` / 零 `unhandledrejection` / 零原生弹窗 / 零 `ResizeObserver` 环路告警）与公开 UI 驱动辅助。
- **第一段 · 后端 API / WS / 持久化 / 门禁黑盒测试（`node --test`，T01–T08）**：
  - `01-api-browser-prefs-and-security.test.mjs`：`T01–T03`（覆盖 B12/B19、B20、B05）
  - `02-api-managed-browser-clear-and-launch.test.mjs`：`T04–T08`（覆盖 B18-API、B21、B22-API、B23-API、B15-API）
- **第二段 · Playwright UI E2E 黑盒测试（T09–T24）**：
  - `03-ui-browser-panel-shell-and-navigation.spec.mjs`：`T09–T14`（覆盖 B01/B02、B03/B04、B05-UI/B06、B07、B08/B09、B13）
  - `04-ui-omnibox-and-security.spec.mjs`：`T15–T16`（覆盖 B10/B11、B12-UI）
  - `05-ui-settings-browser-tab.spec.mjs`：`T17–T21`（覆盖 B14、B15-UI/B16、B17、B18-UI、B23-UI）
  - `06-ui-remote-gate-and-regression.spec.mjs`：`T22–T24`（覆盖 B22-UI、B24-A、B24-B）

## 运行方式

```bash
# 仅收集校验全部 24 条用例
bash tests/acceptance/r362-browser-ux-redesign/run.sh --list

# 仅运行后端 API / WS 黑盒验收（T01–T08）
bash tests/acceptance/r362-browser-ux-redesign/run.sh --api-only

# 运行 Playwright UI 黑盒验收（默认 chromium，可切换 webkit 或 both）
bash tests/acceptance/r362-browser-ux-redesign/run.sh --ui-only
BROWSER_PROJECT=webkit bash tests/acceptance/r362-browser-ux-redesign/run.sh --ui-only
BROWSER_PROJECT=both bash tests/acceptance/r362-browser-ux-redesign/run.sh --ui-only

# 全量运行或按名称筛选
bash tests/acceptance/r362-browser-ux-redesign/run.sh
bash tests/acceptance/r362-browser-ux-redesign/run.sh --filter T01
```
