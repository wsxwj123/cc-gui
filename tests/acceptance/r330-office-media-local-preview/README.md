# r330-office-media-local-preview 黑盒验收测试套件

纯黑盒验收测试套件（共 28 条：API 18 条 `A01–A18` + Playwright Chromium UI 10 条 `U01–U10`），严格依据 `.devflow/r330-office-media-local-preview-接口.md`（R2 修订版）编写，不导入内部模块、不 mock 内部层、不向仓库提交二进制测试文件。

## 目录结构

- `run.sh`：一键隔离执行入口，支持 `--list`、`--filter <正则>`、`--api-only`、`--ui-only`。
  - 独占端口段：`6711–6739`（动态探测空闲端口，硬拒 `6677/6689/6710/8788/8789/8790/8798/8799`）。
  - 临时 `HOME`、夹具目录、Playwright `--output`、日志与 `PIDFILE` 全部落在 `/private/var/tmp/cgui-r330-*`（非 macOS 回落系统临时目录），退出时按记录 PID 清理彻底，`tests/acceptance/` 零残留。
- `fixtures.mjs`：纯 Node 内置模块（`node:zlib` / `node:crypto`）动态夹具生成器，运行时构造真实合法 `.docx`/`.xlsx`/PNG/JPG/GIF/WebP/BMP/WAV/MP4/WebM（含纯音轨 WebM）以及各类边界、损坏、加密、旧格式、宏伪装、ZIP 炸弹、ZIP64、XXE、穿越与 XSS 样本。
- `check-api.mjs`：18 条纯黑盒 HTTP API 验收用例（`A01–A18`）。
- `r330-office-media.spec.mjs`：10 条 Playwright Chromium 浏览器交互验收用例（`U01–U10`）。
- `playwright.config.mjs`：Playwright 独立配置（默认 Chromium，支持 `R330_BROWSER=webkit`）。

## 运行方式

```bash
# 仅列出全部 28 条用例（不启动服务）
bash tests/acceptance/r330-office-media-local-preview/run.sh --list

# 全量运行（API 18 条 + Playwright Chromium UI 10 条）
bash tests/acceptance/r330-office-media-local-preview/run.sh

# 仅运行 API 验收（不构建前端、不启浏览器）
bash tests/acceptance/r330-office-media-local-preview/run.sh --api-only

# 仅运行 Playwright UI 验收
bash tests/acceptance/r330-office-media-local-preview/run.sh --ui-only

# 按正则过滤指定用例（同时作用于 API 与 UI）
bash tests/acceptance/r330-office-media-local-preview/run.sh --filter "A01|A02|U01"

# 强制重建前端产物后运行
R330_FORCE_BUILD=1 bash tests/acceptance/r330-office-media-local-preview/run.sh
```

## 六类视角覆盖概览

| 视角 | 对应编号 |
|---|---|
| 既有接口与界面回归守卫 | `A01`, `A02`, `U01` |
| 正常主路径 | `A03`, `A04`, `A05`, `A06`, `A07`, `U02`, `U03`, `U04`, `U05`, `U06` |
| 边界条件 | `A08`, `A09`, `A10`, `A11`, `U09`, `U10` |
| 错误路径 | `A12`, `A13`, `A14`, `U07`, `U08` |
| 反向与安全 | `A15`, `A16`, `A17`, `A18`（含 `U02` 浏览器零外网与 XSS 核查） |
| Playwright Chromium 交互 | `U01`–`U10` |
