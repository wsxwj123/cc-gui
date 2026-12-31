# r385-ui-quickfix-4 验收测试套件

纯黑盒（浏览器页面观测 + 页面侧 HTTP 拦截），端口硬隔离 `6890–6899`，隔离家目录启动真实后端与真实前端构建产物。

- T01 [G1]：自动化任务表单点「选择目录」选中目录后不崩溃，目标工作区显示所选路径。
- T02 [G1]：点「选择目录」后取消不崩溃，目标工作区保持原值。
- T03 [F1]：收起态「待办」胶囊与「显示任务清单」小条无边框、透明底、无投影；展开后的任务清单面板仍为不透明实底。
- T04 [B3]：回复进行中不出现「并入」「入队」按钮（无 composer-busy-* / data-busy-action），停止按钮仍在。
- T05 [E1]：分屏后每个窗格都显示消息正文宽度拖动手柄且可拖动改变正文列宽。
- T06 [H1]：开启「仅看已归档」后视图菜单按钮不显示筛选数量角标（sidebar-filter-count 不存在），筛选仍生效。

## 运行

```bash
bash tests/acceptance/r385-ui-quickfix-4/run.sh
bash tests/acceptance/r385-ui-quickfix-4/run.sh --filter 'T01'
R385_BROWSER=webkit bash tests/acceptance/r385-ui-quickfix-4/run.sh
```

首次运行或改过前端源码后加 `R385_FORCE_BUILD=1` 重建 `client/dist`。输出写到主仓 `.devflow/pw-results-r385/`。
