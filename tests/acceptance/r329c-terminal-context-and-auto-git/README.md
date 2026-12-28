# r329c-terminal-context-and-auto-git 验收测试

覆盖两项功能：
1. 内置终端面板「注入上下文」按钮（优先选中输出、无选区取最近终端缓冲、ANSI 剥离与凭据脱敏、自适应围栏、活动会话精准回填、无输出内联提示）；
2. 添加工作区路径弹窗「同时初始化 Git 仓库」勾选策略（新建不存在目录与已有空目录默认勾选，已有非空目录与已有 Git 仓库默认不勾选且绝不动原目录）及后端 `GET /api/projects/probe-dir` + `PUT /api/settings` `_initGit` 契约。

运行方式：
```bash
bash tests/acceptance/r329c-terminal-context-and-auto-git/run.sh
```
