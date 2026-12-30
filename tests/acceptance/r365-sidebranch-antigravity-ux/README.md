# r365-sidebranch-antigravity-ux 纯黑盒验收测试套件

面向 `r365-sidebranch-antigravity-ux`（支线延迟落盘与 Antigravity UX 重构）的独立纯黑盒验收测试套件，严格依据 `.devflow/r365-sidebranch-antigravity-ux-接口.md`（R5 封板定稿）编写。零内部模块导入、零内部层 mock、零内部状态断言，覆盖全部对外 HTTP / WebSocket 契约与 Playwright UI 行为。

## 套件结构（共 22 条用例）

- **API 层（`node --test`，11 条）**：
  - `01-api-promote-and-ws.test.mjs`：`R365-T01` – `R365-T04`（升格主路径与 WS 移除同步、流式受限零工具支线升格的 `session-sync`→`side-branches:delta` 严格顺序与断流/不汇报/恢复工具、升格业务级 `404 SIDE_BRANCH_NOT_FOUND` / `404 SESSION_NOT_FOUND` 与软链拒读脱敏、全写端点 `400 SIDE_BRANCH_INVALID_INPUT` / `413 SIDE_BRANCH_PAYLOAD_TOO_LARGE` 校验矩阵及既有 `GET /api/side-branches` 回归）
  - `02-api-create-messages-and-tunnel.test.mjs`：`R365-T05` – `R365-T11`（`POST /api/side-branches` 原生 `noTools`/`notifyParent` 布尔支持、`forkedAtUuid` 全场景记录、客户端断开中止零孤儿残留、`GET /api/sessions/:sessionId/messages` 继承字段 `inherited`/`forkedFromUuid`/`coveredUuids`/`inheritanceSummary`、既有分页回归、公网隧道 `401` 与 `readonly-approve` 端点级 `403` 早于 `413/400`、公网 `standard` 升格端点级 `403` 与 `noTools: false` 字段级 `403` / 省略强制 `noTools: true`）
- **UI 层（`@playwright/test`，11 条，支持 Chromium 与 WebKit）**：
  - `03-ui-draft-sidebranch.spec.mjs`：`R365-T12` – `R365-T16`（延迟落盘空草稿零磁盘/零列表/零持久化、草稿防堆叠与 `/side` 扩屏及嵌套拦截、预设开关原子创建与失败保留、空草稿直关/含内容确认/创建中止零孤儿与 `/btw` 转支线、公网只读/标准受限态与 6 窗格全忙保护）
  - `04-ui-fold-locate-split-promote.spec.mjs`：`R365-T17` – `R365-T22`（超长支线继承折叠与跨页计数、展开补拉含分界页/8 页上限/收起、定位来源高亮与草稿跳转、分屏 62/38 默认比例/手动拖拽记忆/20%–65% 钳位/720px 保底/双击不覆写/重置复位、一键关闭分屏后台不断流与待决授权确认、升格二次确认/不断流/双标签页 WS 实时同步/刷新全量展开）

## 运行方式

```bash
# 列出全部 22 条用例（支持 R365_BROWSER 或 PLAYWRIGHT_PROJECT=chromium|webkit）
bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --list
PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --list

# 运行全部 22 条
bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh

# 仅运行 API / 仅运行 UI / 按用例编号过滤 / 切换 WebKit
bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --api-only
bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --ui-only
bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --filter R365-T01
PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r365-sidebranch-antigravity-ux/run.sh --ui-only
```

## 隔离约定
- 独占端口段：`6720–6729`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
- 测试产物默认输出至系统临时目录（或 `R365_OUTPUT_DIR`），不污染 `tests/acceptance/`。
- 全部用例在完全隔离临时 `HOME`、受控假 CLI 与假 `cloudflared` 中运行，退出时仅按记录的 PID 清理子进程。
