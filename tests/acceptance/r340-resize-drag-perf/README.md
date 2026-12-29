# r340-resize-drag-perf 验收测试套件

验证面板拖拽流畅性根治（方案 1）：
- 拖拽期常规内置主题不每步同步改写全局 `data-cgui-resize-live` CSSStyleSheet、`--cgui-pane-w` 不在拖拽期每步触发二次全树样式重算；
- 历史长会话非流式消息块启用 `content-visibility: auto` 跳过屏外重排；
- 打开重型右侧面板（产物 / 终端）与首页用量图拖拽期不引发卡顿，松手一次性同步；
- 相邻回归：左/右面板宽度持久化、Esc 取消恢复、双击右栏复位与 0 `pageerror`。

## 运行命令

```bash
bash tests/acceptance/r340-resize-drag-perf/run.sh
R340_BROWSER=webkit bash tests/acceptance/r340-resize-drag-perf/run.sh
```
