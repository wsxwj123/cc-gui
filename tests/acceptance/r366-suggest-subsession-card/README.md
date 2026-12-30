# `r366-suggest-subsession-card` 纯黑盒验收套件

面向「AI 建议子会话一键派发授权卡片」的纯黑盒 API + Playwright 双引擎验收测试（共 **27 条**：`R366-T01` – `R366-T27`）。

## 隔离与约束
- 独占端口段：`6770–6779`（硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`）。
- 临时目录与 Playwright 输出全部落在系统 `/private/var/tmp` 或 `os.tmpdir()`，禁止向 `tests/acceptance/` 写入 `.artifacts/`。
- 零项目内部模块导入、零内部层 Mock；通过外部 CLI 协议桩（`helpers/fake-claude.mjs`）、公开 HTTP API、WebSocket 与真实浏览器验证行为。
- 退出时按记录 PIDFILE 精确清理子进程并删除临时运行目录。

## 用法
```bash
# 查看用例清单（默认 chromium，共 27 条）
bash tests/acceptance/r366-suggest-subsession-card/run.sh --list

# 仅跑 API（20 条）
bash tests/acceptance/r366-suggest-subsession-card/run.sh --api-only

# 仅跑 UI（chromium / webkit / both）
PLAYWRIGHT_PROJECT=chromium bash tests/acceptance/r366-suggest-subsession-card/run.sh --ui-only
PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r366-suggest-subsession-card/run.sh --ui-only
BROWSER_PROJECT=both bash tests/acceptance/r366-suggest-subsession-card/run.sh --ui-only

# 按编号过滤
bash tests/acceptance/r366-suggest-subsession-card/run.sh --filter R366-T12
```

## 文件组成
- `01-api-proposals-and-security.test.mjs`（`R366-T01` – `R366-T11`）：MCP 工具契约、权限向下钳制、单回合上限、可见域隔离、`GET` 字段与 `canUseWorktree`、桌面 CORS 预检与无凭证策略、非桌面 `Host`/来源校验、公网受限脱敏、`PATCH` 编辑锁与跨字段校验、2 MiB 存储上限。
- `02-api-start-lifecycle-and-ws.test.mjs`（`R366-T12` – `R366-T20`）：`POST /start` 校验序、`429 PROPOSAL_BUSY`、`fresh`/`worktree`/`fork` 启动、早退与标识失配回滚、`handle-here`/`dismiss`、交接框唯一中和、多轮运行态与删除生命周期、WS `subsession-proposals:delta` 与桌面首帧认证、服务重启中断恢复。
- `03-ui-proposal-card.spec.mjs`（`R366-T21` – `R366-T27`）：单卡渲染与 IME 防误触、非只读超预览启动确认与交接带回、多卡聚合「全部启动」、在此处理/禁用/忽略、双页签冲突防静默重试、公网只读禁操作、桌面宿主期无令牌占位提示。
