# r373-fork-worktree-choice 纯黑盒验收测试套件

依据 `.devflow/r373-fork-worktree-choice-接口.md` 编写，零项目内部模块导入、零源码读取、零内部状态 mock。共 **23 条**测试用例（API `16` 条 + Playwright 双引擎 UI `7` 条），覆盖接口契约 §1、§2 与 §3 的全部 17 条黑盒行为清单。

## 隔离与安全红线
- 独占动态端口段 `6780–6789`，硬拒受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`。
- 每个隔离后端使用 `mktemp -d` 独立临时 `HOME` / `CLAUDE_CONFIG_DIR` / `TMPDIR`，以 `--import <worktree>/tests/unit/q8-helpers/cu-preload.mjs` + `CU_TEST_HOME=<tmpHome>` 启动真实 `server/index.js`。
- Playwright `--output` 默认指向 `/Users/wsxwj/Desktop/claude/claude gui/.devflow/pw-results-r373`，绝不在 `tests/acceptance/` 残留临时文件。
- 所有自启进程登记至 `R373_PIDFILE` 并在收尾阶段按 PID 精确清理。

## 运行方式
```bash
# 查看用例清单
bash tests/acceptance/r373-fork-worktree-choice/run.sh --list

# 仅跑后端 API 验收（16 条）
bash tests/acceptance/r373-fork-worktree-choice/run.sh --api-only

# 仅跑前端 UI 验收（7 条，默认 chromium）
bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only
PLAYWRIGHT_PROJECT=webkit bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only
PLAYWRIGHT_PROJECT=both   bash tests/acceptance/r373-fork-worktree-choice/run.sh --ui-only

# 按名称过滤运行
bash tests/acceptance/r373-fork-worktree-choice/run.sh --filter R373-A02
```

末尾输出 `R373-EXIT <code>`。

## 文件清单
- `README.md` — 套件说明与 17 条行为清单覆盖矩阵
- `run.sh` — 一键入口脚本（支持 `--api-only` / `--ui-only` / `--list` / `--filter` / `PLAYWRIGHT_PROJECT`）
- `playwright.config.mjs` — `chromium` / `webkit` 双引擎配置
- `helpers/fake-claude.mjs` — 纯协议假 Claude CLI 桩（`workspace-trust`、`--resume`、流式回复、`R373_HOLD` 挂起控制）
- `helpers/harness.mjs` — 隔离后端、Git 仓库/Worktree 夹具、记录型 `git` 垫片、静/动态隧道与边缘反向代理
- `helpers/ui-helpers.mjs` — Playwright 通用操作与严格运行时守卫（零 `pageerror` / `console.error` / `unhandledrejection` / 原生弹窗 / `ResizeObserver loop`）
- `01-api-fork-worktree.test.mjs` — 16 条 API 黑盒验收（`R373-A01` – `R373-A16`）
- `02-ui-fork-worktree.spec.mjs` — 7 条 UI 双引擎黑盒验收（`R373-U01` – `R373-U07`）

## 17 条黑盒行为清单覆盖矩阵
| 编号 | 行为摘要 | 覆盖用例 |
| ---: | --- | --- |
| 1 | 原位分叉向后兼容（成功体与既有错误逐字不变） | `R373-A01` |
| 2 | 整会话独立分支分叉、40 位 `baseHead`、断连不误清理 | `R373-A02`, `R373-U02` |
| 3 | 消息锚点独立分支分叉精确截断 | `R373-A03` |
| 4 | 跨工作树历史与原生 `--resume` 恢复一致（含迁徙缺 `cwd` 会话） | `R373-A04`, `R373-U02` |
| 5 | 自定义名称与非法参数/多扩展名 Windows 保留名 `400` 拦截 | `R373-A05` |
| 6 | 已有独立工作树内再次分叉（防套娃 + 锚定当前 `HEAD`） | `R373-A06` |
| 7 | 锚点不存在/旧分支失败全量同步回滚 | `R373-A07` |
| 8 | 同名分支拒静默复用（`WORKTREE_BRANCH_EXISTS` / `IN_USE`） | `R373-A08` |
| 9 | 无提交空仓 `NO_GIT_HEAD` 与已移除工作树 `WORKTREE_PRUNABLE` | `R373-A09`, `R373-A10`, `R373-U04` |
| 10 | 非 Git 目录降级 `NOT_GIT_REPO` 与免弹窗直 fork（保留运行中确认） | `R373-A11`, `R373-U03` |
| 11 | 未信任仓库零命令派生、`trust` 元数据与就地解锁/不循环指引 | `R373-A12`, `R373-U05` |
| 12 | `dirtyFileCount` 未提交改动透明告知、源工作区不变与超时降级 | `R373-A13`, `R373-U04`, `R373-U06` |
| 13 | 同仓并发 2 路 `mode: "worktree"` 自动命名串行安全 | `R373-A14` |
| 14 | 公网受限双链路（`standard`/`readonly-approve`/静态外置隧道）Fail-Closed | `R373-A16`, `R373-U07` |
| 15 | 同名目录冲突 `WORKTREE_ALREADY_EXISTS` 与越界脱敏 `FORBIDDEN_WORKSPACE` | `R373-A15` |
| 16 | 本机探测并发防竞态、失败降级与「重新检测」防连点 | `R373-U06` |
| 17 | 双入口弹窗、默认原位、无原生 `<select>`、IME 防误提交与 `Esc` 不中止会话 | `R373-U01`, `R373-U02` |
