# r389-sidebranch-header-more 验收套件

黑盒验收：
1. 支线会话（正式支线与草稿支线）顶部控制条把「完整工具/仅对话」「完成后通知主会话」「总结带回主输入框」「升格为独立主会话」「关闭分屏」「定位来源」等全部收进「更多」菜单（`data-testid="side-branch-more-btn"` → `data-testid="side-branch-more-menu"`，`role="menu"`）；条上只留支线标识、来源单行文案、「更多」以及创建中/摘要中「取消」。
2. 删除「展开继承历史」按钮及展开展示：无 `side-branch-toggle-inherited`、无 `side-branch-inherit-boundary`、折叠空态不再出现「展开继承历史」字样，继承历史默认且始终折叠，仍显示继承轮数与父会话名；定位来源仍可用（从「更多」菜单点击）。

## 运行

```bash
bash tests/acceptance/r389-sidebranch-header-more/run.sh                 # Chromium（默认）
bash tests/acceptance/r389-sidebranch-header-more/run.sh --filter T02    # 单条
R389_BROWSER=webkit bash tests/acceptance/r389-sidebranch-header-more/run.sh
R389_FORCE_BUILD=1 bash tests/acceptance/r389-sidebranch-header-more/run.sh  # 重建 client/dist
```

端口段 6970–6979，隔离 HOME 与临时目录，退出按 PID 文件精确回收。夹具复用 r365 支线套件的隔离后端 + 假命令行 `fake-claude-perm.mjs`，通过 `POST /api/side-branches` 创建正式支线，通过「从此开支线」按钮创建草稿支线。

## 用例

| 用例 | 行为 | 覆盖 |
|---|---|---|
| T01 | 行为 1、7、8 | 正式支线控制条只留标识/继承摘要/「更多」，原常驻按钮不再直接显示；展开继承历史按钮与分界线不存在 |
| T02 | 行为 2、3、4 | 「更多」菜单项齐全；工具模式与通知开关可点且翻转、点击后菜单收起；Esc 与点击菜单外收起 |
| T03 | 行为 3 | 分屏支线：「更多」菜单内「定位来源」高亮母会话对应轮次；菜单内「关闭分屏」关闭支线分屏回到单窗格 |
| T04 | 行为 5 | 草稿支线控制条同样收进「更多」，菜单内「定位来源」可定位高亮；无展开继承历史入口 |
| T05 | 行为 8、9 | 超长支线继承历史始终折叠、无分界无按钮、空态不再提示展开、仍显示继承轮数、继承消息正文不显示、菜单内无继承历史入口 |
