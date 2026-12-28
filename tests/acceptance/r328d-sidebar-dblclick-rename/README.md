# r328d-sidebar-dblclick-rename 验收套件

验证左侧会话列表双击会话标题直接内联重命名及相邻交互回归：

- `T01`：双击左侧会话标题进入内联输入框、修改并按 Enter 保存，刷新页面仍保留新标题。
- `T02`：双击进入编辑后修改草稿并按 Esc 取消，恢复原标题（不被 blur 误保存）；再次双击清空并按 Enter 恢复默认标题。
- `T03`：多选模式下双击会话行不进入重命名输入框，保持多选交互。
- `T04`：相邻回归——单击会话仍正常打开对话、行尾 `⋯` → 重命名仍生效、输入法组字期间 Enter（`keyCode: 229`）不误提交保存。

## 运行方式

```bash
bash tests/acceptance/r328d-sidebar-dblclick-rename/run.sh
R328D_BROWSER=webkit bash tests/acceptance/r328d-sidebar-dblclick-rename/run.sh
```
