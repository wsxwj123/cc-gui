# r370-unified-select 黑盒验收测试

覆盖 `.devflow/r370-unified-select-接口.md`（Part B）全部 19 项行为，共 20 条 Playwright 黑盒用例（T01–T20）。

## 运行方式

```bash
# 列出用例
bash tests/acceptance/r370-unified-select/run.sh --list

# Chromium 运行全部用例
bash tests/acceptance/r370-unified-select/run.sh

# WebKit 或双引擎运行
BROWSER_PROJECT=webkit bash tests/acceptance/r370-unified-select/run.sh
BROWSER_PROJECT=both bash tests/acceptance/r370-unified-select/run.sh

# 过滤单条用例
bash tests/acceptance/r370-unified-select/run.sh --filter T01
```

## 隔离与安全约束

- 独占端口段：`6730–6739`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`。
- 独立临时 `HOME` 与临时工作区，收尾按 PID 文件精准清理子进程。
- 测试产物输出至主仓 `.devflow/pw-results-r370/test-output`（可通过 `R370_PW_OUTPUT_DIR` 覆盖）。
- 历史验收文件通过共享 `tests/acceptance/ui-select-helper.mjs` 统一按 ARIA `role="combobox"` / `aria-controls` / `role="listbox"` / `role="option"` 定位与选值，且兼容转义 Windows 路径值。

## 用例覆盖映射

| 用例 | 对应契约 | 校验核心 |
|---|---|---|
| T01 | B01 | 全站主界面、设置中心、面板、弹窗与权限卡零原生 `<select>` |
| T02 | B02 | 展开浮层完全不透明实底、1px 边框、圆角、阴影、字号 ≥ 12px、浅/暗主题可读对比度 |
| T03 | B03 | 单行截断不撑破窄布局、展开箭头 180° 旋转、选中态高亮与勾选图标、悬停不抢键盘高亮 |
| T04 | B04 | 不被父容器裁剪、空间不足自动向上翻转、缩放档位贴合、靠右窄触发框展宽并向内夹紧 |
| T05 | B05 | 滚内部不关、滚外层实时贴合、滚出可见区自动关闭、窗口缩放实时同步 |
| T06 | B06 | 分组标题不可选与 `role="group"` 语义、占位/空值显示与复位清空 |
| T07 | B07 | 动作型下拉（内置模板等）选后复位至提示态并支持连续复用 |
| T08 | B08 | 单选项禁用态不可选且跳过导航、历史禁用项回显名称、不在列表历史值（含 `'0'`）原样回显、空态安全 |
| T09 | B09 | 整控件禁用与只读/受限态防护，展开态动态切入只读自动关闭且不抢焦点 |
| T10 | B10 | 嵌套与分离 `<label>` 点击切换展开/收起不闪烁重开、鼠标点开后键盘即刻生效 |
| T11 | B11 | 键盘导航：展开、首末停住、Home/End 跳过禁用项并滚动可见、Enter/Space 确认、长按不穿透、Tab 顺移 |
| T12 | B12 | 动态选项下拉展开按需刷新且不发冗余请求，刷新后高亮不越界 |
| T13 | B13 | 展开态字符快搜、同字符循环、多字符连续、超时/方向键清缓冲、空格匹配含空格选项名 |
| T14 | B14 | IME 组字期间（`isComposing`/`keyCode=229`）Enter/Escape 不误触展开、确认或关闭 |
| T15 | B15 | 设置/弹窗/「更多」菜单/权限卡单层 Esc 退场（含长按）、权限卡二段 Esc、Enter 不误提交/批准 |
| T16 | B16 | 点击外部空白/控件（鼠标/触屏）关闭并保留新目标焦点；「更多」菜单内点选不早关外层浮层 |
| T17 | B17 | 选值触发二次确认弹窗（`xs-inbound-confirm`）前先收起下拉、确认框置顶、取消保持原值 |
| T18 | B18 | 完整 ARIA 语义：combobox/listbox/option/group、expanded/controls/activedescendant/selected/disabled |
| T19 | B19 | 常规与紧凑尺寸区分、窄屏/移动端不挤压错位、选定同值不重触发副作用 |
| T20 | B01/B18/B19 | 共享 `ui-select-helper.mjs` 对含 `\`/`"` Windows 路径值与零残留收起校验 |
