# r335b-tray-icon-and-quit 纯黑盒验收测试套件

本套件严格依据 `.devflow/r335b-tray-icon-and-quit-接口.md`（R2 封板定稿）编写，全部采用纯黑盒方式通过公开 HTTP / WebSocket 接口、持久化配置文件与 Playwright 真实浏览器 DOM 交互验证，不导入任何内部模块、不 mock 内部层、不断言私有状态。

## 隔离与运行规范

- **独立端口段**：严格在 `6741–6769` 探测空闲端口；入口脚本与测试脚手架双层硬拦截受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`（macOS 下辅以 `sandbox-exec` 阻断向受保护端口出站）。
- **临时运行目录与清理**：全部隔离 `HOME`、`USERPROFILE`、日志与 PID 记录均放在 `/private/var/tmp/cgui-r335b-runtime-$$`；`EXIT / INT / TERM` 时按记录 PID 精准终止测试子进程并清空临时目录，绝不触碰 `6677` 装机版与宿主机 `~/.claude-gui/`。
- **Playwright 产物路径**：`playwright.config.mjs` 固定写入主仓 `.devflow/pw-results-r335b/test-output`，不在 `tests/acceptance/` 残留输出。
- **首启向导隔离**：启动前自动在隔离 `HOME/.claude-gui/prefs.json` 预置 `onboardingCompleted: true`。

## 自动化验收用例覆盖清单（共 13 条：T01–T13）

### 后端 HTTP / WebSocket 契约（`01-api-close-behavior-and-health.test.mjs`，T01–T07）
| 用例 | 对应契约 | 覆盖要点 |
| :--- | :--- | :--- |
| **T01** | §1.1 | 缺文件默认返回 `ask`、`Cache-Control: no-store, no-cache, must-revalidate` + `Pragma: no-cache`、父目录缺失自动创建、`ask/minimize/quit` 原子落盘无残留及重启持久化 |
| **T02** | §1.1 / §5 | UTF-8 BOM + 空白缩进准确读取；空文件、纯空白、损坏 JSON、非纯对象（数组/字符串/数字/布尔/null）、缺字段、未知枚举、大小写不匹配均安全回退 `ask` 且不改写原文件 |
| **T03** | §1.1 / §5 | 非法 `PUT`（缺字段、空串、大小写不匹配、未知枚举 `hide`/`close`、非字符串、顶层数组、损坏 JSON）均精确返回 `400` 及 `error` 且不破坏已落盘合法值 |
| **T04** | §1.1 / §5 | 16 路并发 `PUT` 串行原子落盘全 `200` 且无临时文件残留；父目录只读触发写盘失败返回 `500` 及 `error`，盘上原配置完好无损 |
| **T05** | §1.1 / §5 | 离线假 `cloudflared` 启动受控公网隧道，`standard` 与 `readonly-approve` 权限档发起 `PUT /api/prefs/close-behavior` 均精确返回 `403` 与 `code: "TUNNEL_SCOPE_RESTRICTED"` 且不改盘上配置 |
| **T06** | §1.2 | `GET /api/health` 保留全部既有字段；常规启动 `managedByShell: false`、桌面托管入口（`CGUI_TAURI=1`）启动 `managedByShell: true`；`instanceFingerprint` 匹配 `/^[0-9a-f]{16}$/`、同安装副本稳定一致且零宿主机路径明文泄露 |
| **T07** | §1.2 | 桌面托管实例派生内置交互终端（WS `term-open`），终端内手动拉起的本地服务 `GET /api/health` 必须返回 `managedByShell: false`（验证子进程环境隔离契约） |

### 前端 Playwright 交互与无障碍契约（`02-ui-close-behavior-and-quit.spec.mjs`，T08–T13）
| 用例 | 对应契约 | 覆盖要点 |
| :--- | :--- | :--- |
| **T08** | §2 / §3.1–§3.3 / §5 | 普通浏览器模式下 `#set-close-behavior` 默认在「常规」页签可见；8 个搜索关键词（`关闭`/`最小化`/`退出`/`窗口`/`托盘`/`tray`/`通知区`/`菜单栏`）全部命中定位；3 枚原生 `<button>` 与 `aria-pressed` 切换并重启持久化；浏览器态（含连托管后端）严禁渲染 `[data-testid="close-behavior-quit-now"]` |
| **T09** | §3.2 / §3.3 | 桌面桥接态下渲染 `[data-testid="close-behavior-quit-now"]`（「完全退出应用」）；分别在 macOS 与 Windows UA/platform 下校验对应平台指引文案（顶部菜单栏/Dock/`⌘Q` vs 系统托盘/右键「完全退出 CC-GUI」/任务栏右键「关闭窗口」）及后台服务与子进程说明 |
| **T10** | §3.3 / §5 | 迟到初始 `GET` 不覆盖用户已切换模式；快速连点早发 `PUT` 晚于新 `PUT` 返回（200 成功或 500 失败）均被忽略，UI 保持最后一次权威结果且不误报错误 |
| **T11** | §3.2 / §3.3 / §5 | `PUT` 返回 `403`（`TUNNEL_SCOPE_RESTRICTED`）或 `500` 时自动回滚至上次确认值并展示 `[data-testid="close-behavior-error"]`；下一次成功保存自动清除错误提示 |
| **T12** | §3.2 | 点击「完全退出应用」立即禁用防连点并弹出应用内模态确认框（`[data-cgui-confirm="1"]` / `[data-testid="close-behavior-quit-dialog"]`、`role="dialog"`、`aria-modal="true"`、零浏览器原生 `confirm`）；取消钮「取消」默认获焦，按 `Enter` / 点「取消」 / 按 `Esc` / 点遮罩均关闭弹窗、恢复按钮可用且 `quit_app` 调用 0 次 |
| **T13** | §3.2 / §3.3 | 确认钮「完全退出」精确触发 1 次 `quit_app`、提交期间按钮保持禁用防连点；`quit_app` 抛错时解除禁用并展示 `[data-testid="close-behavior-error"]`；重试成功自动清除错误提示 |

## 原生桌面壳与双平台真机手测 / Rust 单元测试清单（无头浏览器不伪造 mock）

以下契约涉及真实操作系统托盘、窗口管理器、原生三按钮系统对话框、多显示器热插拔及跨安装副本进程清理，由 Rust 单元测试与 macOS / Windows 真机打包验证覆盖：

- **§1.2 多安装目录指纹区分**：不同安装路径/副本产生不同 `instanceFingerprint`。
- **§2 原生命令安全边界与幂等**：`quit_app` 仅放行桌面应用主窗口回环来源（`127.0.0.1:6677–6687`），拒绝非本机或非主窗口调用；退出进行中重复调用幂等忽略。
- **B01–B03（系统托盘外观与菜单）**：Windows 通知区 / macOS 顶部状态栏 / Linux 面板常驻清晰图标与 `CC-GUI` Tooltip、明暗主题可见性、托盘菜单「打开 CC-GUI」/ 分隔线 /「完全退出 CC-GUI」。
- **B04–B09（原生窗口关闭分支）**：`minimize` 隐藏不留任务栏按钮、macOS 原生全屏态隐藏无黑屏 Space、`quit` 直接退出并即时移除托盘、`ask` 原生三按钮对话框（依附主窗口 + 并发退出防护）、不重启切换即时生效、无托盘环境自动降级为系统普通最小化。
- **B10–B14（隐藏后唤醒与越界自愈）**：Windows 托盘左键单击唤醒与跨应用聚焦、托盘菜单「打开 CC-GUI」唤醒、单实例二次启动唤醒、macOS Dock 图标唤醒、副屏断开后唤醒居中拉回主屏。
- **B15–B20（退出解耦、几何保持与外部进程保护）**：托盘退出与 macOS `Cmd+Q` / Dock 退出绕过 `minimize`/`ask` 且 Windows 无黑窗/无幽灵图标、隐藏/全屏态退出重启精准恢复普通窗口几何、外部终端自启/同版本另一副本/运行中途端口易主不被误杀、退出期重复退出与唤醒竞态防护、macOS/Linux `2000ms` 优雅退出与 Windows 无黑窗进程树清理。

## 运行方式

```bash
# 列出全部 13 条验收用例（Chromium / WebKit）
bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --list
R335B_BROWSER=webkit bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --list

# 运行全套验收（默认 Chromium）
bash tests/acceptance/r335b-tray-icon-and-quit/run.sh

# 使用 WebKit 运行全套验收
R335B_BROWSER=webkit bash tests/acceptance/r335b-tray-icon-and-quit/run.sh

# 强制重新构建前端后运行
R335B_FORCE_BUILD=1 bash tests/acceptance/r335b-tray-icon-and-quit/run.sh

# 仅跑后端 API 或仅跑前端 UI 或按编号过滤
bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --api-only
bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --ui-only
bash tests/acceptance/r335b-tray-icon-and-quit/run.sh --filter T06
```
