# r361b-inline-media-overhaul 黑盒验收测试套件

依据主仓 `.devflow/r361b-inline-media-overhaul-接口.md`（R6 定稿版）编写的纯黑盒验收测试套件，共 19 条用例（`T01`–`T19`），完整覆盖全部 18 条核心外部行为（`B01`–`B18`）及错误码/安全/跨平台边界契约，零内部源码导入、零内部层 mock。

## 目录结构

- `run.sh`：一键隔离启动与执行入口，独占动态空闲端口区间 `6801–6859`（硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`），使用 `mktemp -d` 创建全新隔离 `HOME` 与临时目录，退出时严格仅按记录 PID 精准回收子进程并清理临时目录；Playwright 产物统一输出至主仓 `.devflow/pw-results-r361b`，绝不在 `tests/acceptance/` 下遗留产物。
- `playwright.config.mjs`：Playwright 配置（默认 Chromium，支持 `R361B_BROWSER=webkit`）。
- `helpers/harness.mjs`：纯黑盒隔离服务端启停、自定义 `HOME`/`TMPDIR` 构造、公网托管隧道与边缘代理、历史会话 JSONL 与真实二进制媒体夹具工厂。
- `helpers/fake-claude.mjs`：离线 `claude` stream-json CLI 桩（支持执行中工具停顿、实时写盘、流式分片与多轮隔离，不联网）。
- `helpers/fake-cloudflared.mjs`：离线 `cloudflared` 桩（用于公网受限访问模式零信任与脱敏验收）。
- `helpers/ui-helpers.mjs`：Playwright 页面驱动与纯黑盒几何/折叠行缩略条/悬停预览/长会话滚屏助手。
- `01-api-inline-media-auth.test.mjs`：`T01`–`T05`（`node --test`，5 条，覆盖 `B06`–`B10` 后端分层授权、工作区软链防复活、共享临时目录 `$HOME` 隔离、本会话主/支线/子代理单文件授权、父目录换链拦截、敏感黑名单/415 与公网受限零信任 `LOCAL_ONLY` 全矩阵）。
- `02-ui-sources-fallback-and-remote.spec.mjs`：`T06`–`T11`（Playwright，6 条，覆盖 `B01`–`B06`、`B08`、`B10` 假路径与通配符拦截、废除 Bash 灰卡与泛扫、不误伤 `$`/`{GUID}`、正文缺图退回链接/脱敏文本、`415`/`LOCAL_ONLY`/`~/` 静默、交付图优先与过程图分层、本机 tmp/会话单文件与右侧面板预览、公网脱敏与零 `sessionId`）。
- `03-ui-streaming-thumbs-and-handoff.spec.mjs`：`T12`–`T15`（Playwright，4 条，覆盖 `B11`–`B14` 流式与重接抑制底部画廊、折叠行末缩略条宽窄列容量与悬停/全组灯箱/展开隐藏交互、瞬态失败恢复、灯箱无缝交接与手动关不重弹、上下去重及连续两轮首帧强隔离）。
- `04-ui-sizing-av-and-long-session.spec.mjs`：`T16`–`T19`（Playwright，4 条，覆盖 `B15`–`B18` 多图自然比例贴宽数学精度、单图/全竖图/中小图不放大/单边细条收敛/双边极端图/390px 窄屏、音视频紧凑不自动播放与恶意 SVG 全通路静态隔离、32 轮含折叠工作行长会话屏外懒探测与 14 图 6/12 及 429 重试）。

## 运行方式

```bash
# 仅收集并列出全部 19 条用例（不启动服务）
bash tests/acceptance/r361b-inline-media-overhaul/run.sh --list

# 默认 Chromium 运行全部 19 条（API 5 条 + UI 14 条）
bash tests/acceptance/r361b-inline-media-overhaul/run.sh

# 仅运行后端 HTTP 与安全契约测试（T01–T05）
bash tests/acceptance/r361b-inline-media-overhaul/run.sh --api-only

# 仅运行 Playwright UI 端到端测试（T06–T19）
bash tests/acceptance/r361b-inline-media-overhaul/run.sh --ui-only

# 按正则过滤指定用例
bash tests/acceptance/r361b-inline-media-overhaul/run.sh --filter "T01|T16"

# 使用 WebKit 引擎运行 UI 测试
R361B_BROWSER=webkit bash tests/acceptance/r361b-inline-media-overhaul/run.sh --ui-only

# 强制先重新构建当前工作树前端产物再运行
R361B_FORCE_BUILD=1 bash tests/acceptance/r361b-inline-media-overhaul/run.sh
```
