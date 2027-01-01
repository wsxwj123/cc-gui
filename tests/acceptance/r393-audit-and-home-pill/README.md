# r393-audit-and-home-pill 验收套件

黑盒契约验收 `BUG-01` ~ `BUG-12`（`r384`–`r392` 审查问题与首页窄宽/分屏文件夹选择器胶囊留白修复）：

- `B02-1` / `B02-2`：流式 Markdown 分片全文坐标偏移透传（代码块 `dockKey` 与块评论 `md-block-id` 稳定不碰撞）。
- `B03-1` ~ `B03-4`：`splitStableStreamBlocks` CommonMark §4.5 围栏识别、1–3 空格松散列表续行与流式 `blocks.length` 单调不减。
- `B04-1` ~ `B04-3`：`applyChatContentWidth` / `applyScopedChatContentWidth` 支持 `'important'` 优先级透传与非法入参防御。
- `B07-1` / `B07-2`：首页 `<380px` / `>=380px` / `>=560px` 工具栏不折行、文件夹胶囊 `flex: 0 1 auto` + `width: auto` 紧贴名称不留空白。
- `B09-1` ~ `B09-3`：快捷键搜索对符号键（`/`、`,`、`\`）与 `cmd`/`ctrl`/`⌘` 组合写法归一检索且不破坏连字符词。
- `B11-1` / `B11-2`：`streamStatus.js` `workGroupTurnAliases` 400 组 LRU 淘汰上限与 `settleLiveWorkGroupBucket` 结算清理。

## 运行

```bash
node --test tests/acceptance/r393-audit-and-home-pill/01-r393-contracts.test.mjs
```
