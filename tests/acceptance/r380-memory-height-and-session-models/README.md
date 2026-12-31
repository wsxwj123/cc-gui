# r380-memory-height-and-session-models 验收测试套件

覆盖：
1. 设置中心「会话与记忆（CLAUDE.md / 自动记忆 / 提示词库）」与「自定义 Agent」卡片高度塌陷修复（编辑区撑满、保存栏贴底、消灭保存按钮下方空白）；
2. 分屏多会话各自绑定不同 Provider 后，各窗格模型选择器独立读取所绑定 Provider 的候选模型列表、选定模型不被全局白名单误杀回退、且发送请求体携带本会话所选模型，互不串扰。

## 运行方式

```bash
bash tests/acceptance/r380-memory-height-and-session-models/run.sh --list
bash tests/acceptance/r380-memory-height-and-session-models/run.sh
R380_BROWSER=webkit bash tests/acceptance/r380-memory-height-and-session-models/run.sh
```

端口硬隔离：独占 `6830–6839`。
