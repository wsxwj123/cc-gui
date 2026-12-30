# r359-agent-msg-sidebar-skin 纯黑盒验收套件

覆盖 `r359`（轻档 · 1 条 P0 + 3 条高感知 P1）：
- `T01 [P0-AGENT-MSG-01]`：`<agent-message from="...">`（含普通 user 与 queued_command 折叠两种落盘形态）按轻量系统回报横幅呈现，不伪装右对齐用户气泡、不打「已并入」标；人工消息不受误伤
- `T02 [P1-PROVIDER-DROPDOWN-01]`：顶栏 Provider 下拉精简（去除「N 模型」与「自定义」冗余标签，保留完整名称 + 兼容接口 + 编辑按钮）
- `T03 [P1-PINNED-DEDUPE-01]`：侧栏已置顶单会话仅在「置顶」区展示、在原项目文件夹不再重复出现，取消置顶后自动恢复回原项目文件夹
- `T04 [P1-SKIN-BATCH-01]`：皮肤批量导入（`multiple` 多选混合成功/失败串行上传汇总 + 拖拽批量上传）

端口硬隔离：独占 `6871–6879`。

## 运行命令

```bash
R359_BROWSER=all bash tests/acceptance/r359-agent-msg-sidebar-skin/run.sh
```
