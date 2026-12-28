# r335-cloudflared-tunnel-and-remote-host 纯黑盒验收测试套件

纯黑盒验收套件（零内部模块导入、零公网外呼、零真实 SSH 外连、端口与数据全隔离），严格依据 `.devflow/r335-cloudflared-tunnel-and-remote-host-接口.md`（R3 封板版）覆盖加密公网隧道与远程主机 SSH 管理全部外部可观察契约、安全反向用例（S1–S19）与真实浏览器交互体验。

## 隔离与安全纪律

- **端口段**：独占 `6741–6769` 动态探测空闲端口；入口脚本与脚手架双层硬拦截受保护端口 `6677`、`6689`、`6710`、`8788`、`8789`、`8790`、`8798`、`8799`（macOS 下附加 `sandbox-exec` 禁止出站连接受保护端口）。
- **临时目录与清理**：全部临时 `HOME` / `USERPROFILE`、日志、PID 文件、离线假可执行文件、模拟远端文件系统与 Playwright 输出均落在 `/private/var/tmp/cgui-r335-*`；退出及 `INT`/`TERM` 信号下按记录 PID 精准回收进程树并彻底删除临时目录，`tests/acceptance/` 与仓库内零残留。
- **完全离线执行**：通过隔离 `PATH` 注入离线假 `cloudflared`（`fake-cloudflared.mjs`）与离线假 `ssh`（`fake-ssh.mjs`），全流程不触发真实 Cloudflare 边缘网络或真实远程 SSH 连接。

## 套件文件与用例覆盖（共 26 条：T01–T26）

- `01-tunnel-lifecycle-and-auth.test.mjs`（T01–T07）：公网隧道状态与强口令硬门禁（S1/S2）、快速隧道主路径与运行中改密/停用进程树回收（S2/S8/S9）、自定义与无限时长 `durationMinutes: null` 短期会话约束（S9）、命名隧道配置 `0600`/损坏保护/零明文令牌（S10）、并发状态机/紧急熔断即时唤醒/崩溃收敛、二进制缺失 `503` 与错误码优先级、会话管理/单踢/64 满额 LRU 淘汰与审计清空保留在线数（S7/S8/S19）。
- `02-security-gates-and-scopes.test.mjs`（T08–T14）：统一路径规范化与前置门禁（S3/S5）、绝对 `LOCAL_ONLY` 全清单硬隔离（S3）、HTTP→HTTPS 301/限速分桶/`POST /api/logout` 门禁顺序（S6/S7/S8）、动态托管隧道 WS 强 `Origin` 与正向帧白名单（S4）、三级权限策略 `lan-parity`/`standard`/`readonly-approve`（S12）、4 大敏感目录隔离/list&search 递归剪枝与受保护凭据文件保护（S10/S13）、历史静态隧道与 LAN 兼容回归及共存优先序（S19）。
- `03-remote-hosts-and-ssh-term.test.mjs`（T15–T21）：远程主机 CRUD/默认值/`0600`/32 台上限/损坏保护、`~/.ssh` 私钥安全枚举与 `identityFile` 白名单及跨平台风险路径拦截（S15）、禁止密码/未知字段/SSH 选项注入与 `remoteWorkdir` 严防注入（S14/S16）、受控探测与 `known_hosts` `accept-new`/全错误码映射（S17）、12 秒超时进程树清理/并发 409&429/`~/.ssh/config` `Match exec` 隔离（S18）、本机托管 SSH 交互终端生命周期与 `TERM_LOCAL_ONLY`/并发上限 4/`SSH_BINARY_MISSING`。
- `ui.spec.mjs`（T22–T26）：Playwright Chromium 真实交互（设置搜索直达/强口令引导与随机生成/离线二维码零外网/无限时长提示/紧急熔断应用内确认、超长域名二维码与活跃会话踢下线/审计清空保留在线数、远程主机 CRUD/私钥下拉/连通探测/右侧 SSH 终端与危险确认删除、手机端公网登录/错密限速/网络设置只读态/退出与急停实时回登录页、280px 窄宽与浅色/深色主题零溢出与零 `pageerror`/零原生弹窗）。

## 运行命令

```bash
# 列出全部 26 条用例
bash tests/acceptance/r335-cloudflared-tunnel-and-remote-host/run.sh --list

# 运行完整套件（API + Playwright Chromium UI）
bash tests/acceptance/r335-cloudflared-tunnel-and-remote-host/run.sh

# 仅运行 API / 安全 / SSH 离线桩用例（21 条）
bash tests/acceptance/r335-cloudflared-tunnel-and-remote-host/run.sh --api-only

# 仅运行 Playwright Chromium 交互 UI 用例（5 条）
bash tests/acceptance/r335-cloudflared-tunnel-and-remote-host/run.sh --ui-only

# 按编号或关键词过滤（如 T01、T22、SSH）
bash tests/acceptance/r335-cloudflared-tunnel-and-remote-host/run.sh --filter T01
```
