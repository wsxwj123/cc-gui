# r325b-html-replica-ui-and-settings 纯黑盒验收测试套件

面向 `r325b-html-replica-ui-and-settings`（静态 HTML 质感复刻、双纵列通顶融合顶栏、高频交互精修、26 套配色与 11 套经典配色恢复、统一软件更新毛玻璃浮层、设置面板 7 选项卡重构）的纯黑盒 Playwright 端到端验收测试套件。严格依据 `.devflow/r325b-html-replica-ui-and-settings-接口.md`（覆盖 `B01–B26`，共 22 条测试），仅通过公开 UI、DOM/ARIA 锚点、`getComputedStyle`、公开 HTTP 接口与 `localStorage` 持久化契约观测，不导入任何项目源码，不 mock 内部层。

## 套件文件与用例映射（T01–T22 ↔ B01–B26）

| 文件 | 用例编号 | 覆盖契约 |
| :--- | :--- | :--- |
| `r325b-shell-chrome.spec.mjs` | `T01–T05` | `B01–B05`：双纵列通顶等高、单窗格融合顶栏与 SubagentView 覆层/多分屏 32px 窗格头、收起左栏释放 44px 轨与顶栏左端 5 控件（14 面板工具下拉/键盘导航/独立设置/紧凑更新/GuideTour）、macOS Overlay 安全区切换与拖动区、单线可拖分隔条 0 DOM 变异 |
| `r325b-visual-polish.spec.mjs` | `T06–T10` | `B06–B12`, `B15`, `B17`：默认浅/深画布侧栏色与对比度、无边框柔和灰选中会话块、16px/8px 圆角与玻璃拟态正交、跨平台抗锯齿隔离、监控折叠按钮去装饰小图标、用量行去模型名、项目文件夹名常规字重 400、AI 皮肤提示词双通顶与新建按钮规范、全域非代码文本跟随外观字体切换 |
| `r325b-sidebar-chat-ux.spec.mjs` | `T11–T14` | `B13`, `B14`, `B16`：会话行 hover 快捷归档/删除（`pointerEvents:none`、不冒泡、确认删除+5s 撤销、多选隐藏、移动端 `⋮` 常显零重叠）、子代理面包屑双路径（独立会话 + `SubagentView` 覆层、重命名同步、XSS 与原型键安全）、单窗格列宽与拖柄自适应左右面板（`containerType:normal`、收敛不篡改存储、`TurnScrubber` 避让、窄屏隐藏拖柄） |
| `r325b-themes-contrast.spec.mjs` | `T15–T17` | `B18–B19`：全部 26 套主题精确顺序与展示名、11 套经典配色切换与持久化、非法 `cgui-theme-family` 回退 `default`、52 变体与 5 套深色经典亮强调色主按钮对比度 >=4.5:1、更新三态按钮对比度 >=4.5:1 |
| `r325b-updater-settings.spec.mjs` | `T18–T22` | `B20–B26`：展开/收起态更新按钮宽度防抖动与双向毛玻璃浮层、焦点/IME/确认框 Esc 栈、移动端居中 Portal 单实例、CLI 仅留原生/npm 双按钮与存量冲突复位/失败显式报错、全路径统一唤起与聚焦、设置 7 选项卡与常规/会话分组精确归属、废弃 tab 回退常规、设置搜索跨页定位与 `genui` 持久化、远程页与移动端 390×844 零溢出 |

> 说明：`B05` 中涉及 macOS 原生打包 `.app` 的三枚系统红黄绿灯真实窗口几何坐标（`78pt` 安全区、`Y=22.0pt ± 1.0pt`、原生全屏连续进出）需在打包后的真机 `.app` 环境复核；本套件 `T04` 覆盖所有 WebView 可观测的 `data-cgui-mac-overlay="1"` 安全区、拖动区与 4 档字号锁定行为。

## 隔离与运行方式

- 端口段：`6711–6739` 自动探测空闲端口，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
- 临时运行时：`/private/var/tmp/cgui-r325b-runtime-$$`（独立 `HOME`、工作区与 `PIDFILE`，`EXIT/INT/TERM` trap 精准回收）。
- Playwright 输出：`$MAIN_REPO/.devflow/pw-results-r325b/test-output`，不在 `tests/acceptance/` 留临时产物。

```bash
# 列出全部用例（不启动后端）
bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh --list

# 默认 Chromium 全量运行
bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh

# 按用例名筛选运行
bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh --filter "T01|T15"

# 切换 WebKit 内核运行
R325B_BROWSER=webkit bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh

# 强制重建前端产物后运行
R325B_FORCE_BUILD=1 bash tests/acceptance/r325b-html-replica-ui-and-settings/run.sh
```
