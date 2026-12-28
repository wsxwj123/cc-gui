# r331-embedded-web-preview-picker 黑盒验收测试套件

本套件仅依据 `.devflow/r331-embedded-web-preview-picker-接口.md`（R7 封板版）编写，覆盖本地开发服务隔离预览控制接口（`POST/DELETE /api/web-preview/session`、`GET /api/web-preview/status`）、独立回环预览代理全链路安全边界（**S1–S16**）及右侧「网页预览（本地开发服务）」面板与统一 1A 元素评论交互，共 **28 条**纯黑盒验收用例（`T01–T16` 后端与代理安全矩阵 + `T17–T28` Playwright Chromium / WebKit 浏览器 E2E）。

## 隔离与安全边界

- **零内部导入**：仅通过公开 HTTP 控制接口、隔离预览代理端口与真实浏览器页面驱动隔离 `server/index.js` 与 `client/dist`，不导入内部源码、不 mock 内部层。
- **端口硬隔离**：被测 CC-GUI 后端严格在 **`6771–6799`** 探测空闲端口，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；绝不触碰运行中的 `6677` 装机版。
- **外部目标业务桩**：`helpers/target-site-stub.mjs` 仅模拟用户本机运行的开发服务器（监听独立随机回环高端口），作为被测预览功能的外部业务输入对象，随测试结束彻底关闭。
- **运行期零残留**：临时 `HOME` / 工作区 / 日志 / PID 文件置于 `/private/var/tmp/cgui-r331-runtime-$$`（非 macOS 回落 `os.tmpdir()`），`EXIT/INT/TERM` trap 按 PID 精准回收并清理；Playwright 输出固定写至主仓 `.devflow/pw-results-r331/test-output`，绝不污染 `tests/acceptance/`。

## 运行命令

```bash
# 查看全部 28 条用例清单（支持 Chromium / WebKit）
bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --list
R331_BROWSER=webkit bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --list

# 运行全量套件（后端 API/代理安全矩阵 + 浏览器 UI E2E）
bash tests/acceptance/r331-embedded-web-preview-picker/run.sh

# 仅运行后端控制接口与隔离代理安全矩阵（T01–T16）
bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --api-only

# 仅运行浏览器 UI 交互与安全对抗用例（T17–T28）
bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --ui-only
R331_BROWSER=webkit bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --ui-only

# 强制重新构建前端产物并按用例编号筛选运行
R331_FORCE_BUILD=1 bash tests/acceptance/r331-embedded-web-preview-picker/run.sh --filter T19
```

## 文件分布

| 文件 | 覆盖范围 |
| :--- | :--- |
| `run.sh` | 一键隔离运行入口（`6771–6799` 端口探测、受保护端口硬拒、PID 回收与临时目录清理） |
| `playwright.config.mjs` | Playwright 配置（支持 `R331_BROWSER=chromium\|webkit`，固定输出至 `.devflow/pw-results-r331/test-output`） |
| `helpers/harness.mjs` | 纯黑盒隔离后端启停、原始 HTTP/TCP/WS 探测工具与预置演示会话夹具 |
| `helpers/target-site-stub.mjs` | 外部本地开发站点测试桩（常规/SPA/多页/安全探针/词法边界/全压缩流/分档大体积/超时） |
| `01-api-control-validation.test.mjs` | `T01–T05`：控制接口 9 级校验优先级、协议/主机/端口/受保护端口/门禁/换源/销毁/状态（S1–S5, S14） |
| `02-proxy-security-and-headers.test.mjs` | `T06–T09`：独立代理门禁、只读方法/WS/HEAD/HMR、头净化改写、3xx 逃逸与 W3C 多策略 CSP（S6–S9） |
| `03-proxy-html-injection-stream-and-script.test.mjs` | `T10–T16`：HTML5 词法注入、全压缩流、字符集嗅探、选区脚本单次消费、5M/50M 分档限流、502/504 与跨源保护（S5, S10, S11, S13） |
| `04-ui-web-preview-and-picker.spec.mjs` | `T17–T28`：右侧面板、四档视口、悬停/划选 `+` 与统一 1A 评论、跨源反伪造、脱敏与信任分块、重载自愈、被动导航、切面板保活、子代理覆盖拦截、扩大态、快捷键/截图保护、280px 窄宽、主题与回归（S5, S6, S9–S12, S15, S16） |
