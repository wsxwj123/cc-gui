# 电脑操控 computer use（内置 cua-driver）

CC-GUI 的电脑操控由内置的 [cua-driver](https://github.com/trycua/cua) 提供：每个会话一个嵌入式驱动守护进程，经能力清单限制可操作的应用、剪贴板、浏览器与主屏读取，模型通过 MCP 工具查看窗口元素、点击、输入、读写剪贴板与操作浏览器。默认在后台操作，不移动你的鼠标；需要前台操作时在面板里开启整体限时开关。

旧版引擎（自写 MCP server + Python helper）已在 r250 移除；下面的说明均指内置 cua-driver 这一套。

## 能力与工具

- **按会话嵌入式守护**：电脑操控处于「已安装」（`~/.claude-gui/cu-runtime/state.json` 的 `enabled:true`）时，后端在启动每个会话的命令行进程之前派生一个 cua-driver 守护进程，并只在那个会话里按 SDK `mcpServers` 注入两个 MCP：
  - `ccgui-computer-use`：stdio，命令为 `<驱动路径> mcp --embedded --socket <套接字>`（会话模型不收图片时追加 `--text-only`）；
  - `ccgui-cu-access`：stdio，提供 `request_access` 与 `list_granted` 两个确认卡工具。
- **清单按会话限制**：每次派生都生成与该会话当前授权一致的清单（v3）与策略（YAML）。不在清单里的工具调用返回 `Permission denied: tool '<名>' is outside the capability manifest`；资源越界返回 `structuredContent.refusal.code="bounded_resource_outside_manifest"`。清单在启动时固定，不缩减 `tools/list`。
- **默认后台 + 整体前台限时开关**：未开启前台开关时，输入类工具只允许 `delivery_mode: "background"`，`bring_to_front` 被策略拒绝；开启后全部开放工具放行。前台开关只能从面板打开，详见下文。
- **开放给模型的 41 个工具**（`mcp__ccgui-computer-use__<名>`，默认全部开放；开启「禁用内置浏览器工具」后排除其中 8 个浏览器工具，剩余 33 个）：
  `list_apps`、`list_windows`、`get_window_state`、`verify_state`、`launch_app`、`kill_app`、`bring_to_front`、`set_window_frame`、`invoke_menu`、`click`、`double_click`、`right_click`、`drag`、`type_text`、`press_key`、`hotkey`、`set_value`、`scroll`、`clipboard_read`、`clipboard_write`、`get_screen_size`、`get_desktop_state`、`get_cursor_position`、`move_cursor`、`check_permissions`、`get_accessibility_tree`、`zoom`、`page`、`get_browser_state`、`browser_prepare`、`browser_navigate`、`browser_click`、`browser_type`、`browser_select`、`browser_dialog`、`browser_pointer`、`start_session`、`get_session`、`end_session`、`get_guide`、`run_steps`。
- **不开放的 22 个工具**（经 SDK `disallowedTools` 从模型请求里移除；开启「禁用内置浏览器工具」时另并入 8 个浏览器工具，共 30 个）：`agent_display`、`set_agent_cursor_enabled`、`set_agent_cursor_motion`、`set_agent_cursor_theme`、`set_agent_cursor_badge`、`get_agent_cursor_state`、`health_report`、`get_config`、`set_config`、`browser_motion_policy`、`browser_set_input_files`、`browser_download`、`start_recording`、`stop_recording`、`get_recording_state`、`replay_trajectory`、`install_ffmpeg`、`list_sessions`、`run_script`、`check_for_update`、`install_extension`、`parse_visual_regions`。
- **禁用内置浏览器工具（`r297`）**：在授权面板开启「禁用内置浏览器工具」（`cu-disable-browser-tools-toggle`，写入 `grants.json` 的 `disableBrowserTools`）后，从开放清单、策略与 SDK `allowedTools` 排除 8 个浏览器工具（`get_browser_state`、`browser_prepare`、`browser_navigate`、`browser_click`、`browser_type`、`browser_select`、`browser_dialog`、`browser_pointer`）并并入 `disallowedTools`，清单 `resources.browser.profiles` 清空，同时暂停「允许使用已登录的浏览器」授权；模型经 `request_access` 申请浏览器时直接拒绝（`reason: "disabled"`），待决确认卡内的浏览器项也会在竞态下被剥离。开启属收窄权限无需面板凭证，关闭（重新放开 8 个浏览器工具）属扩权需 `x-cgui-grant-token`。开关状态接入会话复用键（`chatCompatKey` 的 `cuDisableBrowserTools`），切换后常驻会话进程下次发消息自动冷启重注入工具名单，即时生效。
- **自动化无头任务强制隔离（`r300`）**：定时自动化任务以 `headless: true` 运行，`cu-session.js` 的 `prepareProcess` / `sessionOptions` 钩子见 `headless === true` 直接跳过，不派生驱动守护进程、不向自动化会话注入两个电脑操控 MCP；`routes/computer-use-access.js` 同步跳过带 `automationRunId` 的回合生命周期事件。
- 开放/不开放两张名单同源，由 `server/computer-use/cu-tool-policy.js` 的锁定版本表派生（0.76.7 共 63 个工具，开放 41 + 不开放 22，无交集；开启 `disableBrowserTools` 时为 33 + 30）。`run_script` 另由 `CUA_DRIVER_DISABLE_RUN_SCRIPT=1` 从 `tools/list` 移除。

## 驱动来源与版本

- **随安装包内置**：版本锁在 `vendor/cua-driver.lock.json`（与 CC-GUI 适配的版本为 0.76.7）。
  - macOS：整个 `CuaDriver.app` 放在 `Contents/Resources/_up_/vendor/cua-driver/CuaDriver.app`，保留 Cua 原签名与公证票据；
  - Windows：`resources\_up_\vendor\cua-driver\cua-driver.exe`（连同压缩包内附带文件）。
  - 许可为 MIT，`vendor/cua-driver/LICENSE` 与 `THIRD_PARTY_NOTICES.md` 随包分发。
- **从源码运行**：执行 `node scripts/fetch-cua-driver.mjs` 下载并校验 SHA256，解压到 `vendor/cua-driver/`（该目录被 git 忽略，不进仓库）。
- **自备驱动**：设置环境变量 `CCGUI_CUA_DRIVER` 指向驱动的绝对路径（`source:"override"`）。与锁定版本不同时面板显示警告，但仍允许使用；目录查找顺序为 override → 包内 bundled → 仓库 `vendor/cua-driver/`（repo）。
- **驱动无效**：`CCGUI_CUA_DRIVER` 非绝对路径、执行 `--version` 启动失败/超时（2 秒）或非零退出、输出版本格式无法解析时，状态为 `CU_DRIVER_INVALID`（`driver.invalidReason` 为 `not_absolute` / `exec_failed` / `version_unparsable`），不注入两个 MCP，启用接口返回 409。找不到驱动时状态为 `CU_DRIVER_MISSING`。
- 运行时把遥测与更新检查关闭（`CUA_TELEMETRY_ENABLED=0`、`CUA_DRIVER_RS_TELEMETRY_ENABLED=0`、`CUA_DRIVER_RS_UPDATE_CHECK=0`），不调用 `telemetry disable`，不改用户自装 cua-driver 的设置。

## 系统授权与权限

- **macOS**：辅助功能与屏幕录制授权记在宿主 App 名下（Tauri 版为「CC-GUI」；从终端起后端时为终端 App 名，面板文案写 `check_permissions` 报告的真实 App 名）。驱动从不自行弹窗。
  - 面板「环境自检」调用 `check_permissions`（只读，不触发系统弹窗）。缺授权时卡片显示所缺项与「打开系统设置」「重新检测」按钮。
  - 「重新检测」会比较辅助功能/屏幕录制的当前结果与上次成功检测；有变化才重启全部在用会话的运行时（`lastRestartReason: recheck`），无变化不重启。
- **Windows**：没有 TCC 授权模型（自检里辅助功能/屏幕录制为 `ok:null`）。后端必须运行在已登录的交互式桌面会话中；Session 0（服务方式或 SSH 启动）会被拒，状态 `reason:"CU_SESSION_ZERO"`，卡片提示需要在桌面会话中运行。
  - 驱动是未签名可执行文件，随安装包解出的文件不带下载标记，一般不会触发 SmartScreen（待真机核实）。杀毒软件可能把输入注入判为可疑，自检失败时请将安装目录加入排除项；未提权的驱动操作不了以管理员身份运行的窗口。
- 自检接口：`POST /api/computer-use/doctor` 返回 `{ok, checks:{driver, runtime, accessibility, screenRecording, interactiveSession}, hostApp}`；macOS 缺授权时 `ok:false, code:"CU_PERMISSION_REQUIRED"`。

## 启动、启用与卸载

- **安装**：居中悬浮设置中心（左下角「设置」或 `⌘,`）→ 「集成 → 电脑操控」独立选项卡（`r352` 起已从 MCP 面板彻底分离）→ 「桌面操控(computer use)」内置卡片 → 「安装」（`POST /api/computer-use/enable {enabled:true}`）。启用只对**之后启动**的命令行进程生效：已打开的会话不注入电脑操控、也不被重启；新会话立即加载，旧会话需重开或该会话重新启动命令行后加载。单实例锁被另一个存活后端占有时（`CU_RUNTIME_LOCKED`），安装返回 409，卡片显示占用进程号。
- **卸载**：卡片 → 「卸载」（确认后 `POST /api/computer-use/enable {enabled:false}`）。顺序为：写 `state.json` 为 `enabled:false` → 清空「只这个会话」授权、全部未决申请按 `cancelled` 收尾 → 此后申请一律 409 `CU_ACCESS_DISABLED` → 结束全部守护进程并删除套接字、pid、manifest、policy 文件（**保留 `grants.json`** 供重装恢复）→ 不再向任何会话注入两个 MCP。已注入的 `ccgui-computer-use` 代理进程保持存活，但随后任何 `tools/call` 在 1 毫秒内返回 JSON-RPC 错误 `-32603`、不执行（E9 实测）。
- 单实例：同一用户只有一个后端持有 `~/.claude-gui/cu-runtime/lock`；后启动的后端不创建运行时，状态 `reason:"CU_RUNTIME_LOCKED"`，`runtimeLock` 给出锁主 `{pid, port, startedAt}`。已死锁主的陈旧锁可被下一后端接管。
- 运行时的重启在授权变化（面板、确认卡、前台到期、重新检测有变化）时发生：同一会话串行、100 毫秒窗口内多次触发合并为一次、全局重启逐个会话执行不并发；重启后对该会话所有在用命令行进程重连 `ccgui-computer-use`。命令行侧不自动重连，重启期间进行中的调用不会被重放。

## 确认卡与授权

模型第一次要操作某个应用（或剪贴板、已登录浏览器）时调用 `request_access`，CC-GUI 在该会话对话区底部弹出确认卡（「不打扰」「规划」两档不弹，直接拒绝并说明原因；其余权限档包括「自动」「放任」都弹）。`request_access` 与 `list_granted` 已加入 SDK `allowedTools`，命令行不另弹普通权限确认卡（E6 实测）。

- 卡片条目只有三种：应用、`读写剪贴板`、`使用已登录的浏览器（会带上你的登录状态）`。**不提供屏幕条目**；整屏读取只能由用户在面板的「应用授权」区块单独开启「允许读取主屏」（`cu-screen-scope-toggle`）。
- 按钮：「只这个会话」「以后都允许」「拒绝」，作用于卡上全部可授权条目；禁止项永远不批。
- 范围：
  - 「以后都允许」写入 `grants.json`；
  - 「只这个会话」只保存在后端内存，会话结束或后端重启后失效；
  - 批准后运行时按新授权重启，旧的 `snapshotId` 与 `element_token` 失效，模型需重新读取窗口状态。
- 不弹卡直接返回文本的情形：申请中的项目已全部获准、全部为禁止项、应用名找不到或匹配到多个同名应用（应用名大小写不敏感精确匹配，歧义时请用 bundle id 或可执行文件完整路径）。
- 永不超时与冷却：确认卡与排队中的申请均不设本地超时（`expiresAt` 为 `null`），持续等待直至用户作答、回合停止/失败、会话结束/删除、调用方取消/断连、电脑操控停用或服务停服；用户主动拒绝后 30 秒内，同一会话对同一批项目的再次申请直接返回冷却文本（取消不触发冷却）；同一会话同时只显示一张卡，后续申请排队，单会话未决上限 16 条、全局上限 64 条（超限返回 `429 CU_ACCESS_QUEUE_FULL`）。
- 授权面板（`CuGrants`，已安装时显示）提供以下能力与引导（含 `r288` 简化流程与 `r297` 浏览器隔离开关）：
  - **一键配置引导（`cu-quick-setup-btn`）**：展开勾选「允许全部普通桌面应用」「允许读取主屏」「前台操控」「读写剪贴板」「已登录浏览器」（开启「禁用内置浏览器工具」时浏览器项自动禁用取消），经一次确认批量生效；
  - **允许全部普通桌面应用（`cu-all-apps-toggle`）**：整体开关（写入 `grants.json` 的 `allApps`），开启后把系统已安装普通应用列表并入能力清单，无需逐个添加授权；四类禁止操控名单仍硬保护，清单外的绿色便携软件完整路径在 `request_access` 时仍走正常确认卡写入 `grants.apps` 避免死锁；
  - **从电脑选择程序…（`POST /api/computer-use/pick-app`）**：调用系统原生文件选择器添加应用（macOS 经 `osascript` 选 `.app` 自动读 `Info.plist` 取 `bundleId`；Windows 经 PowerShell STA 文件框选 `.exe` 或指向 `.exe` 的 `.lnk` 快捷方式并做真实文件与禁止名单校验；并发选择回 409 `CU_PICKER_BUSY`）；
  - 逐应用「以后都允许」、只这个会话的行（带会话标题徽标与撤销按钮）、「允许读写剪贴板」、「允许使用已登录的浏览器」、「禁用内置浏览器工具」、整屏读取开关与整体前台开关。扩权请求（含 `allApps: true`、`apps` 批量添加、关闭 `disableBrowserTools` 重新放开浏览器工具等）需带面板凭证头 `x-cgui-grant-token`（确认框与凭证均由面板提供）；撤销与收窄（开启 `disableBrowserTools`）不需要凭证。
- API 速查（接口前缀 `/api`）：`GET /computer-use/status`、`GET /computer-use/state`、`POST /computer-use/enable`、`POST /computer-use/grants`、`GET /computer-use/grants`、`GET /computer-use/apps`、`POST /computer-use/pick-app`、`GET /computer-use/app-info`、`POST /computer-use/doctor`、`POST /computer-use/open-settings`、`POST /computer-use/runtime/restart-all`、`GET /computer-use/runtime`、`GET /computer-use/access/pending`、`POST /computer-use/access/respond/:id`、`DELETE /computer-use/session-grants/:sessionId/:itemId`。

### 禁止操控名单

四类应用无论是否授权都不能被操控（面板与接口拒绝授权，`CU_APP_FORBIDDEN`；授权文件里即使有也会在读取/清单生成时剔除）：终端类、CC-GUI 自身、系统设置与脚本自动化工具、钥匙串与密码管理器。类别与示例以 `server/computer-use/forbidden-apps.js` 与 `forbiddenCategoryLabels()` 为准；匹配不区分大小写。Windows 侧整串与末段文件名先去掉尾部空格与点、统一 `/` 与 `\`，末段循环剥掉可执行/脚本扩展名（`.exe .com .bat .cmd .ps1 .psm1 .psd1 .vbs .vbe .js .jse .wsf .wsh .msc .scr .pif .hta .cpl .msi .lnk`），`~N` 形式的 8.3 短名按前缀与名单双向前缀匹配；应用申请只接受盘符绝对路径，UNC/设备路径、`..` 段与控制符一律拒绝，存在性按真实路径校验。这是已知高危的下限，名单不穷举。Windows 的 UWP（`ApplicationFrameHost`）/经典控制面板（`explorer`）托管窗口的身份判定待真机验证（见「Windows 待真机项」），不要授权 `ApplicationFrameHost.exe` 或 `explorer.exe`。

## 前台操控（整体限时开关）

- 默认**后台操作**：不移动你的鼠标；后台投递失败时驱动明确报错或返回拒绝，不会自动改成前台。
- 「允许前台操控」是**整体开关**（`CuGrants` 顶部 `cu-foreground-toggle`）：开启后所有已获准的应用都可切前台、移动真实鼠标。开启前确认框写明时长与后果。
- 时长 5–240 分钟，默认 60 分钟；面板显示的「还剩 N 分钟」按 `expiresAt` 实算。到期后自动关闭并重启全部在用会话的运行时（`lastRestartReason: foreground-expire`）。
- 只能从面板开启或关闭（`POST /api/computer-use/grants {foreground:{granted, minutes}}` 需面板凭证；按应用传 `foreground` 字段返回 400「前台操控已改为整体开关，请使用 foreground 字段。」）。模型不能申请前台。
- 实现依靠驱动的策略文件（`CUA_DRIVER_POLICY_FILE`）：关闭时把 15 个含 `delivery_mode` 的工具约束为只允许 `background`（其中带 `scope` 参数的 7 个工具同时约束 `scope` 只允许 `window`，`run_steps` 禁止 `foreground_fallback`），`bring_to_front` 列入 `deny.tools`；开启时放开全部 41 个开放工具。策略文件是前台开关的唯一执行点。
- 跨重启恢复：后端启动读到 `foreground.granted:true` 且 `expiresAt` 未到期，按剩余时间继续计时（不延长）；已到期或无法解析则写回关闭状态（写回前备份为 `grants.bak.json`）。

## 第三方模型会话

- 面板开关「第三方模型会话也加载电脑操控（每次请求约多 2.7 万 token）」对应 `state.json` 的 `thirdPartyLoad`，**默认开**，可在电脑操控卡片里关闭。
- 第三方模型会话关闭了工具搜索，41 个工具定义每次请求全量进入请求（E8 实测：41 个 MCP 工具序列化约 111,709 字符，约 27,927 token @4 字符/token）；用不到时关掉即可。
- 官方模型会话沿用命令行工具搜索行为；注入 stdio MCP 不关闭工具搜索。

## 数据文件位置与格式

目录 `~/.claude-gui/cu-runtime/`（目录权限 0700，文件权限 0600；目录按登录用户家目录解析，不受 `$HOME` 影响）：

- `grants.json`（v2）：
  `{"version":2,"allApps":{"granted":false,"grantedAt":null},"screenScope":{"granted":false,"grantedAt":null},"clipboard":{"granted":false,"grantedAt":null},"browserProfile":{"granted":false,"grantedAt":null},"disableBrowserTools":{"granted":false,"grantedAt":null},"foreground":{"granted":false,"grantedAt":null,"expiresAt":null},"apps":{"<bundleId 或 exe 绝对路径>":{"name":"<名>","grantedAt":"<ISO>"}}}`
  - 读到旧版 v1 时只在内存迁移：应用与 `screenScope` 保留，各应用的 `foreground` 丢弃，禁止项剔除；**仅读取不写盘**。首次写回前把原文件逐字节备份为 `grants.v1.bak.json`（已存在不覆盖），备份失败则中止写回。
- `state.json`：`{"enabled":false,"thirdPartyLoad":true,"migratedFrom":null}`；`migratedFrom` 取 `null` 或 `"mcp-user-registration"`。
- `lock`：`{"pid":n,"port":<后端端口>,"startedAt":"<ISO>"}`，单实例目录锁；先在同目录临时文件写满并 fsync，再硬链接原子发布（不支持硬链接的文件系统回退 O_EXCL 直写），持有后端退出时删除。无法解析的损坏锁不立即删除：只有 mtime 年龄达到 2 秒才可删除；年龄不足时等待重读（总等待不超过约 2 秒），仍不足且未变为有效锁按被占用处理（`CU_RUNTIME_LOCKED`），不删除锁文件。
- `panel-token`：仅原生桌面应用宿主（由 Tauri 外壳启动后端）写入，内容为面板凭证加换行，权限 0600；外壳经原生 IPC 交给页面。后端收到结束信号正常退出时删除该文件；强杀或崩溃残留的旧文件在下次启动先被清除再写入本次新凭证，旧凭证随旧进程失效。
- `grants.bak.json`：前台到期清理写回前的上一次备份（不碰 `grants.v1.bak.json`）。
- 每个运行时的文件在 `s/` 下，按会话短号命名（完整会话编号的 SHA-256 前 12 位十六进制；被另一存活运行时占用时追加 `-<4 位随机十六进制>`）：
  - macOS 端点为 `s/<base>.sock`（路径须短于约 104 字节）；Windows 端点为命名管道 `\\.\pipe\ccgui-cu-<base>`，没有 `.sock` 文件；
  - `s/<base>.pid`：`{"pid":n,"exe":"<路径>","startedAt":"<ISO>","sessionId":"<完整会话编号>","backendPid":n,"backendStartedAt":"<ISO>"}`；
  - `s/<base>.manifest.yaml` 与 `s/<base>.policy.yaml`：本次运行时的能力清单与策略（清单 v3，启动时固定）。
  - 会话（最后一个命令行进程）结束时删除这些文件；SIGTERM 或父进程死亡后残留的套接字由后端删除后再派生新进程。启动清理只结束 pid 文件记录的父后端已不存活、且可执行路径与记录一致的进程。

## 旧用户级登记迁移

旧版曾把 `ccgui-computer-use` 注册到 `~/.claude.json` 的用户级 `mcpServers`。新版改为按会话注入、不再写 `~/.claude.json`，并在后端每次启动时后台尝试一次迁移：

1. 若 `~/.claude.json` 的 `mcpServers['ccgui-computer-use']` 存在且 `state.json` 的 `migratedFrom` 为空，执行 `claude mcp remove -s user ccgui-computer-use`（`claude` 路径沿用本仓统一解析器，超时 10 秒，不读取/打印配置文件内容）。
2. **仅退出码为 0** 才写入 `migratedFrom:"mcp-user-registration"`；成功后 `GET /computer-use/status` 的 `legacyRegistration` 变为 `false`。
3. 命令不存在、非零退出或超时：保持 `migratedFrom:null`，不阻塞启动、不抛错，在服务日志记一行 `[cu-legacy] …` 失败原因，`legacyRegistration` 保持 `true` 并在下次启动重试。旧登记留在 `~/.claude.json` 但不会被 CC-GUI 注入使用；用户仍可照常启用电脑操控。
4. 已迁移过不再重复调用。在终端里直接运行 `claude` 不再带 CC-GUI 的电脑操控（确认卡只能在 CC-GUI 页面里弹出）。

## 回退到旧版

旧版代码读到 v2 格式的 `grants.json` 会按无授权处理（不回退读备份、不报错、不删文件），因此回退旧版前需要恢复备份并停用新版：

1. 在电脑操控面板点「卸载」，确认没有运行时在跑（卸载会保留 `grants.json`）；
2. 若 `~/.claude-gui/cu-runtime/grants.v1.bak.json` 存在，把它拷回 `grants.json`（覆盖）；没有该备份则旧版将没有任何授权，需重新授权；
3. 再运行旧版 CC-GUI 并按旧版说明使用（旧版会重新写自己的用户级 MCP 登记；重新升级到新版时启动迁移会再移除它）。

注意：旧版只认识 v1；`grants.v2` 中的剪贴板、浏览器与整体前台开关不对旧版生效；回退后新版按会话注入的电脑操控自然消失。

## 日志、错误码与排错

服务日志（server.log）里的相关前缀：

- `[cu-runtime] restart session=<短号> reason=<grant|session-grant|foreground-on|foreground-expire|recheck>`：运行时重启审计；
- `[cu-access] session=<短号> decision=<session|always|deny|timeout|cancelled> items=<kind:id,…>`：确认卡决定审计；
- `[cu-grants] …`：授权写入/撤销/被拒的审计行（凭证值不写入日志，bundleId 等值截断转义）；
- `[cu-legacy] …`：旧用户级登记迁移结果/失败原因；
- `[cu-driver]`、`[cu-control]`、`[cu-route]`、`[cu-session]`：驱动解析、控制层、路由、会话注入的异常记录。

错误码（HTTP 响应 `code`；模型侧 `structuredContent.code` / `refusal.code`）：

- `CU_DRIVER_MISSING`：未找到电脑操控驱动（cua-driver）。
- `CU_DRIVER_INVALID`：电脑操控驱动无法使用：<原因>。
- `CU_RUNTIME_START_FAILED`：电脑操控运行时启动失败：<原因>。
- `CU_RUNTIME_LOCKED`：电脑操控运行时被另一个 CC-GUI 实例（进程 <pid>）占用。
- `CU_SESSION_ZERO`：电脑操控需要在已登录的桌面会话中运行。
- `CU_ACCESS_TOKEN_INVALID`：访问令牌无效（`ccgui-cu-access` 与后端之间的会话令牌）。
- `CU_ACCESS_NOT_FOUND`：这条申请已结束或不存在。
- `CU_SESSION_GONE`：会话已结束。
- `CU_ACCESS_DISABLED`：电脑操控已停用。
- `CU_PICKER_BUSY` / `CU_PICK_FAILED` / `CU_UNSUPPORTED_PLATFORM`：原生程序选择器已有打开实例、拉起失败或当前平台不支持。
- `CU_INVALID_ARGUMENT`、`CU_APP_FORBIDDEN`、`CU_GRANT_FORBIDDEN`、`CU_WRITE_FAILED`、`CU_PERMISSION_REQUIRED` 沿用原有含义与文案。
- 模型侧不再出现旧引擎的 `CU_APP_NOT_ALLOWED`、`CU_FOREGROUND_CONSENT_REQUIRED` 等错误码；工具不在清单或资源越界时收到驱动原生拒绝（文本与 `refusal.code` 见上文）。

常见现象与处理：

| 现象 | 原因 | 处理 |
|---|---|---|
| 卡片提示「未找到电脑操控驱动」 | 从源码运行未取包，或 `CCGUI_CUA_DRIVER` 指错 | 执行 `node scripts/fetch-cua-driver.mjs`，或修正 `CCGUI_CUA_DRIVER` |
| 卡片提示「电脑操控驱动无法使用」 | 覆盖路径非绝对路径、驱动启动失败/超时或版本输出无法解析 | 检查 `CCGUI_CUA_DRIVER` 指向的可执行文件；看 `driver.invalidReason` |
| 卡片提示运行时被另一个实例占用 | 同用户另有一个存活 CC-GUI 后端持有 `cu-runtime/lock` | 关闭另一个实例；开发调试双后端请用不同的隔离家目录 |
| 卡片提示缺少系统授权（macOS） | 宿主 App 未被授予辅助功能或屏幕录制 | 点「打开系统设置」授权后点「重新检测」 |
| 卡片提示 Session 0（Windows） | 后端在服务/SSH 会话中运行 | 在已登录的桌面会话里启动 CC-GUI |
| 模型调用工具报 `Permission denied: user policy…` / `outside the capability manifest` | 清单/策略按当前授权拒绝（前台关闭时的输入工具、未开放工具、未获准资源） | 在面板授权相应应用/剪贴板/浏览器，或开启前台开关；整屏读取只能从面板开启 |
| 模型调用 `get_desktop_state` 被拒 `bounded_resource_outside_manifest` | 未开启「允许读取主屏」 | 在面板「应用授权」里开启整屏读取；模型不能申请 |
| 会话调用工具返回 `reconnecting to daemon: no Cua Driver daemon listening…` | 电脑操控已卸载、驱动无效或运行时被停止 | 重新安装/修正驱动；已打开会话需重开后才会重新注入 |
| 模型申请一直没出确认卡 | 处于「不打扰」或「规划」档；或应用名不存在/有歧义/全部已获准 | 切换权限档；用 bundle id 或可执行文件完整路径重试 |
| 撤销或开启前台后某会话仍按旧授权运行 | 运行时重启中或该会话被占用 | 稍等重启完成；面板「重新检测」或重启会话 |

## 已知边界与 Windows 待真机项

- **安全机制与边界（r250 安全修复）**：
  - 面板凭证只给原生桌面应用窗口持有：Tauri 外壳启动后端时写入 `panel-token`，页面经原生命令读取；非桌面宿主（开发、测试、旧验收自起后端）才经 WebSocket 连接下发凭证帧。普通浏览器页面（包括模型自带浏览器工具打开的页面）拿不到凭证，无法批准确认卡或修改授权。
  - 桌面宿主下的窗口凭证门：由原生桌面应用拉起的后端（环境变量 `CGUI_TAURI=1`）对本机回环地址发出的所有 `/api` 请求与 WebSocket 握手要求窗口凭证（与面板凭证同一枚，经仅同源路径 Cookie `cgui_wt` 或请求头传递，查询参数 `wt` 仅作测试与诊断备用、原生窗口不把凭证放进 URL；原生窗口取得凭证后自动写入 Cookie 并给同源接口请求补请求头；每次建立 WebSocket 连接（含断线重连）前重新经原生命令读取凭证并覆盖 Cookie，后端重启更换凭证后自动跟上）。模型自带浏览器工具或本机普通浏览器页面因此除登录页与健康检查所需端点外访问不到任何业务 API，也无法建立 WebSocket（内置终端同样不可用）；静态页面外壳可加载但拿不到数据。登录页所需的 `/api/login`、`/api/auth-status`、健康检查 `/api/health` 与桌面外壳探测本机构建用的 `/api/bots/available`（只返回几个布尔值）放行；已设访问密码时，经密码登录的本机浏览器凭有效登录 Cookie 照常放行；远程访问继续走既有密码闸。非 Tauri 宿主（从源码直接运行 `node server/index.js`、浏览器打开开发地址或旧验收自起后端）不设此门。Tauri 外壳在端口上已有健康且版本相符的后端时会复用：若那是手动从源码起的非 Tauri 后端，仍保留非 Tauri 行为（无窗口凭证门）；只有外壳自己拉起的后端才有该防线。
  - 桌面宿主下，管理端点 `POST /computer-use/enable`、`POST /computer-use/doctor`、`POST /computer-use/runtime/restart-all`、`POST /computer-use/pick-app` 与 `GET /computer-use/access/pending` 要求 `x-cgui-grant-token` 请求头（不通过返回 403 `CU_GRANT_FORBIDDEN`）；确认卡批准与授权扩权（含关闭 `disableBrowserTools`）同样要求凭证。拒绝、撤销与收窄（开启 `disableBrowserTools`）类操作不需要凭证。待决列表支持可选 `sessionId` 查询参数只返回该会话的条目。
  - 驱动子进程只继承基础系统键白名单（`PATH`、`HOME`/`USERPROFILE`、`TMPDIR`/`TEMP`、系统根与区域设置等）与 `CUA_FAKE_` 前缀（锁定验收夹具的假驱动使用这一命名空间）；其它 `CUA_` 键一律不从启动环境继承，包括驱动自身的配置键（`CUA_DRIVER_POLICY_FILE`、`CUA_DRIVER_CAPABILITY_MANIFEST_FILE`、`CUA_DRIVER_*`，以及 `CUA_HOME`、`CUA_LOG`、`CUA_TELEMETRY*`、`CUA_VNC_*` 等），serve 所需的 `CUA_DRIVER_*` 键由后端显式写入；其它变量（`ANTHROPIC_*`、SSH 代理、云凭证、代理口令、`CCGUI_*` 等）一律不继承；三个遥测/更新开关始终强制关闭。启动环境里预先设置的 `CUA_DRIVER_*` 等键因此不会影响驱动（残余：同用户进程直接改授权文件或替换驱动二进制不在本防线范围，见上文同用户进程边界）。
  - 运行目录与父目录校验为真实目录、非符号链接、属主为当前用户，权限 0700；文件 0600；写盘用同目录临时文件原子替换。
  - 通用文件接口（`/api/files/*`）拒绝整个 `~/.claude-gui/cu-runtime` 子树（含 `panel-token`、授权文件、锁与运行时描述；按真实路径比较，大小写不敏感平台归一化，HOME 为符号链接时也按真实路径判定），否则同源页面可经文件读接口读出 `panel-token`；`/api/file/open`、`/api/file/revert` 与文件恢复接口也复用同一目录判定并拒绝运行目录。后端收到结束信号正常退出时删除 `panel-token`；强杀或崩溃残留的旧文件在下次启动先被清除再写入本次新凭证，旧凭证已随旧进程失效。同用户进程（例如用户自己开的终端）仍能读该目录，这属于既有的同用户进程边界（同用户进程也能直接改授权文件），`panel-token` 文件仅作为原生外壳经 IPC 取凭证的传输媒介。
  - 确认卡的理由与应用名展示前清洗：剔除非空白控制符、格式符（含 bidi 与零宽字符）与行/段分隔符，折叠空白并按 200 字截断；React 文本渲染不变。授权文件与授权面板里的应用名在写入与读取规范化时按同一口径清洗（仍截断最多 200 码点）。
  - Windows 路径与禁止名单已按上节加固（拒绝 UNC/设备路径与 `..`、真实路径与存在性校验、扩展名与 8.3 短名匹配）；管理端点 `app-info` 与 `grants` 写入同样走这套路径校验（解析失败按参数错误拒绝，解析前不做文件系统访问），仍需 Windows 真机验证（任务 #11）；macOS 的辅助功能/屏幕录制授权归属与同用户进程边界同理不变。
- 不在本运行时启动过、也未调用 `launch_app` 的既有应用，没有开放工具直接枚举其 pid/window；模型可先 `launch_app` 取得 `pid`、`window_id` 再读窗口/点击（E1 实测）。
- `kill_app` 的「本运行时启动」证明绑定 MCP 会话；跨 MCP 连接或重启后可能返回 `foreign_process_termination_denied`。后端清理残留进程按 pid 文件直接发信号，不依赖 `kill_app`。
- `mcp` 代理在无守护进程或套接字缺失时立即退出；卸载后已启动的代理保持存活、调用立即报错不挂起（E9 实测）。
- 清单与策略按锁定的 0.76.7 工具表（`cu-tool-policy.js`）生成，运行时未读取驱动 `tools/list`：使用自备或版本不符的驱动时仅开放表中 41 个工具，策略未覆盖的新工具默认拒绝；若新版本给表内工具新增 `delivery_mode`、`scope` 或 `foreground_fallback` 参数，不保证被前台关闭策略约束（面板已显示版本不符警告）。
- 授权文件与同用户进程不在防线内：直接修改 `grants.json` 可绕过面板凭证；禁止名单在读取与清单生成时仍会剔除禁止项。模型若有 Bash，可直接运行别的程序，不走 MCP 授权闸——这是既有边界。
- macOS 的辅助功能/屏幕录制授权记在宿主 App 名下；外层签名变化或从终端/App 不同方式启动时，授权归属随之改变，需重新授权。
- **Windows 待真机验证清单**（本机 macOS 未跑，以下项目不作已通过承诺，详见 `.devflow/r250-cu-embed-PLAN.md` §8 的 12 条）：
  1. `serve --socket \\.\pipe\…` 与 `mcp --socket` 连通、`--embedded` 参数被接受；
  2. 重启后旧命名管道的残留行为与是否需要删除；
  3. Session 0 拒绝时的报错在面板显示；
  4. 安装后首次派生的 SmartScreen/Defender 反应；
  5. 清单 `executable:` 路径大小写与反斜杠匹配规则；
  6. UWP 应用（`ApplicationFrameHost`）的身份判定；
  7. 终端类禁止项（cmd、powershell、wt）实际被拒；真实路径解析、8.3 短名（如 `cmd~1.exe`、`powersh~1.exe`）与尾随点/空格写法均命中禁止名单，UNC/设备路径（`\\server\share\...`、`\\?\...`）在应用申请时被拒绝；
  8. 剪贴板单独批准；
  9. 前台策略的开关与到期；
  10. 管理员窗口操作失败时的提示；
  11. 卸载 CC-GUI 后无残留进程；
  12. 国内网络下首次启动无外联（E3 的 Windows 复测）。
- 驱动策略层对真实前台输入只验证到“放行后到达清单/目标层”，真实向窗口发送前台输入的端到端行为随真机验收核对。
