# r343-chat-inline-media-preview 黑盒验收测试套件

依据 `.devflow/r343-chat-inline-media-preview-接口.md` 编写的纯黑盒验收测试套件，精确覆盖全部 25 条跨平台外部可观测行为（`T01`–`T25` 对应 `B01`–`B25`），零内部源码导入、零内部层 mock。

## 目录结构

- `run.sh`：一键隔离启动与执行入口。独占端口段 `6741–6769`（硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`），使用 `mktemp -d` 独立临时 `HOME` 与工作区，通过公开接口登记生图保存目录与上传附件，退出时仅按记录 PID 精准回收子进程并清理临时目录；Playwright 产物统一写入主仓 `.devflow/pw-results-r343`。
- `playwright.config.mjs`：Playwright 配置（默认 Chromium，支持 `R343_BROWSER=webkit`）。
- `helpers/media-fixtures.mjs`：纯 Node 离线真实二进制夹具工厂（覆盖全部 19 类合法媒体格式及 HTML/注释/UTF-16 BOM/空 ID3/XXE/恶意脚本/超大 SVG/0 字节等对抗样本）。
- `helpers/setup-fixtures.mjs`：隔离目录、软链矩阵、多格式媒体文件与预置历史会话 JSONL 构建器。
- `helpers/seed-post-boot.mjs`：后端就绪后经公开 HTTP 接口登记生图保存目录、上传本机附件并补写外部目录联动会话。
- `helpers/fake-claude.mjs`：离线 `claude` stream-json CLI 夹具（仅供 `T24` 流式对话零闪烁验收，不联网）。
- `helpers/ui.mjs`：Playwright 页面驱动与隔离端口守卫。
- `api-inline-media.test.mjs`：`T17`–`T23`（`node --test`，7 条，对应 `B17`–`B23` 后端白名单、防伪装、Range 206、429 与跨站/非本机安全契约）。
- `01-markdown-inline-media-and-security.spec.mjs`：`T01`–`T05`（Playwright，5 条，对应 `B01`–`B05` 正文内联媒体、站内 URL 阻断、远程防外带与危险协议拦截）。
- `02-tool-gallery-and-dedup.spec.mjs`：`T06`–`T11`（Playwright，6 条，对应 `B06`–`B11` 折叠工具图像块、新生成媒体画廊、只读过滤、跨来源去重、6/12 折叠与防 429 丢图、纯音频 WebM 与切会话释放）。
- `03-lightbox-panel-and-long-session.spec.mjs`：`T12`–`T16`、`T24`–`T25`（Playwright，7 条，对应 `B12`–`B16`、`B24`–`B25` 全屏灯箱与下载、SVG 零脚本与强 CSP、右侧文件面板联动与他项目锁定保护、30 轮长会话懒探测与流式防闪烁、普通文件链接与内联媒体并存）。

## 运行方式

```bash
# 仅收集并校验全部 25 条用例（不启动服务）
bash tests/acceptance/r343-chat-inline-media-preview/run.sh --list

# 默认 Chromium 运行全部 25 条（API 7 条 + UI 18 条）
bash tests/acceptance/r343-chat-inline-media-preview/run.sh

# 仅跑后端 HTTP 与安全契约测试（T17–T23）
bash tests/acceptance/r343-chat-inline-media-preview/run.sh --api-only

# 仅跑 Playwright UI 端到端测试（T01–T16、T24–T25）
bash tests/acceptance/r343-chat-inline-media-preview/run.sh --ui-only

# 按正则过滤指定用例
bash tests/acceptance/r343-chat-inline-media-preview/run.sh --filter "T13|T21"

# 使用 WebKit 引擎运行 UI 测试
R343_BROWSER=webkit bash tests/acceptance/r343-chat-inline-media-preview/run.sh --ui-only

# 强制先重新构建前端再运行
R343_FORCE_BUILD=1 bash tests/acceptance/r343-chat-inline-media-preview/run.sh
```
