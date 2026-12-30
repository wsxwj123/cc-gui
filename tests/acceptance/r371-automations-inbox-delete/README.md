# r371-automations-inbox-delete 黑盒验收测试套件

面向 `r371-automations-inbox-delete` 的独立纯黑盒验收测试套件，严格依据主仓 `.devflow/r371-automations-inbox-delete-接口.md`（R6 最终封板稿）编写。零内部模块导入、零内部层 Mock，完整覆盖 `B01–B16` 全部契约行为。

## 套件结构（共 22 条：API 16 条 + UI 6 条）

- `helpers/harness.mjs`：隔离临时 `HOME`、端口段 `6740–6749` 动态探测与保护端口硬拦截、真实 `server/index.js` 启停、原始 HTTP/TCP 请求（支持异常 `Content-Length`/chunked/原始编码路径）、托管隧道边缘代理与假 CLI/cloudflared 复用。
- `01-api-inbox-delete.test.mjs`：`T01–T16`（`node:test`，覆盖 `B01–B13`）。
- `02-ui-inbox-delete.spec.mjs`：`T17–T22`（`@playwright/test`，支持 `chromium` / `webkit` / `both`，覆盖 `B13–B16`）。
- `run.sh`：一键执行入口，支持 `--api-only`、`--ui-only`、`--list`、`--filter` 与 `PLAYWRIGHT_PROJECT`。

## 测试计划清单（编号 / B 映射 / 层 / 场景 / 核心断言）

| 编号 | B 映射 | 层 | 场景 | 核心断言 |
|---|---|---|---|---|
| T01 | B01 | API | 单条删除终态记录（未读/已读/已归档） | `200` + `ok:true, id, worktreeDisposition:"none", retainedWorktreePath:null, summary.unreadCount` 精确重算；`no-store`；再删与并发双删二次返 `404 AUTO_RUN_NOT_FOUND`；`automation-runs.json` 权限 `0600`；重启仍 `404` |
| T02 | B02 | API | 不删关联对话会话 | 删除收件箱记录返 `200` 后，`GET /api/sessions/:sid/messages?projectHash=...` 仍 `200` 且正文标记完整可读 |
| T03 | B03 | API | 纯 Query 入参严校验、空体放行与优先序 | 未鉴权优先 `401`；不存在返 `404 AUTO_RUN_NOT_FOUND`；非空体、chunked、非法/非零 `Content-Length`、`__proto__`/`constructor`/`prototype`、空段、缺 `=`、嵌套括号、未知/重复参数、空 `taskId`、非法枚举/布尔/`deleteBranch`、编码 `..`/`/`/`%ZZ` 均返 `400` 且不改盘；无体、尾随 `?`、`Content-Length: 0` 放行 `200` |
| T04 | B04 | API | 运行中记录硬拒 | 活跃运行调 `DELETE /api/automations/runs/:id` 返 `409 AUTO_RUN_ACTIVE`；释放 gate 后运行正常落 `succeeded` |
| T05 | B05 | API | 共享保护与活跃解耦 | 同树 `r1`/`r2` 删 `r2`（含 `force_clean`）返 `200 shared` 不动目录；活跃运行占用树时 `block`/`keep` 删旧记录返 `200 shared`、`force_clean` 返 `409 AUTO_TASK_RUNNING`；同仓独立树不误判 `shared` |
| T06 | B05 | API | 并发竞态防破坏 | 并发同删最后 2 条绝不双判 `shared`（至少 1 条受阻于 `409 AUTO_RUN_HAS_RETAINED_WORKTREE` 或 `409 AUTO_RUN_CONCURRENT_CONFLICT` 且目录仍在）；并发 `keep` 与 `force_clean` 绝不返回 `kept` 却销毁目录 |
| T07 | B06 | API | 最后引用安全自动清理与合入校验 | 干净且 `gui/auto-*` 已合入 `main` 返 `200 auto_cleaned` 并清目录与分支；目录存在未合入返 `409 dirty_or_ahead`（`dirtyFileCount:0, aheadCommitCount>=1`）；目录已失未合入返 `409 dirty_or_ahead`（`dirtyFileCount:null, aheadCommitCount>=1`）且不先清元数据；目录已失已合入定向清目标元数据返 `200 auto_cleaned` 不误扫同仓他树 |
| T08 | B07 | API | `keep` 直通与 `block` 阻断分类 | `keep` 脏树返 `200 kept`+路径；`keep` 悬空软链/目录已失返 `200 none`+`null`；`block` 脏树返 `409 dirty_or_ahead`（`dirtyFileCount>=1`）；`block` 悬空软链返 `409 untrusted`（`null/null`）；`block` 损坏 gitfile 返 `409 unverifiable`（`null/null`） |
| T09 | B08 | API | `force_clean` 强清与安全边界 | `force_clean&deleteBranch=0` 清树留分支返 `200 cleaned`；静态共享返 `200 shared`；未信任主仓返 `403 WORKSPACE_NOT_TRUSTED`；悬空软链返 `403 AUTO_WORKTREE_UNTRUSTED`；活跃占用返 `409 AUTO_TASK_RUNNING`；目录已失且主仓已信任返 `200 cleaned` 删分支；目录已失且主仓未信任返 `200 none` 不触 Git |
| T10 | B09 | API | 批量清空已归档隔离与幂等 | 仅删已归档项，`deletedCount`/`deletedIds` 精确一致，`retainedWorktreePaths:[]`；未读/已读未归档保留；二次调用幂等返 `200`（`deletedCount:0`） |
| T11 | B10 | API | 批量清空锚点保留、活跃保护与自动清理 | 同脏树两已归档删旧留新（`skipped` 含 `AUTO_RUN_HAS_RETAINED_WORKTREE` + `worktreePath`）；干净已合入树自动清理 `autoCleanedWorktreeCount>=1`；活跃记录不被误删且共享路径受保护 |
| T12 | B11 | API | 按 `taskId` 过滤与 `keepWorktrees=true` | 仅删目标任务已归档项（他任务完好）；`autoCleanedWorktreeCount:0`；`retainedWorktreePaths` 仅含去重真实非软链目录（不含悬空软链） |
| T13 | B12 | API | 动态托管隧道封口 `403 LOCAL_ONLY` 与 `lan-parity` 放行 | `standard`/`readonly-approve` 调 4 个删除接口（含大小写/重斜杠/尾斜杠变体及非空体）均返 `403 LOCAL_ONLY` + `no-store`；`standard` 下 `POST /api/automations` 仍 `403 TUNNEL_SCOPE_RESTRICTED`；`lan-parity` 放行 `200` |
| T14 | B12 | API | 静态外置隧道封口 `403 LOCAL_ONLY` 与本机放行 | 静态 `tunnelHostname` 隧道下 4 个删除接口（含变体与非空体）均返 `403 LOCAL_ONLY` + `no-store`；同进程本机回环放行 `200` |
| T15 | B13 | API | WS `automation:runs-deleted` 与 `automation:summary` | 单删/批删（`>0`）广播精确 `runIds`、`scope` 与 `summary`；空批删（`deletedCount:0, autoCleanedWorktreeCount:0`）不广播 |
| T16 | B08 | API | `force_clean` 非受管/不可用与清理失败脱敏 | 仓外非受管目录返 `403 AUTO_WORKTREE_UNTRUSTED`；无 `.git` 工作区返 `400 AUTO_WORKTREE_UNAVAILABLE` 或 `403`；非 root 只读父目录触发 `500 AUTO_WORKTREE_CLEAN_FAILED` 脱敏不露 HOME/堆栈且记录未删 |
| T17 | B14 | UI | 单删防连点、确认弹窗与任务删除说明 | `run-delete-<id>` 非受限态可见、运行中不渲染；取消保留、确认移除并同步扣减角标；提交中禁用；`task-delete-<id>` 确认文案含历史记录可在收件箱手动删除 |
| T18 | B14 | UI | `409` 二次弹窗四分支与强清失败回退横幅 | `dirty_or_ahead` 准确展示改动数与强删受管分支提示；目录已失未合入提示未合入提交；`untrusted` 隐藏强清复选框；`auto_clean_failed` 与强清失败回退横幅绝不示 0 改动并引导保留目录删记录 |
| T19 | B15 | UI | 「清空已归档」交互与视图隔离 | 仅在「已归档」视图展示 `inbox-clear-archived`；空列表禁用；有跳过锚点时横幅示数并提示逐条删除；切回其他视图隐藏且「全部已读」无损 |
| T20 | B13 | UI | 双窗口 WS 同步、防双扣与跨视图对账 | 窗口 A 单删/清空已归档后，窗口 B 实时移除对应卡片、角标不双扣、切页无旧查询复活 |
| T21 | B16 | UI | 公网受限 `standard`/`readonly-approve` 前端隐藏 | 两个受限档下 `run-delete-*`、`inbox-clear-archived`、`task-delete-*` 全部不渲染（`count === 0`） |
| T22 | B16 | UI | 鉴权未解析态 Fail-Closed 与 `lan-parity` 正常展示 | 鉴权请求挂起/未决时三类控件均不渲染；`lan-parity` 隧道下正常可见 |

## 运行命令

```bash
bash tests/acceptance/r371-automations-inbox-delete/run.sh --list
bash tests/acceptance/r371-automations-inbox-delete/run.sh --api-only
PLAYWRIGHT_PROJECT=chromium bash tests/acceptance/r371-automations-inbox-delete/run.sh --ui-only
PLAYWRIGHT_PROJECT=webkit   bash tests/acceptance/r371-automations-inbox-delete/run.sh --ui-only
PLAYWRIGHT_PROJECT=both     bash tests/acceptance/r371-automations-inbox-delete/run.sh --ui-only
```

## 隔离约定
- 独占端口段：`6740–6749`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
- Playwright 报告、截图与临时 HOME 均落盘至系统临时目录，不在 `tests/acceptance/` 内残留任何产物。
- 收尾仅按 `R371_PIDFILE` 中记录的 PID 精确终止子进程。
