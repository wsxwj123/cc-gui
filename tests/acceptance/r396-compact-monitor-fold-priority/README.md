# r396-compact-monitor-fold-priority 验收测试

黑盒契约验收（依据 `.devflow/r396-compact-monitor-fold-priority-接口.md`，Node 18 原生 `node:test`，零第三方依赖）：

- `T01` ~ `T04`（**BUG-01**）：`client/src/utils/userEcho.js` 的 `isControlUserBubbleSettled`、`dropStaleUserEchoes`、`hasSettledRoundCompact`、`dropSettledControlUserBubbles` 覆盖 `/compact`（含带参）结清、旧分隔线严格零容差防误删、`_live` 分隔线忽略、`/clear` 非并入后继结清、`ownerKeys` 归属隔离与原引用保持。
- `T05` ~ `T09`（**FEAT-02**）：`client/src/utils/bgTaskState.js` 的 `bgTaskStatusLabel`、`client/src/utils/sessionMonitorState.js` 的 `collectLiveBgTaskIds` / `isBgTaskActive` / `isSideBranchActive` / `formatMonitorBadgeCount` / `partitionMonitorItems`，以及 `ChatInput.jsx` 与 `SessionMonitorDrawer.jsx` 公开 DOM 契约。
- `T10` ~ `T13`（**BUG-03**）：`client/src/utils/streamStatus.js` 的 `shouldSettleWorkGroupsOnStreamEnd` 与 `collectRoundTurnUuidsForSettle`，以及 `TurnBubble.jsx` 导出 `TurnActiveContext`、`SubagentView.jsx` 调用 `settleLiveWorkGroupBucket` 契约。
- `T14` ~ `T18`（**FEAT-04**）：`client/src/utils/priorityLayout.js` 的冻结优先级常量、`estimateTextWidthPx`、`computePriorityLayout`（严格低优到高优退化、仅全退化后截断 P1、迟滞防抖、非法宽度降级与原型键污染免疫）及 `buildHomeComposerPriorityAttrs`（`data-prio-*`，零 `data-cgui-*`）。
- `T19` ~ `T20`（**相邻回归**）：既有 `userEcho.dropStaleUserEchoes` 普通消息防误删与同文本去重、`sessionMonitorState` 三分组状态机 2/3 参数兼容、`0 -> 1` 自展、手动折叠记忆与引用相等性。
- `T21`（**BUG-05**）：`client/src/utils/streamStatus.js` 的 `resolveWorkGroupDefaultOpen`（排队/转后台 `hasMoved` 不自动展开折叠条）及 `TurnBubble.jsx` 调用与移除 `hasMovedCommand` 契约。
- `T22` ~ `T23`（**SEC-06**）：`client/src/utils/localNotice.js` 的 `anchorTurnDenials` / `placeAnchoredDenials` 跨会话 `ownerKeys` fail-closed 隔离，及 `App.jsx` 的 `denialPlacement` 改传 `visibleChat` 契约。

## 运行命令

```bash
node --test tests/acceptance/r396-compact-monitor-fold-priority/01-r396-contracts.test.mjs
```
