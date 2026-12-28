# r331b-managed-chrome-browser 黑盒验收测试套件

本套件仅依据 `.devflow/r331b-managed-chrome-browser-接口.md`（R5 封板版）编写，覆盖内置托管 Chrome 浏览器全生命周期、安全门禁与自我 SSRF 防护、按锁下载与 ZIP 安全解包、本机 Chrome/Edge 白名单增量导入（零敏感凭据触碰）、电脑操控接管联动、1A 统一评论交互与前端完整 UI，共 **28 条**纯黑盒用例（`T01–T22` 后端 API / 安全 / 边界 / 外部桩 + `T23–T28` Playwright Chromium/WebKit UI E2E）。

- **纯黑盒零内部导入**：仅通过公开 HTTP 端点、WebSocket 帧、外部进程/文件边界与真实 `client/dist` 页面驱动隔离 `server/index.js`，不导入或 mock 任何项目内部模块。
- **端口与运行目录硬隔离**：
  - 独占端口段 **`6711–6739`**，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；
  - 全部隔离 `HOME` / `USERPROFILE` / `LOCALAPPDATA` / `TMPDIR` / 日志 / PID / 假浏览器与 Profile 夹具置于 `/private/var/tmp/cgui-r331b-runtime-$$`（非 macOS 回落 `os.tmpdir()`），`EXIT/INT/TERM` trap 按记录 PID 精确回收整棵子进程树并删除临时目录，绝不触碰宿主机 `6677`、真实 Chrome/Edge 用户数据目录或宿主机 `~/.claude-gui/`；
  - 原生桌面宿主模式（`CGUI_TAURI=1`）自动注入 `--import tests/unit/q8-helpers/cu-preload.mjs` + `CU_TEST_HOME=<isolatedHome>` 彻底隔离 `cu-runtime/panel-token`；
  - Playwright `outputDir` 固定写至主仓 `.devflow/pw-results-r331b/test-output`，不在 `tests/acceptance/` 留残留。

## 运行命令

```bash
# 查看全部 28 条用例清单（支持 Chromium 与 WebKit）
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --list
R331B_BROWSER=webkit bash tests/acceptance/r331b-managed-chrome-browser/run.sh --list

# 运行全量套件（T01–T28）
bash tests/acceptance/r331b-managed-chrome-browser/run.sh

# 仅运行后端 API / 安全 / 状态机 / 夹具用例（T01–T22）
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --api-only

# 仅运行 Playwright UI E2E（T23–T28，可选 WebKit 与强制构建）
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only
R331B_BROWSER=webkit bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only
R331B_FORCE_BUILD=1 bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only

# 按编号或关键词筛选
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --filter T02
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --api-only --filter T18
bash tests/acceptance/r331b-managed-chrome-browser/run.sh --ui-only --filter T25
```

## 文件与用例分布

| 文件 | 用例 | 覆盖范围 |
| :--- | :--- | :--- |
| `01-api-gates-and-input.test.mjs` | `T01–T06` | 非本机/跨站 `403 MB_LOCAL_ONLY`、桌面宿主 28+7 管理凭证矩阵、请求体/媒体类型/参数与协议校验、通用文件隔离与兄弟目录不误杀、自我 SSRF/云元数据/IP 变形/DNS/302 拦截、状态快照/内核枚举/验签失败与零信息泄漏 |
| `02-api-runtime-and-import.test.mjs` | `T07–T12` | 下载同步前置门禁（400/409/507）、异步下载状态机/切源/代理回退/SSE 进度流/取消清理、7 类 ZIP 安全边界样本拦截、Chrome/Edge 隔离夹具白名单增量导入零敏感触碰、运行中导入原子拒绝与 `imported` 清理、`settings` 策略与 `restartRequired` 持续态 |
| `03-api-browser-lifecycle.test.mjs` | `T13–T17` | `launch`/`close` 并发与互斥、标签管理/历史导航/关末页补空白页/`focus`、3s 截图节流与导航立即失效及 15s 超时、外部假托管浏览器桩 CDP/故障注入自洽、电脑操控与 `handoff` 模式一/模式二授权边界 |
| `04-api-annotations-and-sse.test.mjs` | `T18–T22` | 1A 评论单增删改查/重排/20 条与 32 KiB 双上限/`staleUrl`、评论采集并发锁与全敏感控件脱敏、`annotations/format` 安全定界/动态围栏/`headerNote <= 1 KiB`、SSE 实时推送与 9 路 429 限流、多标签隔离与全字段文本清洗 |
| `05-ui-managed-browser.spec.mjs` | `T23–T28` | 右侧工具栏入口与快捷键回归、无内核下载引导与有内核启动/导航/裸域补全/缩略图/关闭、地址栏与评论框 IME 组词态 Enter 保护与 Esc 取消、导入对话框与 macOS 钥匙串切换二次确认警告、评论汇总回填（绝不自动发送）与导航前确认、接管视图授权二次确认/撤销免确认与无障碍/1024×768 布局 |
| `helpers/` | 外部桩与脚手架 | `fake-managed-chrome.mjs`（外部假受控 Chromium CDP 桩）、`profile-fixtures.mjs`（隔离 Chrome/Edge Profile 夹具）、`local-target-server.mjs`（可控本地测试目标页）、`zip-fixtures.mjs`、`tls-ca.mjs`、`offline-net-preload.mjs`、`harness.mjs` |
