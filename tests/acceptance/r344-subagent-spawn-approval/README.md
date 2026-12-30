# r344-subagent-spawn-approval 纯黑盒验收测试套件

面向「派子代理前先询问我（Subagent Spawn Approval）」功能的纯黑盒验收测试套件，严格依据 `.devflow/r344-subagent-spawn-approval-接口.md` 编写，精确覆盖全部 **24 条行为（T01–T24 一一对应 B1–B24）** 及全部 20 个公开 `data-testid` 锚点、安全与错误处理契约。

## 隔离与安全纪律

- **纯黑盒**：不导入任何 `server/` 或 `client/src/` 内部模块，不 mock 内部层；全部通过真实启动的 `node server/index.js`、受控假 CLI（遵循 Claude Code 2.1.358 stream-json 线协议）、离线假 `cloudflared`、本地轻量 mock 上游以及真实 HTTP/WS 与 Playwright（Chromium / WebKit）浏览器交互完成验证。
- **独占端口段**：严格限制在 **`6771–6799`**（含后端 HTTP 端口、3 路内置本地代理端口、mock 上游与隧道透明代理端口），双层硬拒受保护端口 `6677`、`6689`、`6710`、`8788`、`8789`、`8798`、`8799`（macOS 下附加 `sandbox-exec` 禁止出站连接受保护端口），绝不触碰装机版 `6677`。
- **临时环境与精准清理**：全部临时 `HOME` / `USERPROFILE` / 工作区 / 日志 / PID 文件位于 `mktemp -d` 独立目录；退出及 `INT`/`TERM` 信号下仅按自身记录 PID 精准回收进程树并删除临时目录；Playwright 产物输出至主仓 `.devflow/pw-results-r344`，绝不污染 `tests/acceptance/`。

## 默认状态说明（r358 契约同步）

- 自 `r358` 起，子代理派出审批开关在全新环境下的默认状态为关闭（`false`），`T01`、`T02`、`T22` 按默认关闭 `false` 及删档回退 `false` 校验（配置文件损坏起步仍保持 Fail-Closed `true`）。
- 其余拦截与并发审批用例（`T04`–`T21`、`T23`、`T24`）通过显式开启或预置 `{ "subagentSpawnApproval": true }`，继续完整验证跨模式拦截、模型改选、并发审批、安全隔离与响应式契约。

## 套件文件与用例映射（共 24 条：10 API + 14 UI）

- `01-prefs-and-interception.test.mjs`（`node --test`，5 条）：
  - `T02`（B2）：开关非法入参（`400 INVALID_INPUT`、原态不变、零误广播）
  - `T03`（B3）：开关关闭兼容性（`default` / `acceptEdits` / `bypassPermissions` 直派不弹卡）
  - `T04`（B4）：跨模式统一拦截（5 种模式 + 历史名 `Task`，未批准前上游零子代理请求）
  - `T11`（B11）：`dontAsk` 只收紧不放宽（初始拒绝零弹卡 + 中途切档即时自动拒绝撤卡）
  - `T12`（B12）：显式 `deny` 规则不可绕过（`Agent` 全局不弹卡直拒 + `Agent(Explore)` 批准后底层硬拒）
- `02-security-and-isolation.test.mjs`（`node --test`，5 条）：
  - `T14`（B14）：本会话不再询问纯内存与跨会话/总开关翻转/服务重启隔离
  - `T17`（B17）：非法 `decision` / `subagentModel` 返 `400` 留卡与伪造 `updatedInput`/持久化字段彻底屏蔽
  - `T18`（B18）：凭证 `nonce`（`403`）、`userConfirmed`（`409`）、并发双发单结算与已解决幂等（`200 alreadyResolved`）
  - `T22`（B22）：配置文件损坏 Fail-Closed、瞬时不可读 `500 STORAGE_WRITE_FAILED`、损坏态备份重建与删档清缓存回退默认（`false`）
  - `T23`（B23）：定时自动化与受控内部回合（`/api/chat/btw`）零弹卡不阻塞且不突破工具白名单
- `03-ui-settings-and-single-card.spec.mjs`（Playwright，7 条）：
  - `T01`（B1）：设置页开关默认关闭（`false`）、保存失败错误提示、开启与重新关闭持久化、刷新与双标签页实时同步
  - `T05`（B5）：卡片全属性标签、省略默认后台标签、嵌套子代理标签及 >32,768 字符截断展开与 `toolInput` 去重
  - `T06`（B6）：点击批准按钮与非输入框焦点 `Enter` 快捷键原样派出并回传主会话
  - `T07`（B7）：卡上改选 `"opus"` 批准（含第三方配置 `tierModels` 映射上游模型切换验证）
  - `T08`（B8）：下拉改选「跟随默认」发送 `subagentModel: null` 并继承主会话模型 A
  - `T09`（B9）：`fork` 模型下拉禁用与锁定提示，API 强传 `subagentModel: "opus"` 返 `200` 但忽略覆写
  - `T10`（B10）：附修改意见拒绝、IME 组字 `Enter` 防误触、`Esc` 收起、`⌘/Ctrl+Enter` 提交与纯空白归一
- `04-ui-parallel-security-and-responsive.spec.mjs`（Playwright，7 条）：
  - `T13`（B13）：粗/细粒度 `permissions.ask` 规则禁用免询问（隐藏按钮 + 返 `409`）及交叉免询问场景拦截
  - `T15`（B15）：多并行 3 子代理固定顶底栏滚动布局、唯一底栏按钮、独立改模 #2 与附意见拒绝 #3 后一键全部批准
  - `T16`（B16）：多并行一键全部批准会话/工具隔离（不动 `Bash` 与分屏会话 B）及改模失败中止免询问回滚报错
  - `T19`（B19）：公网托管 `standard` / `readonly-approve` 全越权返 `403 TUNNEL_SCOPE_RESTRICTED`、单次审批与普通卡不受影响及前端按 `/api/auth-status` 隐藏/禁用受限控件
  - `T20`（B20）：挂起期间切 `bypassPermissions` 不绕过、刷新页面经 `pending` 自动补回、停止中断毫秒级撤卡
  - `T21`（B21）：多并行态空白处裸 `Enter` 防误触与 XSS / ANSI / Unicode BiDi 纯文本清洗渲染
  - `T24`（B24）：桌面宽屏（1360×900）、双窗格分屏与移动端窄屏（375×812）单卡及 3 并行卡零横向溢出且不遮挡底部操作区

## 运行命令

```bash
# 校验并列出全部 24 条验收用例（Chromium / WebKit）
bash tests/acceptance/r344-subagent-spawn-approval/run.sh --list
R344_BROWSER=webkit bash tests/acceptance/r344-subagent-spawn-approval/run.sh --list

# 运行完整套件（10 API + 14 Playwright Chromium UI）
bash tests/acceptance/r344-subagent-spawn-approval/run.sh

# 仅运行后端 API / WS / 安全契约用例（10 条）
bash tests/acceptance/r344-subagent-spawn-approval/run.sh --api-only

# 仅运行 Playwright UI 用例（14 条，支持 Chromium / WebKit）
bash tests/acceptance/r344-subagent-spawn-approval/run.sh --ui-only
R344_BROWSER=webkit bash tests/acceptance/r344-subagent-spawn-approval/run.sh --ui-only

# 按编号或关键词过滤（如 T07、T19、B22）
bash tests/acceptance/r344-subagent-spawn-approval/run.sh --filter T19
```
