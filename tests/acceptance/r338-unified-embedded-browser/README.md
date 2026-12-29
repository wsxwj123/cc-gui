# r338-unified-embedded-browser 黑盒验收测试套件

本套件仅依据 `.devflow/BRIEF-r338.md` 与 `.devflow/r338-unified-embedded-browser-接口.md`（R4 修订版）编写，采用纯黑盒外部调用（HTTP、WebSocket、公开前端页面与进程边界），不导入项目内部模块、不 mock 内部层、不断言内部状态，共 **28 条**用例（`T01–T17` 后端 HTTP/WS 协议与锁自愈测试 + `T18–T28` Playwright Chromium/WebKit UI 端到端测试）。

## 隔离与安全边界

- **独占端口段**：严格在 `6741–6769` 探测空闲端口，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`。
- **隔离运行目录**：`run.sh` 通过 `mktemp -d` 创建临时 `HOME` / `USERPROFILE` / `TMPDIR`（绝不读写宿主机真实 `~/.claude`、`~/.claude-gui` 或本机 Chrome/Edge 用户数据）；退出时仅按自己记录的 PID 精准清理子进程与临时目录，禁止按端口或进程名批量杀。
- **Playwright 产物路径**：统一输出到主仓 `.devflow/pw-results-r338/test-output`，不在 `tests/acceptance/` 目录内留下任何截图或结果残留。
- **页面初始化**：通过 `POST /api/onboarding/dismiss` 以及 `localStorage` 预置 `cgui-tour-seen='1'`、`cgui-env-dismissed='1'` 避免首启向导与新手导览遮挡 UI。

## 运行命令

```bash
# 查看全部 28 条用例清单（支持默认 Chromium 与 WebKit）
bash tests/acceptance/r338-unified-embedded-browser/run.sh --list
R338_BROWSER=webkit bash tests/acceptance/r338-unified-embedded-browser/run.sh --list

# 运行全量套件（T01–T28）
bash tests/acceptance/r338-unified-embedded-browser/run.sh

# 仅运行后端 HTTP/WS 协议与锁自愈验收（T01–T17）
bash tests/acceptance/r338-unified-embedded-browser/run.sh --api-only

# 仅运行 Playwright UI 端到端验收（T18–T28，支持 Chromium / WebKit 与强制重编）
bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only
R338_BROWSER=webkit bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only
R338_FORCE_BUILD=1 bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only

# 按编号或关键词筛选单个用例
bash tests/acceptance/r338-unified-embedded-browser/run.sh --filter T05
bash tests/acceptance/r338-unified-embedded-browser/run.sh --api-only --filter T14
bash tests/acceptance/r338-unified-embedded-browser/run.sh --ui-only --filter T24
```

## 文件与用例分布

| 文件 | 用例编号 | 覆盖主题 |
| :--- | :--- | :--- |
| `01-api-security-and-url-boundaries.test.mjs` | `T01–T04` | 通用响应头、回环/Origin/`Sec-Fetch-Site`/预览隔离代理源拦截、原生宿主单值 `X-CGUI-Grant-Token` 与请求体校验、目标 URL 协议/未指定网段/云元数据/回环特权端口拦截、活跃受管调试端口双端侧路拦截 |
| `02-api-lock-recovery-and-lifecycle.test.mjs` | `T05–T09` | 失效死锁（含空格路径）与无调试端口残留受管进程自愈、有调试端口同模式接管（含违规页免疫离开确认审计）、异模式优雅重拉、绝不误杀无关/兄弟目录/日常 Chrome 进程与 `409 MB_PROFILE_LOCK_CONFLICT`、`launch` 缺省 `embedded`/`status` 状态机/`409 MB_MODE_MISMATCH`/跨 `profileId` `close` 隔离 |
| `03-ws-canvas-auth-and-streaming.test.mjs` | `T10–T13` | 一次性 64hex 画布票据签发与 Origin 强绑定/防重放/超时/作废、WS 握手门禁（400/403/404/429）、CGBF 24B 二进制帧头与 JPEG 校验、`frame_ack`/`pause`/`resume`/单活跃连接 `4409`/关闭 `4410`、键鼠/中文 IME 单通道/视口/限流/标签同步、悬停元素与划选探测（含旋转/缩放/滚动/`display:contents`/敏感控件/Shadow DOM/跨源 `iframe`/原型篡改免疫） |
| `04-api-switch-mode-and-concurrency.test.mjs` | `T14–T17` | `embedded ↔ window` 无损 `switch-mode`（多标签顺序/激活页/持久与 Session/`HttpOnly`/`SameSite` Cookie/`localStorage`/`tabIdMap`/在线 WS 不发 `4410`）、窗口模式 WS 上行 `MB_MODE_MISMATCH` 门禁与违规页过滤、`switching` 态并发 `409` 矩阵与 `close` 截停 `MB_MODE_SWITCH_CANCELLED`、既有受管能力与本地预览接口回归 |
| `05-ui-unified-browser-and-canvas.spec.mjs` | `T18–T23` | 右侧面板合并（17→16 无独立「网页预览」）、扩大至主区与窄窗浮层互斥、历史钉选/宽度/活跃面板无损迁移、本地回环 vs 外网自动分流与地址栏 IME/Esc 守卫、非法协议/受保护端口与后端 403 不回落、无窗口画布键鼠/中文 IME/四档视口预设/多标签、内嵌 ↔ 独立窗口双向切换 |
| `06-ui-canvas-annotations-and-events.spec.mjs` | `T24–T28` | 外网画布 1A 悬停/划选 `24×24px` `+` 按钮与评论浮层 IME 守卫/脱敏/单条直填不自动发送、攒批 `#1..#N` 徽章/滚动跟随/`switch-mode` 重绑定保留/打包清空/未填关闭确认、本地直连 1A 评论零回归、`cgui:open-in-browser` 安全前置拦截与四 `mode` × 全运行态排队消费 |
