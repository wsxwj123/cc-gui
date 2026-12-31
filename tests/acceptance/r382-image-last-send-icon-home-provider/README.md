# r382-image-last-send-icon-home-provider 验收测试套件

覆盖：
- T01：生图面板自动记忆并选用上一轮生图（及历史最近一条任务）的 Provider，不再每次默认选第一个；
- T02：首页（`< 560px` 中窄态）与会话分屏（`<= 540px` 窄窗格态）发送按钮隐藏文字仅保留图标，不挤压裁切、零溢出；
- T03：首页新建会话可打开模型卡片「服务商」行单独指定 Provider，选完自动切入对应模型列表；发送首条消息时先完成草稿级 `PUT /api/sessions/:draftId/provider` 再发出 `POST /api/chat` 携带目标模型，不改全局 `settings.json`；
- T04：首页绑定独立服务商失败时拦截首条发送并给出错误提示，不静默回退到全局服务商误发；
- T05：相邻回归——非本机公网受限态仍禁用首页「服务商」行且零越权请求；生图记忆 ID 已不存在时安全回退至列表首项。

## 运行方式

```bash
bash tests/acceptance/r382-image-last-send-icon-home-provider/run.sh --list
bash tests/acceptance/r382-image-last-send-icon-home-provider/run.sh
R382_BROWSER=webkit bash tests/acceptance/r382-image-last-send-icon-home-provider/run.sh
```

端口硬隔离：独占 `6860–6869`。
