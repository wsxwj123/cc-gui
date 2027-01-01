# r395-win-chrome-and-denial-anchor 验收测试

仅依赖 Node 18 标准库（`node:test`、`node:assert/strict`、`node:fs`、`node:path`、`node:url`），按公开接口与契约验证 `B01`～`B06`，不导入含 `express` 或 JSX 的模块。

## 运行命令

```bash
node --test tests/acceptance/r395-win-chrome-and-denial-anchor/01-r395-contracts.test.mjs
```
