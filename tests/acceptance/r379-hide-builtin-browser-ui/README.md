# r379-hide-builtin-browser-ui 验收测试套件

覆盖隐藏内置浏览器前端 UI 入口（Feature Flag 关闭态）：
- T01：左栏常驻 / 更多 / 自定义 / 收起态菜单及历史 `localStorage` 残留均不展示或唤起内置浏览器；
- T02：设置中心收敛为 6 组 17 项，无「浏览器」选项卡、无浏览器搜索项、常规页无链接打开方式选择器，`tab: 'browser'` 回退常规页；
- T03：消息内点击 `https://example.com`（含历史 `'builtin'` / `'ask'` 偏好）直接调用 `/api/open-url` 外开，不弹二选一气泡也不拉起内置浏览器；
- T04：派发 `cgui:open-in-browser` / `cgui:open-panel (browser)` 不打开内置浏览器画布，且本地 HTML 预览不显示「在浏览器中打开」按钮；
- T05：相邻回归——本地 HTML 文件沙箱预览（iframe 渲染、预览/代码切换、「打开所在路径」按钮）以及其余常用画布（文件/自动化）与「电脑操控」设置均正常工作。

## 运行方式

```bash
# 仅列出用例
bash tests/acceptance/r379-hide-builtin-browser-ui/run.sh --list

# Chromium 验收
bash tests/acceptance/r379-hide-builtin-browser-ui/run.sh

# WebKit 验收
R379_BROWSER=webkit bash tests/acceptance/r379-hide-builtin-browser-ui/run.sh
```

端口硬隔离：独占 `6820–6829`（硬拒绝 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。
