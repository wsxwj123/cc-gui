# r381-provider-in-model-picker 验收测试套件

覆盖将单会话服务商切换迁入输入框左下角复合模型选择卡片（服务商 → 模型 → 思考强度三行原地下钻），并移除窗格顶栏独立服务商下拉按钮：
- T01：窗格顶栏/分屏标题栏不再显示独立 `session-provider-trigger`；左下角模型卡片顶层包含「服务商 → 模型 → 思考强度」三行，默认显示「跟随全局」，键盘方向键可循环切换；
- T02：分屏下仅窗格乙在左下角卡片中选择 `R381ProviderBeta`，自动切换进 `model-submenu` 并展示 Beta 候选模型；左下角触发按钮显示独立服务商标识；不写全局 `settings.json`，不串染窗格甲；
- T03：窗格乙选中 `beta-model-y` 后发送请求体精确携带 `beta-model-y`；再切回「跟随全局」后模型列表恢复 Alpha 且独立标识消失；
- T04：会话挂载后仍自动水合绑定状态，绑定存储损坏 / 摘要密钥损坏时顶部告警条仍正常工作；
- T05：非本机 / 公网受限态或生成中禁用「服务商」行，零 `GET/PUT /api/sessions/:sid/provider` 越权请求，全页零原生 `<select>`。

## 运行方式

```bash
bash tests/acceptance/r381-provider-in-model-picker/run.sh --list
bash tests/acceptance/r381-provider-in-model-picker/run.sh
R381_BROWSER=webkit bash tests/acceptance/r381-provider-in-model-picker/run.sh
```

端口硬隔离：独占 `6850–6859`。
