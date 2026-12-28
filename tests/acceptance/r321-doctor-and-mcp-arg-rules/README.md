# r321-doctor-and-mcp-arg-rules 黑盒验收测试套件

本套件覆盖 `r321-doctor-and-mcp-arg-rules` 的本地只读诊断、CLI 健康与连通性诊断（`claude doctor`）、MCP 参数级 `deny` / `ask` 规则校验与原子持久化、运行时权限裁决一致性以及前端页面端到端交互，共 **22 条**黑盒用例（`T01–T19` 接口/运行时 + `T20–T22` 前端 UI）。

- 独占临时测试端口段：`6771–6799`（动态探测，严禁触碰 `6677` / `6689` / `6710` / `8788` / `8789` / `8798` / `8799`）。
- 全程使用临时 `HOME`、临时工作区与受控假 `claude` CLI，绝不读写用户真实 `~/.claude` 或发起外网请求。

## 运行命令

### 1. HTTP 契约、安全反向、并发与运行时权限（`node --test`，19 条）

```bash
node --test tests/acceptance/r321-doctor-and-mcp-arg-rules/api-diagnostics-and-rules.test.mjs
```

### 2. 前端页面端到端测试（Playwright，3 条）

先在工作树构建前端静态产物，再运行 Playwright（产物输出到主仓 `.devflow/pw-results-r321`）：

```bash
(cd client && npx vite build) && npx playwright test -c tests/acceptance/r321-doctor-and-mcp-arg-rules/playwright.config.mjs
```
