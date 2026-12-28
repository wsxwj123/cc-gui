# r319-session-conflict-notice 验收测试

验证多宿主并发打开同一会话的冲突提醒（WS `session-focus` / `session-peers` 计数同步 + 外部写入判定）以及切换 Provider / 账号后续接旧会话提醒（`GET /api/provider` 非敏感 `providerFp` + 跨 Provider/账号不匹配检测与忽略逻辑），并确保既有 WS 与 Provider 接口契约零回归。

## 运行命令

```bash
node --test tests/acceptance/r319-session-conflict-notice/conflict-notice.test.mjs
```
