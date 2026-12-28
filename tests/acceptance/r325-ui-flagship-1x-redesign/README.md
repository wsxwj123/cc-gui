# r325-ui-flagship-1x-redesign 纯黑盒验收测试套件

面向 `r325-ui-flagship-1x-redesign`（旗舰 UI 原生 `1×` 重构与 10 大模块改造）的纯黑盒 Playwright 端到端验收套件。严格依据 `.devflow/r325-ui-flagship-1x-redesign-摘要.md` 与 `.devflow/r325-ui-flagship-1x-redesign-接口.md`（覆盖 `B01–B31`，含 `B06b`），仅通过公开 UI、DOM/ARIA 契约锚点、`getComputedStyle`、公开 HTTP/WebSocket 与隔离假 CLI 协议观测，不导入任何项目源码，不 mock 内部层。

## 目录结构

- `run.sh`：一键隔离启动与执行入口（严格探测并使用 `6711–6739` 空闲端口，硬拒 `6677/6689/6710/8788/8789/8790/8798/8799`；自动按需构建工作树 `client/dist`；所有临时 `HOME` / 日志 / PID / Playwright `--output` 产物统一落在 `/private/var/tmp/cgui-r325-*` 并在 `EXIT/INT/TERM` trap 按记录 PID 彻底清理）。
- `playwright.config.mjs`：Playwright 配置（默认 `chromium`，支持 `R325_BROWSER=webkit`）。
- `helpers/fake-claude.mjs`：纯 stream-json 协议假 CLI，用于驱动流式等待、后台任务、后台子代理与停止控制闭环。
- `helpers/fixtures.mjs`：隔离测试数据工厂（3 工作区 A/B/C、多类会话、子代理、产物文件及零依赖 `.cguiskin` ZIP 生成器）。
- `helpers/ui.mjs`：独立 WCAG 颜色对比度计算与公开页面交互助手。
- `r325-core-layout-nav.spec.mjs`：`T01–T14`（原生 `1×` 字号阶梯与迁移、左侧通栏 `+ 新建对话` 与明文直列导航、项目/会话层级与去橙点、顶栏/子代理面包屑与隐藏工作区过滤）。
- `r325-chat-themes-skin.spec.mjs`：`T15–T22`（无头像对话流/三端开关/微信双态/紧凑用量行/质感、前 9 套主题 20 变体唯一画布与 WCAG 对比度、高特异性第三方皮肤拖拽流畅与异常清理、「制品→产物」清零）。
- `r325-monitor-model-hub.spec.mjs`：`T23–T28`（会话监控双独立折叠分组状态机与组内操作闭环、模型选择与思考强度单一复合入口全交互与移动端底栏）。

## 运行方式

```bash
# 仅列出全部用例（不启动后端）
bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh --list

# 默认 Chromium 全量运行
bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh

# 按用例名筛选运行（支持 --filter 或 -g）
bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh --filter "T01|T06"
bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh -g "B22"

# 切换 WebKit 内核运行
R325_BROWSER=webkit bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh

# 强制重建前端产物后运行
R325_FORCE_BUILD=1 bash tests/acceptance/r325-ui-flagship-1x-redesign/run.sh
```
