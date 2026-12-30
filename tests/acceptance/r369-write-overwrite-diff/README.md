# r369-write-overwrite-diff 验收测试套件

覆盖 `P1-DIFF-WRITE-01`（`Write` 工具覆写已有文件时，经 `GET /api/sessions/:sessionId/file-changes` 返回真实增删 Diff 而非整文件全绿新增）。

## 运行方式

```bash
bash tests/acceptance/r369-write-overwrite-diff/run.sh
```

端口硬隔离：独占 `6850–6859`（硬拒绝 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。
