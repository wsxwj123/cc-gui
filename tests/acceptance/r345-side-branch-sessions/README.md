# r345-side-branch-sessions 纯黑盒验收测试套件

面向 `r345-side-branch-sessions`（标准档）的独立纯黑盒验收测试套件，严格依据 `.devflow/r345-side-branch-sessions-接口.md` 编写，零内部模块导入，精确覆盖全部 **28 条跨平台行为（B01–B28 → T01–T28）**、25 个公开 `data-testid` 锚点、HTTP/WS 契约与错误安全拒绝契约。

## 套件结构（共 28 条用例）

- **API 层（`node --test`，13 条）**：
  - `01-api-lifecycle-and-fork.test.mjs`：`T01–T06`（基础创建与继承、流式中并行隔离、拆分多工具与首轮前缀平衡截断、显式 `upToUuid` 截断与旧分支拒绝、空/回退/归档拒绝与 20 条上限并发预占、防套娃归平与失联/归档根父处理）
  - `02-api-permissions-tools-and-xsession.test.mjs`：`T07, T08, T22, T23, T24`（权限只收紧不放宽与父收紧联动、零工具服务端权威锁定、跨会话关开关门禁与零配额消耗、开开关入站策略/忙时排队/同回合防双发/空回复防捞旧/归档删除拒绝、权限类别隔离/注入中和/4 跳链限/冷却与主会话扇入频控）
  - `03-api-security-gates.test.mjs`：`T26, T27`（非法入参/未知键/路径穿越/越区摘要/非法 model/软链伪造/原型污染与脱敏、设密未认证 401/跨站 403/公网托管隧道 `readonly-approve` 与 `standard` 分级门禁）
- **UI 层（`@playwright/test`，15 条，支持 Chromium 与 WebKit）**：
  - `04-ui-entries-and-sidebar.spec.mjs`：`T09, T10, T11, T16, T17, T18`（`/btw` 保留与转支线失败保护、`/side` 流式最前端拦截与移动端后台流保护、左侧栏嵌套树与子智能体区分、重命名/置顶/搜索筛选、删支线零波及与删父解绑升格、归档父会话活跃支线不隐身）
  - `05-ui-monitor-and-split.spec.mjs`：`T12, T13, T14, T15`（支线一键分屏与 6 窗格全忙保护、子智能体一键分屏与移动端适配、会话监控第 3 无图标折叠栏目「支线会话」空态与全状态机规则、全局监控面板与顶栏主会话面包屑同步）
  - `06-ui-bringback-sync-and-compat.spec.mjs`：`T19, T20, T21, T25, T28`（「引用到主输入框」保留草稿不自动发、「总结带回」零写盘与超时/忙降级、父已归档或后台刚删抢点带回优雅降级与收敛、跨重启持久化与双标签页 WS 增量实时同步、跨平台路径/中文 IME 守卫/并发写零丢写与损坏存储私密隔离重建）

## 运行方式

```bash
# 列出全部 28 条用例（默认 Chromium / 指定 WebKit）
bash tests/acceptance/r345-side-branch-sessions/run.sh --list
R345_BROWSER=webkit bash tests/acceptance/r345-side-branch-sessions/run.sh --list

# 运行全部 28 条
bash tests/acceptance/r345-side-branch-sessions/run.sh

# 仅运行 API / 仅运行 UI / 按用例编号过滤 / 切 WebKit 浏览器
bash tests/acceptance/r345-side-branch-sessions/run.sh --api-only
bash tests/acceptance/r345-side-branch-sessions/run.sh --ui-only
bash tests/acceptance/r345-side-branch-sessions/run.sh --filter T14
R345_BROWSER=webkit bash tests/acceptance/r345-side-branch-sessions/run.sh --ui-only
```

## 隔离约定
- 独占端口段：`6711–6739`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
- Playwright 产物默认落盘至主仓 `.devflow/pw-results-r345/`，不在套件目录内遗留产物。
- 全部用例在完全隔离临时 `HOME` / 受控离线假 CLI / 假 `cloudflared` 中运行，不触碰用户装机环境与真实外网模型。
