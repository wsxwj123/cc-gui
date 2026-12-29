# r350-anthropic-proxy-thinking-and-500-ux 黑盒验收测试套件

依据 `.devflow/r350-anthropic-proxy-thinking-and-500-ux-接口.md` 编写的纯黑盒验收测试套件，精确覆盖全部 **16 条**对外行为（`B01`–`B16`）。零内部源码导入、零内部层 mock，仅通过隔离 `server/index.js` 公开 HTTP API、三路本地代理 HTTP 端点、隔离 `.jsonl` 会话文件与真实 Playwright 页面交互验收。

## 隔离与端口规范

- **槽位 3 独占端口段**：`6771–6799`（动态探测空闲端口）。
- **硬拒端口**：`6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799` 及槽位 1（`6711–6739`）、槽位 2（`6741–6769`）。macOS 下同时叠加 `sandbox-exec` 禁止出站访问上述端口。
- **临时目录隔离**：`HOME`、`USERPROFILE`、`TMPDIR`、日志与 `PIDFILE` 一律置于 `mktemp -d` 创建的隔离目录，退出时严格按 `PIDFILE` 清理全部子进程并移除临时目录。
- **产物目录**：Playwright 产物统一输出至主仓 `.devflow/pw-results-r350/`，不在 `tests/acceptance/` 内留存任何运行残留。

## 目录结构

| 文件 | 用例 | 说明 |
|---|---|---|
| `run.sh` | 入口 | 支持 `--list`、`--api-only`、`--ui-only`、`--filter`、`R350_BROWSER=webkit`、`R350_FORCE_BUILD=0\|1` |
| `lib.mjs` | 公共件 | 端口段守卫、隔离后端启停、可控假上游、HTTP 请求与错误响应断言 |
| `01-anthropic-thinking.test.mjs` | `B01–B07` | Anthropic 透传代理非空思考块保留、空/空白剔除、相邻无正文工具调用合并与反应式 `400` 自愈 |
| `02-proxy-500-and-keypool.test.mjs` | `B08–B11` | 三路代理（OpenAI/Anthropic/Gemini）快速/慢速 HTTP `500`、退化 JSON、`200+code:500`、非回复 `200` 及双 Key 池不切 Key 契约（延迟场景三路并发，总耗时约 45s） |
| `helpers/ui-fixtures.mjs` | UI 夹具 | 在隔离 `HOME` 中生成标准 Claude Code `.jsonl` 会话文件（含 `isApiErrorMessage` / `apiErrorStatus` / 普通回合 / 已恢复回合 / 5 提示并存 / 200,000+ 字符极端报错） |
| `playwright.config.mjs` | 配置 | Playwright 配置（默认 Chromium，支持 `R350_BROWSER=webkit`） |
| `03-error-attribution-ui.spec.mjs` | `B12–B16` | 前端报错归因中文提示展示、多端口优先级、10 类反向误报、普通/恢复回合抑制、5 提示顺序与 200,000+ 字符 `< 1,000ms` 渲染耗时 |

## 运行命令

```bash
# 仅收集校验全部 16 条用例（不启动后端）
bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --list

# 全量运行（B01–B16，默认 Chromium）
bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh

# 仅跑三路代理 HTTP 验收（B01–B11）
bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --api-only

# 仅跑 Playwright 页面验收（B12–B16）
bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only

# WebKit 引擎运行 UI 验收
R350_BROWSER=webkit bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only

# 强制先重新构建前端再运行 UI 验收
R350_FORCE_BUILD=1 bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --ui-only

# 按名称过滤指定用例
bash tests/acceptance/r350-anthropic-proxy-thinking-and-500-ux/run.sh --filter B08
```
