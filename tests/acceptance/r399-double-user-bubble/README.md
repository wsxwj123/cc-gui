# r399-double-user-bubble 验收测试

黑盒复现与相邻回归测试（3 条复现 + 2 条回归）：

- `T01`（复现，修复前必 FAIL）：`client/src/utils/userEcho.js` 的 `dropStaleUserEchoes` 在落盘用户消息处于历史末尾（AI 尚未输出正文或调用命令、历史无后续 `turn`）时，无论通过 `messageUuid` 一等主键（含文本空白/命令/附件差异与跨端时钟偏移）或无 `messageUuid` 同文本/归一化文本兜底，均须立即隐藏重复本地气泡。
- `T02`（复现，修复前必 FAIL）：多条同文本并发本地气泡（一条 `messageUuid` 已落盘于历史末条、另一条不同 `messageUuid` 尚未落盘）须精准剔除已落盘项并保留未落盘项；且历史中 `steered: true` 的并入消息不得误消普通主提问本地气泡。
- `T03`（相邻回归，修复前必 PASS）：历史已推进残留去重、不同文本保留、间隔 > 1500ms 同文本二次连发保留、`btw` / `denial` 非用户条目原样保留。
- `T04`（相邻回归，修复前必 PASS）：`/compact` 与 `/clear` 控制命令气泡零提前容差结清与不误删（沿用 `r396` 契约）。
- `T05`（端到端浏览器复现，修复前必 FAIL）：真实浏览器隔离会话发送新消息后、AI 尚未输出正文或调用命令前，落盘历史已出现该末条用户消息时，经同会话重选及切走再切回均须始终只渲染 1 个用户消息气泡；AI 回复落盘后仍为 1 个且回复正常可见。

## 运行命令

```bash
node --test tests/acceptance/r399-double-user-bubble/01-r399-double-user-bubble.test.mjs
npx playwright test -c tests/acceptance/r399-double-user-bubble/playwright.config.mjs
```
