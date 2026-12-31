# r384-empty-notice-wrap-archive-buttons 验收测试套件

纯黑盒（浏览器页面观测 + 页面侧 HTTP 接口拦截），端口硬隔离 `6870–6879`，隔离家目录启动真实后端与真实前端构建产物。

覆盖：
- T01 [行为 1]：一条流的回复连接在首个内容到达前被掐断（自动重连）时，对话区不得出现「provider 没有返回任何内容」提示；重连后正文照常显示。
- T02 [行为 2]：连接被另一连接接管（`detached`）且此前未收到任何内容时，不得出现该提示。
- T03 [行为 3·回归]：正常结束（收到 `done`）且没有任何输出的回合，仍显示该提示（原文含两类常见原因）。
- T04 [行为 4]：1440×900 分屏后，窗格内正文的长行内代码在窗格宽度内折行：消息区无横向溢出，行内代码右缘不越过窗格右边界。
- T05 [行为 5·回归]：分屏后围栏代码块超长行保持块内横向滚动、不折行，容器不撑破窗格。
- T06 [行为 6/7]：侧栏工作区分组下不再出现「已归档 (N)」「返回活跃会话」按钮；顶栏视图菜单的「仅看已归档」仍可切换归档视图。

## 运行

```bash
bash tests/acceptance/r384-empty-notice-wrap-archive-buttons/run.sh
bash tests/acceptance/r384-empty-notice-wrap-archive-buttons/run.sh --filter 'T01'
R384_BROWSER=webkit bash tests/acceptance/r384-empty-notice-wrap-archive-buttons/run.sh
```

首次运行或改过前端源码后加 `R384_FORCE_BUILD=1` 重建 `client/dist`。运行产物写到主仓 `.devflow/pw-results-r384/`。

## 修前预期

- T01、T02、T04、T06 断言失败（复现缺陷）；T03、T05 通过（相邻回归）。
