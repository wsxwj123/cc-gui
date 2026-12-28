# r322-crashlog-epipe-guard 验收测试

验证 `server/index.js` 与 `server/routes/client-log.js` 在 `stderr` 管道断流（`EPIPE`）及高频崩溃写入场景下不会陷入死循环写爆 `crash.log`，同时保持正常启动、正常错误日志记录、端口冲突退出码 1 与 `SIGTERM` 退出码 0 不回归。

## 运行命令

```bash
node --test tests/acceptance/r322-crashlog-epipe-guard/epipe-guard.test.mjs
```
