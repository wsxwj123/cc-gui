# r390-hotkeys-expand 验收套件

黑盒验收「设置 → 快捷键」扩充与三条新默认快捷键：

- 快捷键页改为 5 组以上（全局与导航 / 分屏与窗格 / 对话与输入 / 右侧画布与设置 / 预览与权限），条目 ≥30 行（`[data-testid="shortcut-row"]`，分组标题 `[data-testid="shortcut-group-title"]`），补齐漏记的真实快捷键，并含三条新键条目：聚焦输入框 ⇧⌘H、开关左侧栏 ⌘B、聚焦侧栏搜索 ⌘K。
- 搜索框 `[data-testid="shortcuts-search-input"]`：按动作名/按键字符串过滤（`⌘K` 与 `cmd+k`/`ctrl+k` 均可）、大小写不敏感、无匹配时 `[data-testid="shortcuts-empty"]` 可见且无条目、清空恢复全部。
- 「全局截图」行显示 `/api/prefs/hotkey` 当前值的平台键帽，并注明可在「通知」页修改。
- 三条新键实际生效；设置面板打开期间与 `.xterm` 内不触发；⌘, / ⌘/ / ⌘\ / Esc 及输入框打字不回归。

## 运行

```bash
bash tests/acceptance/r390-hotkeys-expand/run.sh                 # Chromium（默认）
bash tests/acceptance/r390-hotkeys-expand/run.sh --filter T03
R390_BROWSER=webkit bash tests/acceptance/r390-hotkeys-expand/run.sh
R390_FORCE_BUILD=1 bash tests/acceptance/r390-hotkeys-expand/run.sh
```

端口段 6980–6989，隔离 HOME 与临时目录，退出按 PID 文件精确回收。夹具复用 r385 套件的隔离后端（`helpers/harness.mjs`）。
