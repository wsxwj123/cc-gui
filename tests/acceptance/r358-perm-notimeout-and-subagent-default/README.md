# r358-perm-notimeout-and-subagent-default 纯黑盒验收测试套件

面向「授权卡片无本地超时 + 派子代理前先询问我默认关闭」的纯黑盒验收测试套件，严格依据 `.devflow/r358-perm-notimeout-and-subagent-default-接口.md`（R3 修订版）编写，精确包含 **18 条用例（T01–T18）**，完整覆盖全部 **15 条黑盒行为（B01–B15）**。

## 隔离与安全约束

- **纯黑盒**：不导入项目任何内部模块，不 mock 内部层，不断言内部状态；全部通过真实启动的 `node server/index.js`、遵循 stream-json 协议的受控假 Claude CLI、离线假 `cloudflared`、离线假 `cua-driver`、经 `--mcp-config` 公开解析启动的真实 `ccgui-cu-access` MCP 服务，以及真实 HTTP / WebSocket / SSE / Playwright 浏览器验证。
- **独占端口段**：严格限制在 **`6801–6849`**（含主 HTTP 服务、3 路内置代理端口及边缘透明代理），硬拒受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`（macOS 附加 `sandbox-exec` 出站阻断）。
- **临时环境与精准清理**：隔离 `HOME` / `TMPDIR` / 工作区建于系统短路径临时目录（兼容 macOS Unix Socket 103 字节路径上限）；退出时仅按记录的子进程 PID 精准清理并删除临时目录；Playwright 产物写往主仓 `.devflow/pw-results-r358`，绝不污染 `tests/acceptance/`。

## 套件文件与覆盖映射（共 18 条：14 API + 4 UI）

- `01-subagent-default.test.mjs`（`node --test`，T01–T06，覆盖 B01 HTTP / B02 / B03 HTTP / B04 后端 / B05 / B06 / B07 API）
- `02-perm-notimeout-and-quotas.test.mjs`（`node --test`，T07–T10，覆盖 B08 / B09 / B13 / B14 主通道）
- `03-cu-access-notimeout-and-stall.test.mjs`（`node --test`，T11–T14，覆盖 B10 / B11 / B12 / B14 电脑操控）
- `04-ui-settings-and-cards.spec.mjs`（Playwright，T15–T18，覆盖 B01 UI / B03 UI / B04 UI / B07 UI / B15）

## 运行命令

```bash
# 列出全部 18 条验收用例
bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --list
R358_BROWSER=webkit bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --list

# 运行完整套件（14 API + 4 UI）
bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh

# 仅运行后端 API / WS / CLI / MCP 用例
bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --api-only

# 仅运行 Playwright UI 用例
bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --ui-only
R358_BROWSER=webkit bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --ui-only

# 按编号或关键词过滤
bash tests/acceptance/r358-perm-notimeout-and-subagent-default/run.sh --filter T12
```
