# r368-preview-reveal-path 验收测试套件

覆盖 `P1-PREVIEW-REVEAL-01`（任意文件预览统一补齐「打开所在路径」按钮，复用 `POST /api/files/reveal`，覆盖文件浏览器、内联媒体卡片、全屏图片灯箱、产物停靠预览及公网受限 Fail-Closed 隐藏）。

## 运行方式

```bash
# 仅列出用例
bash tests/acceptance/r368-preview-reveal-path/run.sh --list

# Chromium 验收
bash tests/acceptance/r368-preview-reveal-path/run.sh

# WebKit 验收
R368_BROWSER=webkit bash tests/acceptance/r368-preview-reveal-path/run.sh
```

端口硬隔离：独占 `6890–6899`（硬拒绝 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。
