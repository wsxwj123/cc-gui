# r352-ui-polish-and-settings-ux 纯黑盒验收测试套件

面向 `r352-ui-polish-and-settings-ux`（中档）的独立纯黑盒验收测试套件，严格依据主仓 `.devflow/r352-ui-polish-and-settings-ux-接口.md` 编写，零内部模块导入、零内部层 Mock，以 **24 条高密度分场景用例（API 3 条 + UI 21 条，严格 ≤ 25 条）** 完整覆盖全部 **56 条对外行为（`B01–B56`）** 与 **12 项错误/权限/降级契约**。

## 套件结构（共 24 条用例：API 3 条 + UI 21 条）

- **后端 API 层（`node --test`，3 条）**：
  - `01-api-files-search-and-contracts.test.mjs`：`T01–T03`
    - `T01`（`B37 / B41`）：`GET /api/files/search` 的 `limit` 边界与向后兼容契约、公网敏感目录 403、`GET /api/files/read` ADS 非法冒号拦截
    - `T02`（`B18 / B22 / B45 / B46 / B47`）：公网受限态写拦截与零明文密钥（Provider / 电脑操控 / 扩展 / 支线删除）、Provider 编辑密钥留空保留、回退裁剪两类 `SESSION_NOT_FOUND` 错误区分
    - `T03`（`B36 / B49 / B52 / B54 / B55`）：独立分支前缀与合法性校验、内联媒体覆写与工作区外/敏感目录门禁（含中文/空格与反斜杠路径）、后台任务停止幂等状态同步
- **前端双内核 UI 层（`@playwright/test`，Chromium + WebKit，21 条）**：
  - `02-ui-thinking-fold-and-browser.spec.mjs`：`T04–T07`（覆盖 `B01–B06`：思考与工具合并折叠/左 1px 时间线/纯思考直展/流式展开保持/14px 同步字号/三层层次；内置浏览器起始页、启动中/失败/崩溃/新建空白页/独立窗口非空白与导航失败/返回起始页/切标签闭环）
  - `03-ui-typography-icons-density-sidebar.spec.mjs`：`T08–T11`（覆盖 `B07–B14`：1440×900 最小 12px 字阶与两档 16px/14px 图标、布局紧凑度「紧密/标准/宽松」真联动与字号组合零裁切、左栏默认 3 项 + 更多 9 项、7 画布 vs 5 设置分流、自定义/排序/12 项上限/恢复默认/空态、收起左栏菜单与老偏好迁移）
  - `04-ui-settings-extensions-cu-provider.spec.mjs`：`T12–T15`（覆盖 `B15–B22, B26–B31, B48`：6 组 17 项设置「扩展」三合一与旧路由兼容、电脑操控独立归口与 MCP 零残留及公网拦截、Provider 双栏锁高独立滚动/置顶添加/点行不误切/显式激活、未保存表单全路径确认框与复位/密钥留空/删项回落/公网只读、全设置精简排版与关于页 4 外链、全站零旧品牌与零 Emoji、5 大板块使用指引与键盘/IME/Esc 守卫）
  - `05-ui-monitor-opaque-sidebranch-worktree.spec.mjs`：`T16–T19`（覆盖 `B23–B25, B32–B36, B42–B45`：监控抽屉纵向三行独立折叠与向上面板纯不透明实底及高度约束、监控抽屉删除支线二次确认/运行中中止/占格清出/失败零假删/公网隐藏、首页运行模式轻选单 Δy=0 零跳动与防套娃/会话微栏/侧栏菜单收拢/普通 Git 顶栏胶囊、收尾弹层直达与白话态及设置 4 项策略真生效与前缀校验）
  - `06-ui-chat-file-links-redo-media-bgtasks.spec.mjs`：`T20–T24`（覆盖 `B37–B40, B46–B56`：正文冒号行号跳转与 ADS 拦截/反引号路径微标与纯文本复制/四级短名消歧/防误判矩阵/公网静默降级、回复重做跳打断标记与两类缺失原因区分及全站横幅零 Emoji、内联媒体 `SendUserFile`/15 分钟 `Read` 新鲜窗/用户原图不回贴/子代理与技能产物与防噪音、同名覆写立显最新/工作区外安全兜底卡本机与公网脱敏/灯箱 1:1 分辨率复制与引用、后台任务终态收口与「终止」进程已结束同步终态及真失败重试）

## 运行命令

```bash
# 列出全部 24 条用例（Chromium / WebKit）
R352_BROWSER=chromium bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --list
R352_BROWSER=webkit   bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --list

# 运行全部 24 条
bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh

# 仅跑 API / 仅跑 UI / 过滤单条 / 强制重编前端
bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --api-only
R352_BROWSER=chromium bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --ui-only
R352_BROWSER=webkit   bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --ui-only
bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --filter T14
R352_FORCE_BUILD=1 bash tests/acceptance/r352-ui-polish-and-settings-ux/run.sh --ui-only
```

## 隔离与产物约定

- 独占槽位 1 端口段：`6711–6739`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799` 及 `6741–6799`。
- 每个测试套件使用独立临时 `HOME` 与临时工作区，严禁触碰运行中的 `:6677` 或宿主机用户配置。
- Playwright 输出产物统一写入主仓 `.devflow/pw-results-r352/test-output`，不在 `tests/acceptance/` 下遗留任何截图、trace 或报告文件。
- 全部子进程按 `R352_PIDFILE` 登记并在收尾时精确回收，严禁按端口或进程名批量杀进程。
