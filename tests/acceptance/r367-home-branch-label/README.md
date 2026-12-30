# r367-home-branch-label 验收测试套件

覆盖 `P1-HOME-BRANCH-LABEL-01`（首页底部运行模式胶囊由「本地直改」改为动态显示当前 Git 分支名，含超长分支截断、分离 HEAD 回退、独立分支切换零位移及非 Git / Worktree 相邻回归）。

## 运行方式

```bash
# 仅列出用例
bash tests/acceptance/r367-home-branch-label/run.sh --list

# Chromium 验收
bash tests/acceptance/r367-home-branch-label/run.sh

# WebKit 验收
R367_BROWSER=webkit bash tests/acceptance/r367-home-branch-label/run.sh
```

端口硬隔离：独占 `6880–6889`（硬拒绝 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。
