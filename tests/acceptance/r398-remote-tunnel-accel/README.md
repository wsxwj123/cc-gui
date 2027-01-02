# r398-remote-tunnel-accel 纯黑盒验收测试套件

依据 `.devflow/BRIEF-r398-remote-tunnel-accel.md` 与 `.devflow/INTERFACE-r398-remote-tunnel-accel.md` 编写，共 **26 条**黑盒验收用例（后端/协议 `node --test` 20 条 + Playwright 真浏览器 6 条），完整覆盖 **BH-01 ~ BH-32** 全部契约。

## 套件结构

- `01-static-precompress.test.mjs`（T01–T05，BH-01 ~ BH-08）：生产构建 `.br`/`.gz` 预压产物与排除规则、`Accept-Encoding` q 权重协商、编码维度 ETag 304 与过期回退、`HEAD`/`Range`/`no-transform`/SPA 入口与 `.br`/`.gz` 直访 404、静态发布目录软链与编码路径穿越全隔离。
- `02-bootstrap-auth-logout.test.mjs`（T06–T09，BH-10 ~ BH-12、BH-15）：`/api/bootstrap` 三类未授权 Fail-Closed 零泄密、公网 `standard` 与 `readonly-approve` 分档脱敏与带参 `403 LOCAL_ONLY`、本机完整聚合/`HEAD`/`405`/并发一致/局部降级、`POST /api/logout` `Clear-Site-Data: "cache"` 与吊销 Cookie。
- `03-history-compact-payload.test.mjs`（T10–T13，BH-16 ~ BH-20）：`/messages` 全量对照与 `compact=1` 语义投影（1024 UTF-16 码元不劈代理对、4096 B 输入收口、64 KiB 内联图、状态工具豁免、中文空格路径）、非法参数 `400` 与 ETag 隔离、`tool-payload` 主/子代理全文读取/`HEAD`/304/并发一致、401/403/404/400/409 错误边界与第三方网关 ID。
- `04-media-cache-thumbs.test.mjs`（T14–T17，BH-22 ~ BH-27）：3 端点强 ETag + 多形式 `If-None-Match` 304 与分域 `Cache-Control`、按需缩略图（不透明 PNG / 透明 RGBA PNG / EXIF Orientation=6 JPEG / 小图与 GIF 与超 25MP 回退 / 并发宽档）、`HEAD + thumb=1` 冷热态零转码与 304、SVG 绝对直通严格 CSP 与非法/受限参数 400/403。
- `05-ws-compress-priority.test.mjs`（T18–T20，BH-29 ~ BH-31）：主 `/ws` `permessage-deflate` 协商与 1024 B 阈值/降级/敏感帧 RSV1=0 禁压缩/2 MiB 压缩炸弹断连、双优先级队列 `high` 抢占 `normal` 与 `provider-change`/`model` 同优 FIFO、慢消费连接队列超限 `resync-required` 与超 8 MiB 背压强断不影响健康连接。
- `06-ui-remote-accel.spec.mjs`（T21–T26，BH-09、BH-13 ~ BH-15、BH-21、BH-28、BH-32）：Playwright 真浏览器首屏拆包与数学公式惰性渲染、远程未登录零 401/零 WS/503 错误重试屏/`windowRestricted` 引导、无刷新登录零 `reload()` 与跳过 5 项本机探测及登出清内存、远程历史 `compact=1` 与主/子代理截断工具卡按需展开/缓存/失败重试、远程位图气泡 `thumb=1&w=640` 与灯箱原图下载、主 `/ws` 健康 60s 零权限轮询 + 8s `pong` 超时快检 + 断线兜底与重连同步。

## 隔离与安全约束

- 独占动态空闲端口区间 `6860–6899`，硬拒受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`（绝不触碰装机版 6677）。
- 每个实例均使用独立临时 `HOME`、工作区与日志目录，测试结束仅按记录的 PID 精准回收并清理临时目录。
- Playwright 运行产物统一输出至主仓 `.devflow/pw-results-r398-remote-tunnel-accel`，绝不在 `tests/acceptance/r398-remote-tunnel-accel/` 内残留产物。

## 运行命令

在工作树根目录执行：

```bash
# 运行全部后端与协议验收测试（20 条）
node --test --test-concurrency=1 \
  tests/acceptance/r398-remote-tunnel-accel/01-static-precompress.test.mjs \
  tests/acceptance/r398-remote-tunnel-accel/02-bootstrap-auth-logout.test.mjs \
  tests/acceptance/r398-remote-tunnel-accel/03-history-compact-payload.test.mjs \
  tests/acceptance/r398-remote-tunnel-accel/04-media-cache-thumbs.test.mjs \
  tests/acceptance/r398-remote-tunnel-accel/05-ws-compress-priority.test.mjs

# 运行全部 Playwright 浏览器端到端验收测试（6 条）
npx playwright test --config=tests/acceptance/r398-remote-tunnel-accel/playwright.config.mjs

# 仅列出 Playwright 浏览器用例（收集检查）
npx playwright test --config=tests/acceptance/r398-remote-tunnel-accel/playwright.config.mjs --list
```
