# r320-chat-async-fs 验收测试

验证 `server/routes/chat.js` 主链路（`POST /api/chat`、`POST /api/chat/btw`、`GET /api/context/:sessionId`）与 `server/utils/safe-path.js` 对工作区目录的文件系统校验均改为异步限时处理，网络盘卡死时在超时后按目录不可用返回且不阻塞事件循环，同时保持既有错误码、归属匹配与兼容键契约零回归。

## 运行命令

```bash
node --test tests/acceptance/r320-chat-async-fs/async-fs.test.mjs
```
