# r349-desktop-ui-final-redesign 纯黑盒验收测试套件

面向 `r349-desktop-ui-final-redesign`（标准档）的独立纯黑盒验收测试套件，严格依据主仓 `.devflow/r349-desktop-ui-final-redesign-接口.md` 编写，零内部模块导入、零内部层 Mock，完整覆盖全部 **30 条跨平台行为（`B01–B30` ↔ `T01–T30`）**、公开 DOM 锚点、持久化自愈、双层脱敏诊断导出、离线优先可选天气与公网托管隧道防泄密边界。

## 套件结构（共 30 条用例：API 2 条 + UI 28 条）

- **后端 API 层（`node --test`，2 条）**：
  - `01-api-diagnostics-bundle.test.mjs`：`T23`（脱敏诊断包 `.json` 白名单、10+ 类凭证双层脱敏、合法 Token 计数保留、`>512 KiB` 压测裁剪至 `≤256 KiB`、`Cache-Control: no-store`、CLI 通道与非本机 `403 LOCAL_ONLY`）
  - `02-api-weather-and-tunnel-security.test.mjs`：`T30`（本机离线优先天气接口基线 + 公网托管隧道 `standard` / `readonly-approve` 跨 15+ 端点防泄密、`401`/`403` 跨站、`403 TUNNEL_SCOPE_RESTRICTED` 与 `403 LOCAL_ONLY`）
- **前端双内核 UI 层（`@playwright/test`，Chromium + WebKit，28 条）**：
  - `03-ui-shell-sidebar-split.spec.mjs`：`T01–T06`（骨架对齐与 macOS 安全区、零旧品牌与零 Emoji、收起侧栏安全区、左栏 6 画布与上限态、老用户 3 态迁移、柔和灰选态与悬停三钮、0 圆角 1–6 分屏与拖拽均分）
  - `04-ui-chat-mode-and-turn-flow.spec.mjs`：`T07–T13`（纯聊天彻底精简与终端热键防冲突、纯聊天必答阻断态与活跃 `/goal` 防死锁、无图标无箭头大字号折叠行、单/多产物条、更改文件审查条、末尾双条与内联媒体 SVG 去重、右缘竖向短线刻度与 Scrub Wave）
  - `05-ui-composer-drawers-modelhub.spec.mjs`：`T14–T16`（悬浮圆角一体笺与 `38–220px` 调高、向上抽屉 `Δy = 0.0px` 与极矮窗防撞穿、单卡原地下钻互斥模型与思考强度选择器）
  - `06-ui-home-and-appearance.spec.mjs`：`T17–T19`（72 态四季气象版画首页/单行折线点展 30 天热力图/≥320 句防连重古诗词/简洁首页、Worktree 与热力图全场景 `Δy = 0.0px` 零位移、同源外观四选项卡/26 套 52 变体/实时天气闭环/重置列宽）
  - `07-ui-settings-center-and-core-pages.spec.mjs`：`T20–T22`（居中悬浮 `1020×680` 6 组 18 项设置含「关于」页与脱敏导出、跨组全局搜索与快捷键兼容路由及废弃 `⌘0`、5 大核心业务页闭环与公网受限前端 UI）
  - `08-ui-drag-annotations-compat-crossplatform.spec.mjs`：`T24–T29`（全界面 16+ 边界拖拽跨 `iframe` 与双类存储自愈、批注暂存零越权自动发送、子代理审批与支线会话兼容、输入法组字与多层 `Esc` 守卫、移动端 `375px` 与键盘无障碍、跨平台路径规范化与双引擎一致性）

## 运行命令

```bash
# 列出全部 30 条用例（Chromium / WebKit）
R349_BROWSER=chromium bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --list
R349_BROWSER=webkit   bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --list

# 运行全部 30 条
bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh

# 仅跑 API / 仅跑 UI / 过滤单条 / 强制重编前端
bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --api-only
R349_BROWSER=chromium bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --ui-only
R349_BROWSER=webkit   bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --ui-only
bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --filter T17
R349_FORCE_BUILD=1 bash tests/acceptance/r349-desktop-ui-final-redesign/run.sh --ui-only
```

## 隔离与产物约定
- 独占槽位 1 端口段：`6711–6739`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799` 及槽位 2/3 端口 `6741–6799`。
- Playwright 输出产物统一落盘至主仓 `.devflow/pw-results-r349/test-output`，不在 `tests/acceptance/` 内残留产物。
- 全部进程均登记至 `R349_PIDFILE` 并在退出时按记录 PID 精准回收，严禁按端口或进程名批量杀进程。
