# r351-ask-question-single-skip 黑盒验收测试套件

验证 `AskUserQuestion` 多题提问卡点击「跳过」时仅跳过当前单个问题、保留其他问题回答并可回头改答，以及全部跳过与单题跳过的兼容回归（覆盖 Chromium 与 WebKit）。

## 运行命令

```bash
# 仅列出全部用例
bash tests/acceptance/r351-ask-question-single-skip/run.sh --list

# 运行全部 5 条黑盒验收用例（Chromium）
bash tests/acceptance/r351-ask-question-single-skip/run.sh

# WebKit 内核验收
R351_BROWSER=webkit bash tests/acceptance/r351-ask-question-single-skip/run.sh
```

## 隔离约定
- 独占槽位 3 端口段 `6771–6799`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799` 及槽位 1/2 端口。
- 使用独立临时 `HOME` 并在退出时按 PIDFILE 清理全部子进程与临时目录。
- Playwright 产物输出至主仓 `.devflow/pw-results-r351/`。
