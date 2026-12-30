# r355-ui-split-and-preview-polish 验收测试

覆盖 `r355` 全部 14 项前端与交互精准修复（`R355-01`–`R355-14`）及相邻回归，纯黑盒双引擎（Chromium / WebKit）隔离运行，独占端口段 `6841–6859`（硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。

## 运行方式

```bash
# 仅列出用例
bash tests/acceptance/r355-ui-split-and-preview-polish/run.sh --list

# Chromium 全量运行
R355_BROWSER=chromium bash tests/acceptance/r355-ui-split-and-preview-polish/run.sh

# WebKit 全量运行
R355_BROWSER=webkit bash tests/acceptance/r355-ui-split-and-preview-polish/run.sh

# 单条筛选
bash tests/acceptance/r355-ui-split-and-preview-polish/run.sh --filter T01
```
