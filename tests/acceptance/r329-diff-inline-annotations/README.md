# r329-diff-inline-annotations 验收套件

验证审查 / Diff 视图行内框选代码行添加批注与一键汇总回填到聊天输入框：

- `T01`：在文件审查面板展开 diff、点击与 Shift+点击框选多行代码并输入批注（Enter 保存），汇总栏显示计数，点击「回填到输入框」后聊天输入框自动填入包含文件路径、行范围、代码片段与批注内容的文本。
- `T02`：支持多条批注与删除单条批注、输入法组字期间 Enter（`keyCode: 229`）不误提交、Esc 取消不新增批注，回填仅包含保留的批注。
- `T03`：跨会话批注隔离（切换至会话 B 不串出会话 A 批注，切回仍在）与「清空批注」归零。
- `T04`：相邻回归——文件审查面板原有的「标记为已审查」「完成审查」「刷新」及 diff 内容展示不受影响。

## 运行方式

```bash
bash tests/acceptance/r329-diff-inline-annotations/run.sh
R329_BROWSER=webkit bash tests/acceptance/r329-diff-inline-annotations/run.sh
```
