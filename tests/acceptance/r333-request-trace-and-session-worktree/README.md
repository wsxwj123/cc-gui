# r333-request-trace-and-session-worktree 黑盒验收测试套件

纯黑盒验收套件（零内部模块导入、零公网访问、端口与数据全隔离），依据 `.devflow/r333-request-trace-and-session-worktree-接口.md` 覆盖模型 API 请求诊断追踪日志与会话级一键 Git Worktree 强化全部外部行为。

## 隔离与安全约束

- **端口段**：独占 `6741–6769` 动态探测空闲端口；硬拒受保护端口 `6677`、`6689`、`6710`、`8788`、`8789`、`8790`、`8798`、`8799`（macOS 下附加 `sandbox-exec` 出站硬拒）。
- **临时目录与清理**：临时 `HOME`、Git 仓库/工作树夹具、日志、PID 文件与 Playwright 输出全部落在 `/private/var/tmp/cgui-r333-*`；退出时按 PID 精确结束派生子进程并彻底清理临时目录，`tests/acceptance/` 内零残留。
- **离线执行**：内置本地临时 HTTP 模拟上游与假 `claude` CLI 垫片，不触碰任何真实公网模型 API。

## 套件文件与用例覆盖（共 22 条）

- `01-request-traces.test.mjs`（T01–T06）：请求诊断环（3 协议骨架与 `cacheReadTokens` `null` vs `0` 口径、100 条 FIFO 与重启不落盘、多 Key 切换 `switchedCount`/错误/中止/入站 400、筛选与重复同名查询参数 `400 INVALID_FILTER`、脱敏导出 JSON 与双出口零泄露红线、清空幂等与 `/api/*` 认证门禁 401）。
- `02-session-worktree.test.mjs`（T07–T17）：会话级 Git Worktree（`POST /api/worktree` 创建/防套娃/重名复用 vs `409 WORKTREE_BRANCH_IN_USE`/Windows 保留设备名拒绝、`GET /api/worktree/session-summary` 全状态与 submodule 不误判、未信任零 Git 派生与异常 `.git` fail-closed、`prunable` 遗留目录与符号链接祖先、`mergeGuidance` 状态机与 `UNSAFE_BRANCH_NAME`/Bidi/弯单引号防护、`DELETE /api/worktree` 清理/脏树/非法路径/活跃进程子目录占用与兄弟目录边界、会话列表 `isWorktree`/`worktreeBranch` 零 Git 派生）。
- `ui.spec.mjs`（T18–T22）：Playwright Chromium 交互 UI（设置→环境请求诊断面板与脱敏导出/应用内确认清空、右侧 Subagent 监控折叠区与 280px 窄宽/明暗主题、新建会话「隔离 Worktree」开关/IME/错误保输入/防套娃、顶栏 Worktree 胶囊与 `role="dialog"` 弹层/合并指引/安全清理、超长分支名 280px 窄窗与明暗主题无溢出）。

## 运行命令

```bash
# 列出全部 22 条用例
bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --list

# 运行完整套件（API + Playwright Chromium UI）
bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh

# 仅运行 API / 安全 / 跨平台用例（17 条）
bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --api-only

# 仅运行 Playwright Chromium UI 用例（5 条）
bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --ui-only

# 按关键字或编号过滤（如 T05 或 Worktree）
bash tests/acceptance/r333-request-trace-and-session-worktree/run.sh --filter T05
```
