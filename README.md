# CC-GUI

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/wsxwj123/claude-gui/releases/latest"><img src="https://img.shields.io/github/v/release/wsxwj123/claude-gui" alt="Release"></a>
  <a href="https://www.npmjs.com/package/@wsxwj123/cc-gui"><img src="https://img.shields.io/npm/v/%40wsxwj123%2Fcc-gui" alt="npm"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey" alt="Platform">
  <a href="https://github.com/wsxwj123/claude-gui/stargazers"><img src="https://img.shields.io/github/stars/wsxwj123/claude-gui?style=social" alt="Stars"></a>
</p>

<p align="center"><a href="README.en.md">English</a> | 中文</p>

**CC-GUI 是 [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI 的本地图形外壳**:一个 Tauri 桌面应用 + 浏览器界面 + 手机友好布局。浏览并续接会话、分屏对比、图形化批准权限与计划,还能经 Tailscale 等私有网络在手机上接管正在跑的会话。

> **English**: CC-GUI is a fully local graphical shell for the Claude Code CLI — a Tauri desktop app, a browser UI, and a mobile-friendly layout. Zero telemetry: every session runs through the `claude` CLI on your own machine. Split-screen sessions with per-pane model/permission, third-party provider switching, graphical permission & plan-review cards, subagent visualization, skills marketplace, and phone takeover over a private network.

<p align="center">
  <img src="docs/screenshots/hero.png" alt="CC-GUI 主界面" width="880"><br>
  <em>主界面:顶栏一排即全部能力——模型 / 思考强度 / 权限模式 / Provider 切换,以及分屏、文件、审查、监控、Agent、用量、技能、MCP 工具等面板入口</em>
</p>

---

## 为什么是 CC-GUI

- **纯本地、零遥测** —— 不收集任何数据,所有会话都走你自己机器上的 `claude` 进程,没有云、没有账号、没有中间人
- **分屏多会话** —— 多窗格并排,每个窗格独立的模型 / 权限模式 / 思考强度
- **任意 Provider** —— 官方订阅 + DeepSeek、通义 Qwen、Kimi、GLM、Grok、OpenAI 兼容等第三方中转一键切换
- **图形化权限与计划审查** —— 权限请求、`ExitPlanMode` 计划卡、`AskUserQuestion` 选项卡全部可视化批准
- **子代理与后台任务可视化** —— Task 子代理运行流、后台任务、`claude` 进程一屏监控
- **技能与插件生态** —— 多源技能市场、从任意 GitHub/Gitee 仓库导入、MCP 管理精确到单工具
- **手机也能用** —— 私有网络 + 访问密码,浏览器加到主屏幕即近原生体验

---

## 功能一览

`claude` CLI 能做的都做成可视化,再加上终端天生没有的外壳体验。

**对话与会话**
- 浏览、续接、新建会话,富文本渲染(Markdown / LaTeX / 代码高亮)
- **分屏对比与单屏宽度调节** —— 1–6 窗格并排跑不同会话,各自独立模型 / 权限模式 / 思考强度;超出视口时连续横向自由滚动(不再折成标签条,切聚焦窗格自动平滑对齐);单屏对话视图支持拖动消息流左右边界自由调宽并持久化记忆
- 工具调用卡片(Bash / Read / Edit / Web / Task / Skill,可折叠带 diff)、子代理运行可视化
- **计划审查卡 & 问题选择卡** —— 图形化批准计划、选择选项(`ExitPlanMode` / `AskUserQuestion`)
- `@` 引用选择器(插入文件,或把别的会话摘要引进来)、斜杠命令补全(内置 + 项目级)、输入预测、消息排队 / 停止 / 召回、微信式紧凑聊天模式
- 首页新建会话的输入框与会话内输入框同一套能力:同样支持 `/` 斜杠命令与 `@` 文件引用
- 上游返回 `400 Content Exists Risk`(DeepSeek 的内容审核拒绝)时,错误气泡下给出说明与两个动作:「回退到该工具输出之前并继续」与「新开会话」
- **跨会话消息** —— 会话之间可以互发消息、交代任务(模型用专门工具发送);收到的消息可设为先收卡片或自动处理,界面有转发按钮、收件箱和侧栏提示;总开关默认关闭,关掉即完全不生效
- **长会话按需加载** —— 打开会话只加载最新 120 条,顶部「加载更早」按需往前取(最多保留末尾 2000 条);费用、工具次数、模型统计按整段会话计算
- **粘贴乱码自动还原** —— 从终端或日志复制来、UTF-8 被当成 MacRoman / CP1252 显示的乱码(如 `‚úª`、`ÂΩìÂâç…`),粘进输入框时自动还原;正常外文和 Mac 的 Option 键符号原样保留。「UTF-8 被当成 GBK 显示」这类本身含汉字的乱码不在还原范围
- 官方接口因会话历史里有空段落(多见于第三方 provider 跑过的会话)而拒收时,错误气泡下给出「体检与清理」:先备份原文件,再删掉空段落

**模型与 Provider**
- 每窗格独立切换模型与思考强度;切换 Provider(官方订阅 + 大量第三方中转:DeepSeek、通义 Qwen、Kimi、GLM、Grok、OpenAI 兼容等)
- 自定义 Provider 增删改(拉取模型列表、测连接);1M 上下文默认;上下文占用徽章实时显示
- 思考强度档位按各模型实测表判定;模型 id 不在表内时,按去掉尾段的基名回退,并在思考强度下拉里注明按哪个基名判定
- 上下文徽章的分母优先取 GUI 侧设置的窗口,弹层显示该分母的来源(手填 / 实抓 / 规则表 / 联动 / CLI 自报)
- 第三方 provider 下,插件、hook、旧脚本里写死的 `claude-*` 模型名由本地代理换成当前在用的模型再转发,不再被上游以 400 拒绝

**缓存命中**
- 设置 → 缓存优化(静态系统提示快照、关闭 ToolSearch、MCP 阻塞连接)对第三方 Provider 默认开启;Anthropic 兼容与 OpenAI 兼容两条通道实测第 2 轮起命中率在 97% 以上
- 会话标题行、手机顶栏与每条回复末尾显示本轮命中率;上下文徽章弹层显示平均命中率

**权限与规划**
- 六档权限模式(default / acceptEdits / plan / 自动 / 不打扰 / bypass)可中途切换;图形化权限弹卡;权限规则页(支持实时校验、行内编辑、面向 `deny`/`ask` 的 MCP 参数级规则构造器 `mcp__<server>__<tool>(<param>:<pattern>)`、Windows 盘符歧义提醒与全链路运行时权限收紧)
- **「自动」档与拦截操作卡** —— 由审核模型逐条判定工具调用,能安全执行的直接执行,分类器未覆盖时经 `askWhenAutoModeCannotCheck` 自动转人工确认卡(尊重 `suppressAlwaysAllowRule`);发生显式拦截时在对话区弹出交互操作卡,支持「仅本次放行并续跑 / 始终放行并续跑 / 拒绝」,服务端采用一次性参数指纹令牌、防死循环熔断与永久权限规则白名单校验;官方 provider 直接可用,第三方 provider 在「设置 → 权限」里打开(可指定审核模型),第三方下的危险命令仍强制确认
- **不打扰档** —— 只读操作与已勾选自动执行的 MCP 直接执行,其余一律拒绝且不弹窗
- 权限卡显示判定理由;操作被拒时在消息流留下说明行(含被拒工具与原因)
- **MCP 表单卡** —— MCP 服务器请求输入时弹出表单(文本 / 单选 / 开关 / 数字),提交后原样回传
- **拒答重试卡** —— 模型拒绝请求时提供"换备用模型重试 / 修改提问"两个选项

**MCP 与插件**
- MCP 服务器管理(增删、连通性测试、OAuth 登录、启停、编辑)+ **单工具级启用 / 禁用 + 查看工具列表**;连接失败自动透出远程 JSON-RPC `Server message`,活会话暴露的 MCP Skills(`server:skill`)自动接入 `/` 斜杠补全菜单;新增/更新走标准输入通道避免命令行暴露凭据
- 官方插件一键安装(启停 / 更新 / 删除),支持从公网 `https://` 与 `git@` Git 仓库直装(含 `#ref`、预检确认与 SSRF 校验)及 `reloadPlugins` 安全热重载,自动同步进所有 agent
- **电脑操控(computer use)** —— 内置 cua-driver,每会话一个受限守护进程,让会话查看窗口元素、点击、输入、读写剪贴板与操作浏览器(macOS / Windows);提供一键基础授权引导、全部普通桌面应用放行开关与系统原生程序选择器,默认后台操作,会移动真实鼠标的「前台操控」为整体限时开关;支持独立开启「禁用内置浏览器工具」(自动失效会话复用键即时生效),定时自动化任务强制隔离不注入;用法见 [docs/computer-use.md](docs/computer-use.md)

**技能(Skills)**
- 技能市场(多源)+ 从任意 GitHub / Gitee 仓库导入;本机技能添加 / 归档 / 删除

**生图**
- 生图配置与文本 Provider **完全分开**,独立增删改,存 `~/.claude-gui/image-providers.json`,**不写入 `settings.json`**
- 支持三种上游形态:OpenAI 图像接口、Gemini 图像接口,以及以 chat 接口返回图片的中转
- 每个生图 Provider 各自填写接口地址、密钥、模型、尺寸与保存目录。保存目录必须是已存在且可写的绝对路径
- 出图后自动落盘到该目录并在界面内预览;可在系统文件管理器中定位该文件
- **Midjourney 通用层** —— 风格化 / 混乱度 / 种子 / Raw / Draft / 参考权重等参数统一编译成提示词末尾的 `--flag`,按所选版本显隐;支持 apimart 与 midjourney-proxy 两种协议;垫图、角色参考、风格参考三类参考图随请求发送;放大层用 ←/→ 在已完成的图之间切换;8.x 提供高清(HD)选项

**皮肤与媒体桥接**
- 内置 5 套原创带轻量交互特效的 T2 皮肤与 15 套双态精选主题色板;支持导入 zip / `.cguiskin` 皮肤包或粘贴 `skin.json` 文本,可随时删除
- 两种层级:**T1 声明层**只含 `skin.json` 与图片资源(颜色、圆角、阴影等 41 个变量 + 明暗两套背景图);**T2** 允许附带脚本,载入前经静态校验
- 皮肤经 `data-cgui` 语义锚点定位界面元素(清单随面板里的 AI 提示词给出;承诺跨版本稳定,不挂随重构变动的类名)
- 面板内可**复制 AI 提示词**:将规范、可用变量、图标语义名与锚点清单生成为一段提示词,交给 AI 直接产出可导入的自定义皮肤包
- **跨平台系统媒体控制与滚动歌词桥接** —— 内置零配置媒体状态读取、播控(播放 / 暂停 / 切歌与一键唤起客户端)与免登滚动歌词;macOS 端采用第三方播放器菜单栏精准优先通道 + 随包原生 `darwin-media-key` 辅助程序与 8 档活跃播放器优先级排序(不抢焦点、不被空闲 Music.app 截胡);向 T2 皮肤暴露只读冻结宿主对象 `window.__cguiMedia`(零订阅零轮询、卸载自动清理)
- 安全限制:解包前按清单拒绝符号链接、硬链接与路径穿越,并限制条目数与体积;SVG 按白名单清洗(拒 `script` 与外链);带脚本的皮肤经黑名单静态校验后才载入

**文件、制品与代码**
- **会话制品(Artifacts)抽屉** —— 与文件审查面板分工,仅收录 3 类交付物:规划计划书(`ExitPlanMode` 与 `~/.claude/plans/` 只读白名单)、对话内 5 类独立可预览代码块(`html` / `svg` / `mermaid` / `jsx` / `tsx`)、本会话首次新建的 8 种交付文档(`.md` / `.mdx` / `.markdown` / `.html` / `.htm` / `.svg` / `.mmd` / `.mermaid`);内置 Markdown H1–H4 自动目录(TOC)与阅读进度高亮(ScrollSpy)、全离线零 CDN 的 React 19 / JSX / TSX 安全预览沙箱、多版本 Diff、回跳对话回合,以及 4 处区域独立拖拽调宽/调高记忆
- 文件浏览器(浏览 / 编辑 / 删除可撤销 / 用默认 App 打开;**PDF、HTML 预览**)
- 回滚与审查(按提问回到检查点,文件按命令行自己的备份还原,也可只还原文件或单个文件)、Diff 查看、上传、Git 集成、Worktree

**会话管理与自动化**
- **侧栏置顶、多维筛选与批量删除** —— 侧栏顶部独立「置顶」栏目(同时支持置顶单个会话与整个工作区文件夹);视图菜单支持按活跃时间 / 仅看运行中或待处理 / 仅看已归档筛选及「显示自动化会话」开关;支持跨工作区批量多选删除会话(保留删除锁与在跑回合保护)
- **定时自动化任务与收件箱** —— 支持按周、固定间隔或一次性(按所选 IANA 时区墙钟调度)在指定工作区或隔离 Worktree(新建 / 复用)中无人值守执行任务;默认暂停保护、默认开启 `permissions.denyInsteadOfPrompting`(单任务可关)、支持一键立即试跑与中途取消;内置自动化收件箱回看产出摘要与清理隔离工作树,执行时强制隔离禁用电脑操控工具
- **工作流断点续跑与子代理控制** —— 失败或中断的工作流支持一键断点续跑(自动跳过已完成步骤),支持不中断主会话单独停止指定运行中子代理;历史已结束普通子代理可在抽屉底部保留原上下文继续追问
- **记忆面板 Git 根目录对齐与超限告警** —— 自动记忆对齐 CLI Git 主仓根目录与 linked worktree 规则,`MEMORY.md` 超过 200 行或 25,000 字节时标红提示截断告警;设置页支持「禁用模型响应压缩」开关(CLI 与两路本地代理双端生效)
- **多宿主并发冲突与跨 Provider 续接提醒** —— 多窗口/多设备同开同一会话或检测到外部进程写入当前会话时在顶部提示并提供一键刷新;切换 Provider/账号(含本地回环代理上游)后续接旧会话时弹出温和提醒,支持一键「新建会话」或按会话与环境指纹持久「忽略」
- 自定义标题、归档、自动标题、会话分叉、定向压缩与 trim、单轮花费上限;自定义标题写入会话记录,终端 `claude --resume` 的选择器同步显示
- **目标(`/goal`)状态可见** —— 会话头显示"目标进行中",自动续跑与目标达成在消息流中留痕
- 定时任务(`/loop`)进入命令表;建过定时任务的会话进程保活,不被闲置回收
- **会话常驻进程** —— 回合结束后保留命令行进程,同会话的下一条消息直接复用,省掉每回合约 5 秒的冷启动;空闲回收时长可设(15 分钟到 4 小时,或不回收)
- **静默超时** —— 起过子代理的回合,子代理结束后上游长时间没有输出(部分第三方 provider 偶发)时,按设置自动结束回合或只提示(5 / 10 / 20 分钟,或只提示不结束)

**监控与用量**
- 监控面板(当前对话 Task / 后台任务 / 后台代理 / 本机 Claude 进程)、用量统计与 `/insights` 报告、进程面板
- **等待原因细分** —— 后台代理阻塞时显示等待类型(等待授权 / 等待输入 / 弹窗 / 沙箱 / 队友)与具体需求
- **后台代理权限应答** —— 派发时可选权限档;选逐项确认时,代理的授权请求以权限卡形式送到界面,应答后代理继续执行
- **子代理实时正文** —— 子代理的思考与回复实时进入监控面板;长任务附 AI 进度摘要

**等待提醒**
- 系统通知(窗口不在前台时,权限请求与后台代理等待会发系统通知;含去重与频率上限,可在设置关闭)
- Dock 角标与窗口标题计数(仅统计等待处理的事项)
- 记住窗口大小、位置和最大化 / 全屏状态(重开应用时恢复)

**远程访问**
- 经私有网络(Tailscale 等)用手机访问,需访问密码;手机端接管某个会话

**更新与环境**
- GUI 自更新(实时进度);GUI 内更新 / 安装 / 切换 Claude CLI;环境检查(node / claude / python / uv / git)、纯本地只读配置诊断(`CLAUDE_CONFIG_DIR` 未展开 `~` 告警与损坏 Agent / Skill / Hook 清单)及按钮按需触发的 `claude doctor` API 连通性检查(全量凭据脱敏)
- Windows 上用 npm 安装的 `claude` 是批处理壳,应用自动解析到包内真实的可执行文件再运行
- MCP 命令不在 PATH 里时,按 `%USERPROFILE%\.local\bin`、`%APPDATA%\npm`、Python `Scripts` 等常见安装目录查找;仍找不到时报出命令名并提示改填绝对路径

**界面体验**
- **新版侧栏快捷面板与统一宽度记忆** —— 左侧栏展开态支持自由钉选 0–14 个功能面板入口 + 「更多」浮层,收起态切为 44px 左侧全工具竖轨;全部右侧功能面板共享并持久记忆拖拽宽度(最高 840px)
- **简洁首页模式** —— 首页与设置页可一键隐藏顶部用量概览卡片与日历热力图,仅保留居中问候与输入框,避免遮挡自定义皮肤背景
- 使用指引浮层、自定义背景与主题(深浅色及 15 套精选色板)、字体缩放、Prompt 模板
- **称呼** —— 首页问候使用的名字(如「下午好,张三」)。最多 20 字符,置空则显示默认文案;存服务端,所有设备共享

---

## 一、前置要求(必看)

GUI 只是 `claude` CLI 的外壳,**唯一硬性前置是装好 Claude Code CLI**:

1. 安装 [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code/setup),确保终端里 `claude` 命令可用(没有它,GUI 打开后无法发消息)。
2. 认证方式**二选一**:
   - **官方订阅 / 官方 API**:终端跑一次 `claude` 完成登录;或
   - **不登录官方,直接用第三方**:打开 GUI → 设置 → Provider,填好任意第三方中转的 API 地址与 Key 即可直接对话。**无需登录 Anthropic 账号,也无需手动创建 `~/.claude` 目录**(首次启动自动创建,macOS 与 Windows 相同)。

---

## 二、安装使用(三种方式,任选其一)

### 方式 A:npm 一键安装(网络受限时首选)

安装包字节随 npm 平台分包一起下载,**全程只连 npm,不需要访问 GitHub**;国内配好 npm 镜像源即可正常安装。需要本机已有 Node.js 20+。

```bash
# macOS / Linux
npx @wsxwj123/cc-gui

# Windows(PowerShell 把 npx 解析成 npx.ps1,默认执行策略禁止运行脚本,故用 .cmd;
# 在 cmd.exe 里两种写法都可用)
npx.cmd @wsxwj123/cc-gui
```

一条命令完成下载、安装并打开应用。`cc-gui` 是安装器而非日常命令,只在装应用与升级时运行,故推荐 npx:无需全局安装,也不受 npm 全局目录权限影响(官方 .pkg 装的 node 用 `npm i -g` 会报 `EACCES`,见常见问题):

- **macOS(Apple Silicon)**:应用装到 `~/Applications/CC-GUI.app`。npm 解包不带隔离标记,**无需 `xattr` 放行,也不会弹「已损坏」**。
- **Windows(x64)**:静默运行包内官方安装器(用户级,无管理员弹窗),带开始菜单项、可正常卸载。

**升级**:`npx @wsxwj123/cc-gui@latest`(Windows 用 `npx.cmd @wsxwj123/cc-gui@latest`)→ 先完全退出 CC-GUI 再执行(只升不降:应用内自动更新已装到更高版本时,该命令只打开不降级)。

**备选:全局安装**(适合用 Homebrew / nvm 装 node 的人 —— 其全局目录归当前用户,无权限问题):

```bash
npm i -g @wsxwj123/cc-gui
cc-gui
```

升级用 `npm i -g @wsxwj123/cc-gui@latest`,退出应用后再跑一次 `cc-gui`。不要用 `sudo npm i -g`:能装上,但会把 `~/.npm` 缓存目录属主变成 root,之后普通 npm 命令开始报别的权限错,越修越乱。

**卸载**分两步,只做第一步删不掉应用(npx 方式没装全局包,直接做第 2 步):

**第 1 步 —— 删 npm 包**(启动器 + 安装包字节,平台分包一并删除):

```bash
npm rm -g @wsxwj123/cc-gui
```

**第 2 步 —— 删应用本体**。npm 包只是安装器,删掉它不会动已经装好的应用:

- **macOS**:完全退出 CC-GUI(Cmd+Q),把 `~/Applications/CC-GUI.app` 拖进废纸篓
- **Windows**:设置 → 应用 → 已安装的应用 → 找到 **CC-GUI** → 卸载(或到安装目录 `%LOCALAPPDATA%\CC-GUI` 运行卸载程序)

个人数据默认保留:

| 目录 | 是什么 | 卸载时 |
|---|---|---|
| `~/.claude-gui/`(Windows `%USERPROFILE%\.claude-gui`) | CC-GUI 自己的配置(Provider、皮肤、网络设置等) | 不想留就删 |
| `~/.claude/` | **Claude Code CLI 的目录**(会话记录、技能、settings) | **别删** —— 那是 CLI 的家,删了终端里的 `claude` 一起遭殃 |

其它系统 / 架构暂不支持,会给出明确提示。

> 镜像源(npmmirror 等)是按需同步的,新版本可能滞后甚至暂缺。若报「没找到当前平台的安装包」,用官方源装一次即可:`npx --registry=https://registry.npmjs.org @wsxwj123/cc-gui@latest`。

### 方式 B:下载安装包(开箱即用)

到 [Releases 页面](https://github.com/wsxwj123/claude-gui/releases/latest) 下载对应平台:

| 平台 | 文件 |
|---|---|
| Windows 安装程序 | `CC-GUI_*_x64-setup.exe` |
| macOS(Apple Silicon) | `CC-GUI_*_aarch64.dmg` |

> 安装包未签名 / 未公证:
> - **macOS**:首次打开「右键图标 → 打开」绕过 Gatekeeper(仅支持 Apple Silicon,Intel Mac 需自行用 `x86_64-apple-darwin` target 构建)。
> - **Windows**:弹 SmartScreen 时点「更多信息 → 仍要运行」。

### 方式 C:从源码运行(拿到最新功能)

**1. 装环境**

- [Node.js](https://nodejs.org) 20 或更高(自带 npm)
- 仅「打包桌面 App」才需要:Rust stable + [Tauri 各平台依赖](https://v2.tauri.app/start/prerequisites/)

**2. 克隆**

```bash
git clone https://github.com/wsxwj123/claude-gui.git
cd claude-gui
```

**3. 启动(首次自动装依赖并构建)**

**双击启动脚本**即可——首次会自动安装依赖、构建前端(约几分钟),随后打开浏览器到 `http://localhost:6677`(关掉窗口即停止):

- **macOS**:双击 `gui.command`(首次若被拦,「右键 → 打开」一次)
- **Windows**:双击 `gui.bat`

或者用命令行手动来一遍:

```bash
npm install                  # 根依赖
npm --prefix client install  # 前端依赖
npm run build                # 构建前端
npm start                    # 启动服务,默认 6677 端口
```

然后浏览器打开 **http://localhost:6677**。

---

## 三、在手机上使用

1. 在电脑上按「方式 C」把 GUI 跑起来。
2. 用 [Tailscale](https://tailscale.com)(或其他私有网络)把这台电脑接入你的私有网。
3. 手机浏览器打开 `http://<电脑的Tailscale地址>:6677`。
4. 用浏览器的「添加到主屏幕」,获得接近原生 App 的全屏体验。

> ⚠️ **只在私有网络里用**,并自行设置访问密码。**绝不要**把 Claude Code 控制面直接暴露到公网。

---

## 四、打包成桌面 App(可选)

```bash
npm run tauri:build
```

产物在 `src-tauri/target/release/bundle/`(macOS 的 `.dmg` / Windows 的 `.exe`)。交互式桌面开发用 `npm run tauri:dev`。

---

## 五、常见问题

| 现象 | 处理 |
|---|---|
| 端口 6677 被占用 | `npm run stop` 释放端口,或关掉占用它的进程 |
| 构建报 `Cannot find native binding` / `different Team IDs` | 你的 `node` 多半被某 App 自带的 node 抢了 PATH(带 macOS 库签名校验,拒绝第三方原生模块)。改用官方/Homebrew/nvm 的 node:`brew install node` 或 [nodejs.org](https://nodejs.org),确认 `which node` 不指向某个 `.app` 内部,删掉 `node_modules` 和 `client/node_modules` 后重试 |
| 打开白屏 / 发不了消息 | 确认 `claude` CLI 能用、Node ≥ 20;删掉 `client/dist` 后重新 `npm run build` |
| 改了代码不生效 | 源码方式下需重新 `npm run build`(或重新双击 `gui.command` / `gui.bat`) |
| macOS 双击 `gui.command` 没反应 | 「右键 → 打开」授权一次;或终端 `chmod +x gui.command` |
| **`.dmg` 双击报「已损坏」**(少数情况,经非浏览器渠道传输时更易出现;从 GitHub 直接下载通常不会) | 对 dmg 文件本身解除隔离(路径换成实际下载位置,不需要 sudo):`/usr/bin/xattr -dr com.apple.quarantine ~/Downloads/CC-GUI_*.dmg`,然后即可双击挂载 |
| **macOS 提示「CC-GUI.app 已损坏,无法打开」**(且「隐私与安全性」里没有「仍要打开」按钮,macOS 15 后常见) | 同上,是 Gatekeeper 给未公证 app 加的 quarantine 标记,不是真损坏。装进「应用程序」后终端跑一次:`/usr/bin/xattr -dr com.apple.quarantine "/Applications/CC-GUI.app"` 再双击即可(不需要 sudo) |
| 跑 xattr 报 `option -r not recognized` | 系统的 `xattr` 被 Python 版同名命令(pyenv / conda 自带)抢了 PATH。写绝对路径 `/usr/bin/xattr -dr ...` 即可 |
| `npm i -g` 报 `EACCES: permission denied` | 官方 .pkg 装的 node 全局目录(`/usr/local/lib/node_modules`)属 root,装任何全局包都报此错,与本项目无关。解法二选一:① 用 `npx @wsxwj123/cc-gui`(推荐,无需任何配置);② 改 npm 前缀:`npm config set prefix ~/.npm-global`,再把 `~/.npm-global/bin` 加进 PATH。不要用 `sudo npm i -g`:能装上,但会把 `~/.npm` 缓存目录属主变成 root,之后普通 npm 命令开始报别的权限错,越修越乱 |
| 安装时报「没找到当前平台的安装包」 | 镜像源按需同步,平台分包可能滞后或暂缺。用官方源装一次:`npx --registry=https://registry.npmjs.org @wsxwj123/cc-gui@latest`,也可直接走方式 B 下载 |
| `cc-gui` 命令与本机其它工具重名 | 改用 `npx @wsxwj123/cc-gui`,逻辑完全相同 |
| PowerShell 报「无法加载文件 npx.ps1 / npm.ps1,禁止运行脚本」(about_Execution_Policies) | Windows 默认执行策略为 Restricted,拦的是 `.ps1` 脚本文件,而 npm / npx 在 PowerShell 里正是 `.ps1` 形态。改用 `npx.cmd @wsxwj123/cc-gui`,或在 cmd.exe 里运行原命令。无需修改执行策略 |

---

## 六、更新记录

每个版本默认折叠,需要看某一版的改动时点击展开。完整条目见 [CHANGELOG.md](CHANGELOG.md);已公开发布的版本号可点进对应的 GitHub Release。本段由 `npm run gen:readme-changelog` 从 CHANGELOG.md 生成,不要手改。

<!-- CHANGELOG:START -->

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.526">v0.2.526</a></b>(2027-01-02)· 优化 1 条 · 修复 1 条</summary>

**优化**

<details><summary>公网隧道远程访问全链路加速（r398）</summary>

- 构建期为静态资源自动生成 Brotli/Gzip 预压伴生文件（首屏同步 JS 体积净减 46.8%），数学公式、终端、设置中心、生图等重型模块改为按需懒加载，服务端零实时压缩开销直传预压文件。
  - 远程首屏合并为单次 `/api/bootstrap` 聚合请求（未登录零 401 抢跑、零无效 WebSocket 握手，且严格执行 BREACH 禁压缩与 `no-store`），登出与鉴权失效统一清空客户端内存缓存。
  - 远程历史消息启用精简载荷模式（`compact=1`）与 ETag/304 协商，长工具输入/输出与大段载荷按需点击展开懒加载，大幅压缩首屏与切会话传输流量。
  - 远程消息内联图片自动按需生成缩略图（支持 EXIF 方向矫正、像素防爆、并发限流与 304 缓存），默认画廊轻快秒开、点击灯箱再按需加载原图。
  - WebSocket 启用 `permessage-deflate` 压缩、高优先级控制帧/心跳队列与 8 MiB 背压门禁，提升弱网与公网隧道下的实时同步流畅度。

</details>

**修复**

<details><summary>发送新消息后在 AI 回复前短暂双渲染修复（r399）</summary>

统一渲染层、流式截断层与落盘对账层的 `messageUuid`（含 `mergedUuids`）一等主键与归一化去重口径，移除旧末条门控并补齐异 UUID 防误杀、跨端时钟偏移与旧轮次时序保护，同时豁免同会话/同草稿对象引用刷新引发的误断流，消除发消息后在 AI 开始输出正文或调用命令前出现两条相同用户气泡的问题。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.525">v0.2.525</a></b>(2027-01-02)· 新增 3 条 · 优化 2 条 · 修复 4 条</summary>

**新增**

<details><summary>会话监控运行态角标与已结束自动折叠（r396）</summary>

输入框上方「会话监控」按钮在有活跃子智能体、后台任务或活跃支线时展示高亮与右上角总运行数角标（防滚动容器裁切）；监控抽屉内活跃项带呼吸灯提示，已结束子智能体与后台任务默认收起至折叠条（支线会话保持直接展示）。

</details>

<details><summary>窄宽文本展示优先级预算与纯图标退化（r396）</summary>

首页底栏、会话底栏与全部 6 枚状态胶囊按优先级与 12px 迟滞防抖依次退化为纯图标，窄窗与分屏下优先保住核心工作区路径与会话标题可读。

</details>

<details><summary>会话顶栏标题优先三档自适应（r395）</summary>

窄宽下优先将上下文用量与右侧操作区折叠为紧凑数字/纯图标，全力保留会话标题空间。

</details>

**优化**

<details><summary>Windows 冷启动提速与侧栏顶区去留白（r395）</summary>

随包内置 `node.exe` 可用时跳过同步 PowerShell 探测，仅在随包缺失或握手失败时惰性回退系统 Node（补齐 UTF-8 编码、`-ExecutionPolicy Bypass`、`cmd /d` 非短路 `where.exe` 兜底与 `CREATE_NO_WINDOW`）；Windows/Linux 及无 macOS 红绿灯避让时将侧栏顶部「新建对话」与收起按钮合并为单行 44px 顶栏。

</details>

<details><summary>托管版 CLI 版本检测与一键更新（r395）</summary>

改用按安装源优先的 4 源封闭 HTTPS npm 镜像回退（`npmmirror`/`tencent`/`huawei`/`npmjs`，12s 总预算），替代返回 HTTP 403 的旧检测地址，并打通侧栏托管版一键更新。

</details>

**修复**

<details><summary>`/compact` 与 `/clear` 排队顺序与气泡结清（r396）</summary>

严格零提前容差结清已落盘控制命令气泡，修复压缩中连续排队导致的消息错序与旧气泡残留。

</details>

<details><summary>回复完成自动收起与入队转后台防误展（r396）</summary>

仅在真正终态或主动停止时结算工作组折叠态（异步刷新复核窗格会话归属防跨会话别名污染），解耦转后台命令与工作组自动展开，消除排队转后台时弹开已折叠工具条的问题。

</details>

<details><summary>自动挡拒绝与熔断提示锚定归位及跨会话隔离（r395 / r396）</summary>

拒绝与熔断提示锚定回对应历史回合下方，不再跨轮永久粘底；全路径执行 `ownerKeys` fail-closed 跨会话隔离并按实时分页截断态防止长会话误裁剪。

</details>

<details><summary>流式 HTTP 压缩断连防护与运行时校验加固</summary>

客户端中途断连时统一摘除 `drain`/`close` 监听并拦截向已销毁 zlib 流写入；`--verify-only` 仅对清单已声明的真实 `git` 与 `node_modules/npm` 目录放行；解除 `App.jsx` 与 `UnifiedSidebar.jsx` 静态循环导入并清理残余裸视口单位。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.524">v0.2.524</a></b>(2027-01-01)· 新增 2 条 · 优化 3 条 · 修复 6 条</summary>

**新增**

<details><summary>快捷键设置扩充（r390 / r394）</summary>

快捷键页支持搜索（含符号键）与空态提示，新增「截图」快捷键行；新增 ⇧⌘H 聚焦输入框、⌘B 开关左侧栏、⌘K 聚焦侧栏搜索；快捷键修饰键门控与输入法组字保护加固。

</details>

<details><summary>隧道加速（r394）</summary>

流式 Brotli/Gzip 压缩（敏感接口与 Set-Cookie 响应自动绕过 BREACH 防护，SSE、Range、HEAD 与小响应不压缩，含背压桥接与加固）、cloudflared 隧道 HTTP/2、静态资源分层 Cache-Control、移动与远程首屏 40 条历史并跳过仅本机需要的启动探测。

</details>

**优化**

<details><summary>流式与切换卡顿修复（r388 / r393）</summary>

Markdown 增量块解析与跨切片全文偏移、CommonMark 围栏与松散列表切分、根组件订阅收窄、跟底单帧几何与阅读态判据加固。

</details>

<details><summary>拖动卡顿修复（r387 / r393）</summary>

输入框、分屏与自定义皮肤拖动不再逐帧写全局样式表或反复读取布局，内联 `!important` 优先级保持与皮肤卸载降级。

</details>

<details><summary>多端只读同步（r394）</summary>

区分本机写入的会话变动，多设备同时查看不再误弹冲突横幅。

</details>

**修复**

<details><summary>发布流水线运行时校验修复</summary>

Windows 随包运行时只拷贝受管 Node 运行文件（`node.exe`/`npm.cmd`/`npx.cmd` 与 `node_modules/npm`），不再带入 `CHANGELOG.md`/`README.md`/`corepack` 等发行附件；离线 `--verify-only` 对 PortableGit 整树放行同时仍拒绝其它未登记文件；macOS CI 的 `node-pty` 冒烟改为绝对路径加载。

</details>

<details><summary>支线会话提前弹「provider 没有返回任何内容」提示（r391 / r393 / r394）</summary>

顶层 result 判据对齐、非终态 done 观察窗与定时器全生命周期清理、跨会话结果守卫。

</details>

<details><summary>思考与工具折叠条（r386 / r393）</summary>

并入不打乱折叠状态、回复完成自动折叠、重连流单一状态源与回合别名 LRU 收敛。

</details>

<details><summary>首页文件夹胶囊在窄宽与分屏下留白（r393）</summary>

。

</details>

<details><summary>空回复提示误报、正文长串折行与侧栏归档按钮（r384）</summary>

；输入框胶囊与任务清单条无框、去掉并入/入队按钮、分屏正文宽度手柄、视图筛选角标（r385）；支线头部收进「更多」并删除继承历史（r389）。

</details>

<details><summary>底层稳健性（r393 / r394）</summary>

Windows 保留设备名统一（`CON¹`、`CONIN$` 等）、会话产物清理保留未删除项、原子写同步与运行时激活回滚、更新说明 SemVer 排序与 CRLF 哈希归一、公共构建暂存恢复、离线 `--verify-only` 跨平台校验、后台计时器防护等。

</details>

</details>

<details>
<summary><b>v0.2.522</b>(2027-01-01)· 修复 1 条</summary>

**修复**

<details><summary>流式压缩背压加固（r394）</summary>

首波缓冲写入遇到 zlib 背压时正确透传 `res.write` 返回值并桥接 drain；同一轮背压只挂一个 drain 监听，避免重复；真实 Socket 背压排空期间不提前唤醒 zlibStream，大文件 Brotli/Gzip 流式响应更稳。

</details>

</details>

<details>
<summary><b>v0.2.521</b>(2027-01-01)· 新增 1 条 · 优化 1 条 · 修复 8 条</summary>

**新增**

<details><summary>隧道加速（r394）</summary>

新增流式 Brotli/Gzip 压缩中间件（敏感接口与携带 Set-Cookie 的响应自动绕过做 BREACH 防护，SSE、Range、HEAD 与小响应不压缩）；cloudflared 隧道改用 HTTP/2；静态资源按跨平台 Cache-Control 分层缓存（assets/fonts 长期不可变、icons 按天、index.html 禁缓存）；移动端与远程访问首屏历史窗口缩小到 40 条，并跳过仅本机需要的启动探测。

</details>

**优化**

<details><summary>多端同时查看不再误弹冲突横幅（r394）</summary>

区分本机自己写入的会话文件变动，只在存在外部并发写入，或本端有草稿/排队消息时提示。

</details>

**修复**

<details><summary>Windows 保留设备名判定统一（r394）</summary>

前后端共用同一判据（含 `CON¹`、`COM¹ :stream`、`CONIN$` 等绕过形态）。

</details>

<details><summary>会话产物清理保留未删除条目（r394）</summary>

部分清理失败时不再把整个清单重置为空；会话 ID 形状判据拆到零依赖共享模块。

</details>

<details><summary>原子写与运行时激活回滚（r394）</summary>

新增同步原子写工具；托管浏览器运行时激活失败会完整回滚到旧版本。

</details>

<details><summary>更新说明校验与排序（r394）</summary>

CHANGELOG 换行符统一后再算哈希（LF/CRLF 不重复生成）；预发布版本按 SemVer 规则排序。

</details>

<details><summary>公共构建暂存恢复（r394）</summary>

本地私有文件暂存/恢复支持跨设备（EXDEV）与失败保留，避免恢复失败丢文件。

</details>

<details><summary>离线校验 `--verify-only`（r394）</summary>

支持跨平台离线校验内置运行时（可执行文件架构检查、多余文件拦截、跨内核跳过运行期冒烟）。

</details>

<details><summary>后台计时器与退出（r394）</summary>

异步轮询防重入；后台计时器不再阻止进程退出（被 await 的子进程退出等待定时器保持正常引用，避免事件循环提前耗尽）。

</details>

<details><summary>审阅修正</summary>

修正 r394 单测桩在 macOS 上不可执行，以及旧单测对会话 ID 判据位置的断言。

</details>

</details>

<details>
<summary><b>v0.2.520</b>(2027-01-01)· 修复 8 条</summary>

**修复**

<details><summary>首页文件夹胶囊在窄宽与分屏下留白（r393）</summary>

首页项目胶囊紧凑包裹文件夹名，窄窗、分屏下不再在尾部撑出空白或折行。

</details>

<details><summary>空回复观察窗与跨会话结果边界（r393）</summary>

快速复活或回滚的持久会话回复及时取消 7 秒空回复定时器；跨会话 result 增加守卫，避免误判或残留提示。

</details>

<details><summary>流式 Markdown 偏移与块切分（r393）</summary>

跨流式切片保留全文偏移，块切分对齐 CommonMark（围栏代码、松散列表、`$$` 数学块与链接引用定义回退整段解析，围栏正则转义修正）。

</details>

<details><summary>自定义皮肤拖拽优先级（r393）</summary>

单栏与分屏拖动提交保留内联 `!important` 优先级，皮肤卸载时降级，避免样式失效。

</details>

<details><summary>重连流收尾与折叠状态（r393）</summary>

重连流完成收尾只保留单一折叠状态来源；回合别名 LRU 上限收敛到 400 组。

</details>

<details><summary>TurnScrubber 流式测量与焦点同步（r393）</summary>

流式首测允许 turn-2 测量，查看历史时同步焦点。

</details>

<details><summary>快捷键门控与符号键搜索（r393）</summary>

全局快捷键在 preventDefault 前按平台修饰键、输入法组字与锁状态门控；快捷键搜索支持 `-`、`/`、`,` 等符号键。

</details>

<details><summary>支线自动通知提示（r393）</summary>

跨会话总开关关闭时开启「完成后通知主会话」，展示可跳转设置的提示。

</details>

</details>

<details>
<summary><b>v0.2.519</b>(2026-12-31)· 新增 2 条 · 优化 3 条 · 修复 5 条</summary>

**新增**

<details><summary>快捷键设置扩充（r390）</summary>

「设置 → 快捷键」支持搜索（输入 ⌘K、cmd+k、ctrl+k 均可命中）与空态提示，新增「截图」快捷键行（显示当前按键并注明可在「通知」页修改）；新增三个默认快捷键：⇧⌘H 聚焦输入框、⌘B 开关左侧栏、⌘K 展开左侧栏并聚焦侧栏搜索。

</details>

<details><summary>支线会话顶部选项收进「更多」菜单（r389）</summary>

只保留支线标识、来源与「更多」按钮，工具模式、完成后通知主会话、总结带回主输入框、升格为独立主会话、关闭分屏、定位来源收进菜单；删除「展开继承历史」及其展开展示，继承历史保持折叠（仍显示继承轮数）。

</details>

**优化**

<details><summary>回复时整界面卡顿、分屏切换焦点卡顿（r388）</summary>

流式正文改为增量块解析并缓存已完成段落，滚动跟随每帧只读一次布局，收窄整页级状态订阅，分屏切换焦点不再整树重渲染与重测顶栏；流式期间的窗内检索跳转、浏览器页内查找、正文锚点跳转与拖选上翻进入阅读态，不再被拉回底部。

</details>

<details><summary>拖动输入框边界、分屏边界与自定义皮肤下拖动卡顿（r387）</summary>

拖动期间不再逐帧改写全局样式表或反复读取布局。

</details>

<details><summary>分屏时每个窗格都可拖动正文宽度（r385）</summary>

分屏状态下各窗格均显示正文宽度拖动手柄。

</details>

**修复**

<details><summary>支线会话提前弹出「provider 没有返回任何内容」提示（r391）</summary>

服务端不再把子代理/中间结果当作整轮结束，页面区分「暂时空闲」与真正结束并稍作确认后再决定是否提示；真正没有任何回复时仍会提示。

</details>

<details><summary>思考与工具调用折叠条（r386）</summary>

并入消息不再自动展开已折叠的折叠条；AI 回复完成后所有折叠条自动折叠，直到手动再次展开。

</details>

<details><summary>空回复提示误报与分屏长串溢出（r384）</summary>

空回复提示只在流正常结束后出现，断流重连或被接管不再误弹；长串文本折行规则并入正文全局样式，分屏时不再溢出边界。

</details>

<details><summary>自动化页「选择目录」取消或确认后报错（r385）</summary>

修复把目录对象写进表单导致的渲染报错。

</details>

<details><summary>界面精简与恢复（r385 / r389）</summary>

去掉输入框「并入」「入队」两个按钮（改由「设置 → AI 运行中发送消息默认方式」切换），去掉视图菜单筛选数字角标，输入框胶囊/小条与任务清单折叠条恢复无边框融入背景，隐藏侧栏工作区分组下的「已归档 (N)」「返回活跃会话」按钮。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.517">v0.2.517</a></b>(2026-12-31)· 修复 1 条</summary>

**修复**

<details><summary>修复 macOS 公开版 CI 打包校验失败</summary>

无签名公开版 CI 构建跳过外层 `CC-GUI.app` 的 `codesign --verify` 检查（保留嵌套 `CuaDriver.app` 原签名与 entitlements 校验、内置运行时与 `node-pty` 烟测），接续发布 `0.2.516`（及 `r382`/`r383`）全部功能与修复。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.516">v0.2.516</a></b>(2026-12-31)· 新增 1 条 · 优化 2 条 · 修复 2 条</summary>

**新增**

<details><summary>首页新建会话可选独立服务商（r382）</summary>

解锁首页输入框左下角模型卡片的「服务商」行，可在发消息前提前指定独立服务商并联动切换对应模型列表；首条发送前完成草稿级服务商绑定，绑定失败立即中止发送并提示，发送后首页自动复位为「跟随全局」。

</details>

**优化**

<details><summary>生图面板记忆上次服务商（r382）</summary>

打开生图面板时优先恢复上一轮生图（或最近历史任务）使用的服务商，已删除的历史项自动清理并回退首项；生成请求期间切换服务商不会被旧请求返回覆盖。

</details>

<details><summary>侧栏「待处理」收拢条去重（r383）</summary>

仅汇总「待审批」与「未读」会话，不再重复置顶显示当前「运行中」的会话。

</details>

**修复**

<details><summary>窄窗与分屏发送按钮文字裁切（r382 / r383）</summary>

首页中窄态（`<560px`）、会话窄窗格态（`<=540px`）及多窗格分屏态均统一收紧为纯图标按钮，修复分屏且窗格宽于 `560px` 时文字与图标同时挤进 `32px` 按钮被裁切的问题。

</details>

<details><summary>首页草稿独立服务商竞态与存储隔离（r382）</summary>

补齐目录异步加载序号锁、公网受限态自动清理、发送前早退释放孤儿草稿绑定、并发改选防误清与原型键拦截；首页独立绑定态的模型钉选仅存内存，不写入 `localStorage`。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.513">v0.2.513</a></b>(2026-12-31)· 新增 7 条 · 优化 6 条 · 修复 5 条</summary>

**新增**

<details><summary>单会话独立服务商与模型（r376 / r380 / r381）</summary>

- 每个会话（含分屏中的各窗格）可单独指定服务商，不改全局 `settings.json`，也不影响其他会话；入口并入输入框左下角模型卡片，形成「服务商 → 模型 → 思考强度」三行联动，默认「跟随全局」，选定服务商后自动切到该服务商的模型列表。
  - 会话绑定独立服务商或绑定失效时，模型按钮旁显示紧凑标记；候选模型、显示校验与前后台发送均按本会话绑定的服务商解析，互不串扰；绑定存储或摘要密钥损坏时顶部给出告警与重置入口。

</details>

<details><summary>会话与分支</summary>

- 支线会话（单层原位支线，延迟到首次发送才落盘，默认 62/38 分屏，可一键升格为普通会话）与会话监控第三折叠栏（r345 / r365）。
  - 会话或消息分叉时可选择创建独立 Git Worktree 分支，含信任预检、失败回滚与 Windows 中文/空格路径支持（r373）；首页运行模式胶囊直接显示当前 Git 分支名（r367）。
  - AI 建议开启独立子会话时展示一键派发授权卡片（r366）；子代理默认直接派出，「派子代理前先询问我」改为设置中的可选开关，所有授权卡片不再超时（r344 / r358）。

</details>

<details><summary>输入与对话体验</summary>

- 输入框预测：空输入框按 Tab 接受 SDK 建议，另可选开启旁路 AI 预测（带脱敏与失败关闭控制）（r363 / r372）。
  - AI 运行中发送消息可在设置中选择「排队」或「并入」（默认排队），并入的消息支持回滚；无正文时思考与工具调用折叠也可直接展开（r361a）。
  - 19 类消息内联媒体画廊、流式缩略图、自适应尺寸与灯箱（r343 / r361b）；反引号文件名与冒号行号可直接点击跳转（r352）。
  - 竖向回合导航刻度条、会话内存 LRU 缓存与跨会话搜索提速（r341 / r364）。

</details>

<details><summary>产物（Artifacts）与预览</summary>

- 产物抽屉按四类交付物归档，支持审阅评论持久化与媒体归档（r375）；Diff、文件与产物支持行内批注（r329 / r329b）；HTML 等文件预览支持元素标注（r347）。
  - 任意文件预览统一提供「打开所在路径」按钮并聚焦到该文件（r368）；纯本地预览 `.docx` / `.xlsx` / 音视频（r330）。
  - `Write` 覆写已有文件时 Diff 可正确显示增删（r369）。

</details>

<details><summary>服务商与工具链</summary>

- 免 VPN 国内 3 源 CLI 安装与首启向导、内置运行时管线（r326 / r327）；70 家内置服务商、多 Key 轮换池、国产代理加固与额度核查（r328 / r328c / r353）；Google Gemini 原生双向代理（r328b）。
  - 生图支持 6 类协议与 9 项一键官方预设（r353）；中文精选技能市场与 5 维静态安全体检（r332）；内置 MCP 一键安装链路加固与随包运行时自检（r360）。
  - 模型请求追踪（纯内存 100 条）、会话级 Worktree、子代理/工作流泳道视图（r333 / r334）；加密公网隧道与远程 SSH 主机管理（r335）；双平台系统托盘与「彻底退出」（r335b）。

</details>

<details><summary>桌面端界面</summary>

- 全新桌面定稿布局：左栏快捷工具（默认常驻「文件 / 自动化」+「更多」）、居中设置中心（6 组 17 项，支持跨组搜索）、节气天气动效首页与古诗词、聊天模式 `⌘⇧C` / `Ctrl+Shift+C`、5 大板块使用指引（r349 / r352）。
  - 内置 5 族合规官方开源字体与 10 项字体预设（r374）；全站统一下拉选择器（r370）；皮肤支持多选与拖拽批量导入（r359）。
  - 推送更新与每日金句（零遥测、Ed25519 签名校验、分级提醒）（r377）。

</details>

<details><summary>自动化与数据</summary>

- 自动化收件箱支持单条删除与清空已归档，工作树支持安全清理（r371）；脱敏诊断包导出与「关于」页（r349）。

</details>

**优化**

- 思考与工具调用合并为同字号单行折叠组，展开为 1px 连续时间线，默认只展示一行（r352）。

- 新建分屏窗格按均分宽度打开；子智能体分屏一次关闭；关闭未运行会话不再误弹授权提示（r352 / r355）。

- 后端统一内存 SWR 缓存与官方公开目录磁盘快照、启动预热，设置中心非阻塞打开（r353）；面板拖拽改为 `rAF` 合批，根治卡顿（r340）。

- 设置「会话与记忆」中 CLAUDE.md 编辑区与「自定义 Agent」卡片按窗口高度撑满，消除保存按钮下方大片空白（r380）。

- 消息中的网页链接统一交由系统默认浏览器打开。

- 顶栏服务商下拉精简为完整名称 + 兼容接口 + 编辑按钮（r359）。

**修复**

- 回滚时「会话记录裁剪失败」、回退或重新编辑后报 502、长时间只思考不出正文无法展开等问题（r361a / r350）。

- 已置顶会话不再在原项目文件夹下重复显示；子代理回传消息不再被自动并入用户消息（r359）；会话行末尾的归档 / 删除 / 更多按钮加深背景，不再与标题重叠（r342 / r355）。

- 渲染期间提前展示上一回合图片、HTML 预览内点击锚点变空白、图片「引用到输入框」无反应等问题（r354 / r355 / r361b）。

- Anthropic 非空 `thinking` 块空签名保留与 5xx 中文归因（r350）；`AskUserQuestion` 支持单题跳过（r351）。

<details><summary>跨平台</summary>

Windows 多行 `where` 解析跳过无扩展名 shim、非 NTFS 卷硬链回退、缺少 `sqlite3` 时给出明确归因、PowerShell UTF-8 输出与异步杀进程树；已在 Windows 11 真机完成验证。

</details>

</details>

<details>
<summary><b>v0.2.504</b>(2026-12-28)· 新增 3 条 · 修复 3 条</summary>

**新增**

<details><summary>环境诊断增强与按需 `claude doctor` 连通性检查（r321）</summary>

- 设置 → 「环境」页新增纯本地只读诊断区（零外网、不起子进程、不改写用户文件）：实时检测进程及 `settings*.json` 中未展开的 `CLAUDE_CONFIG_DIR`（含 `~` / `~user` / 相对路径 / Windows 设备命名空间与大小写混写变体）并给出建议绝对路径；扫描用户与已选工作区 `.claude/` 下的损坏 Agent / Skill / Hook 清单（全链路符号链接根锚定、`O_NOFOLLOW` 非阻塞限量读、O(N) 线性 frontmatter 校验与 500 项安全截断，不回显任何 Hook `command` / `prompt` / `headers`）。
  - 新增按钮按需触发的 `claude doctor` 健康与 API 连通性探测（默认不自动执行，与秒回环境检查解耦）：无工作区时锁在 `0700` 一次性空目录运行并清理，带工作区时串联路径门禁、信任门禁与非法 `CLAUDE_CONFIG_DIR` 409 拦截以防工作区建出字面 `~` 目录；输出经全类凭据单行无尾泄脱敏与 UTF-8 码点边界 256 KB 截断，并附 HTTP 401 不带 API Key 说明。

</details>

<details><summary>MCP 参数级 `deny` / `ask` 规则与运行时权限收紧（r321）</summary>

- 权限规则页全面接入服务端规则校验（`POST /api/settings/permissions/validate`）与原子串行写接口（`PUT /api/settings/permissions`，共用 `withSettingsWriteLock` + 0600 原子写盘，不可读/损坏配置返 409 拒绝覆盖，历史规则按栏独立豁免），新增面向 `deny` / `ask` 的 MCP 参数规则快捷构造器（`mcp__<server>__<tool>(<param>:<pattern>)`）、行内编辑（带中文输入法守卫）、Windows 盘符歧义提醒与 MCP 面板头部「权限规则」快捷跳转入口。
  - 运行时全链路对齐 CLI `2.1.358` 原生 `decision_reason_type: 'rule'` 语义且只收紧不放宽：在 6 档权限模式、无头自动化、切档重裁、审批应答端与前端会话白名单/跨窗格批量放行中全面保护 `permissions.ask`（保留 `plan` 等原有硬拒绝，禁用 `always` 与会话级白名单放行）。

</details>

<details><summary>多宿主并发会话冲突与切 Provider 续接提醒（r319）</summary>

- WebSocket 新增 `session-focus` / `session-peers` 追踪，多窗口/多设备同开同一会话或检测到外部进程写入当前会话记录时在会话顶部显示温和提醒条与一键刷新；切换 Provider / 账号（含内置 `8788`/`8789` 回环代理上游变更）后续接旧会话时弹出跨环境续接提醒，支持一键「新建会话」或按 `(sessionId, providerFp)` 持久化「忽略」（不篡改旧会话记录）。

</details>

**修复**

<details><summary>`server/index.js` `stderr` 断管 EPIPE 死循环写爆 `crash.log` 根治（r322）</summary>

- 为 `process.stdout` / `process.stderr` 挂接 `error` 监听，明确源自 `stderr` 的断管幂等落 1 条记录后立即退出止血（不误杀非 `stderr` 断管）；为 `uncaughtException` / `unhandledRejection` 补齐同步重入锁、单源 1000ms/20 条滑窗限流（第 21 条落限流摘要）以及 `crash.log` 20 MiB UTF-8 硬上限与 `lstatSync` 软链/目录防护。

</details>

<details><summary>`server/routes/chat.js` 主链路网络盘同步 FS 改造（r320，结清 `R217-3`）</summary>

- 在 `server/utils/safe-path.js` 新增异步限时 `statWithin` 并接入共享按卷熔断桶，将 `POST /api/chat`、`POST /api/chat/btw`、`GET /api/context/:sessionId` 等 9 处工作区目录同步 `statSync` / `canonicalCwd` 全面改为异步限时（`/api/context` 超时 fail-closed 返 400 不跳过信任门禁，Windows UNC 零碰盘）。

</details>

<details><summary>跨平台兼容加固（Windows 异步杀树与 280px 窄窗布局）</summary>

- `runClaudeDoctor` Windows 超时杀树由同步裸名 `execFileSync('taskkill')` 改为同仓标准异步 `spawn(taskkillExePath(env), ...)`；补齐会话顶部提醒条、权限规则行内编辑行与诊断操作栏的 `flex-wrap` 与 `min-w-0` 防 280px 窄窗格裁切。

</details>

</details>

<details>
<summary><b>v0.2.503</b>(2026-12-28)· 新增 6 条 · 优化 3 条 · 修复 1 条</summary>

**新增**

<details><summary>Auto Mode 拦截交互操作卡与未检查转人工确认（r316）</summary>

- 接入 `askWhenAutoModeCannotCheck` 握手能力：自动模式分类器未覆盖工具调用时自动转为人工确认卡（支持「仅本次放行 / 始终放行 / 拒绝」），严格尊重 SDK `suppressAlwaysAllowRule`（命中时禁止持久化并说明原因），且无人值守自动化会话保持零声明零弹卡。
  - 新增事后显式拦截操作卡（`kind: 'auto_denial'`）：自动模式拦截工具调用后可在对话区直接「仅本次放行并续跑」或「始终放行并续跑」，通过服务端一次性参数指纹令牌、受控纯文本续跑票据与防死循环熔断器自动续跑；同步补齐全链路 `settings.json` 写锁、UTF-8 BOM 容错与永久权限规则白名单一刀切校验（全面拦截反斜杠转义、单斜杠锚定、UNC、NTFS 尾随点/ADS、`PowerShell` 外部脚本冒充与 `Bash` 盘符相对路径）。

</details>

<details><summary>工作流一键断点续跑、子代理单停与历史子代理复开追问（r317）</summary>

- 支持在失败/中断的工作流卡片一键「断点续跑」，自动跳过已完成步骤并沿用剩余节点；支持在不中断主会话及其他并行任务的前提下单独停止指定运行中子代理。
  - 在 `SubagentView` 历史已结束普通子代理抽屉底部新增追问输入框，沿用原 subagent 记录与完整上下文发起受控追问（不触及运行中子代理消息通道）；修复常驻保活进程 `procExited` 与后台流接管令牌竞态，避免跨窗格接管或二次续聊误回滚。

</details>

<details><summary>插件面板 Git URL 直装与安全热重载（r318）</summary>

- MCP 插件弹层与技能市场插件页新增「从 Git 仓库安装」，支持公网 `https://` 与 `git@` SSH 地址（含私有仓库与 `#ref` 指定版本），安装前强制预检并弹窗展示规范化仓库地址、目标分支及代理虚拟 IP 警示；全程采用 `--` 隔断、协议/语法白名单与双栈 DNS + 比特级 CIDR SSRF 防护，严禁 `file://`、本地路径、选项注入与环回/私网/云元数据地址。
  - 接入 SDK `reloadPlugins({ refuseIfBusy: true })` 安全热重载：装卸/启停插件后对空闲常驻会话原地热更新插件配置并仅同步插件指纹（不破坏 Provider/MCP/权限状态），忙碌会话自动安全跳过。

</details>

<details><summary>Agent SDK `0.3.358` 升级与高价值原生能力接入（r313）</summary>

- 升级 `@anthropic-ai/claude-agent-sdk` 至 `^0.3.358`，按 CLI 版本门控启用 `mcpServersDelivery` / `settingsDelivery: 'initialize'`（低版本自动回落 0600 临时文件防 `argv` 暴露），MCP 添加/更新改走 `claude mcp add-json <name> -` 标准输入通道并全程脱敏报错凭据。
  - 接入 `setPermissionMode` 三态回执全序收敛（失步立即中止并按进程精确重裁挂起卡）、长 Hook 30 秒心跳序号隔离、以及精确用量百分比（`utilization_precise`）与 6 小时限流重置看门狗保护。

</details>

<details><summary>定时自动化无提示拒绝与禁用模型响应压缩开关（r312）</summary>

- 定时自动化任务新增并默认开启 `permissions.denyInsteadOfPrompting`（任务编辑页可按任务单独关闭），防止无人值守后台任务在权限弹窗处阻塞挂起，普通交互会话不受影响。
  - 设置页新增「禁用模型响应压缩」开关，同步向 CLI 注入 `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION=1` 并令两路本地代理统一发送 `accept-encoding: identity`。

</details>

<details><summary>MCP 远程错误透出与 MCP Skills 斜杠补全（r314）</summary>

- MCP 连接失败时自动解析并透出远程 JSON-RPC `Server message` 原文，便于快速定位服务端配置与鉴权报错；运行中会话暴露的 MCP Skills（`server:skill`）自动接入输入框 `/` 斜杠命令补全菜单。

</details>

**优化**

<details><summary>Opus 5.6 / Sonnet 5.6 / Fable 5.2 模型 1M 窗口与价目表对齐（r310）</summary>

- 补齐 Opus 5.6、Sonnet 5.6、Fable 5.2、Mythos 5.2 原生 1M 上下文窗口判定、内置价目表（含 `cacheWrite5m` / `cacheWrite1h` / `longPrompt` 阶梯计价）、默认裸别名解析与「1M 上下文」说明文案。

</details>

<details><summary>记忆面板 Git 主仓根对齐与 `MEMORY.md` 截断告警（r311）</summary>

- 记忆面板对齐 CLI 自动记忆目录规则：在 Git 仓库子目录及 linked worktree 中自动归位至主仓根目录（兼容子模块与分离 gitdir，并显式标注已对齐状态），结清遗留项 `R219-2`。
  - 当 `MEMORY.md` 超过 CLI 上限（200 行或 25,000 字节）时在记忆面板标红展示截断告警及精确行/字节计数。

</details>

<details><summary>路径门禁缓存与验收测试缺口清零（r315）</summary>

- `registeredRecordOnDisk` 引入有界 LRU（512）多文件纳秒指纹缓存，显著降低高频路径门禁磁盘 IO（结清 `R243-5`）；修复 `r64-genui` B48 分叉窗格按钮选择器竞态（结清 `R222-2`），并补齐 `r2528-batch6` 一键断网沙箱运行脚本（结清 `R217-7`）。

</details>

**修复**

<details><summary>WKWebView 中文输入法上屏误提交与窄分屏卡片按钮换行修复</summary>

- 统一 `SubagentView` 历史子代理追问框与 `GitPluginInstallSection` Git 地址输入框经 `isImeReactKeydown` 守卫（覆盖 WebKit `keyCode === 229` 与 `Process` 帧）并纳入 `check-r147-ime-guard` 永久看守；为 `AutoModeCard` 右侧操作按钮组补齐 `flex-wrap` 防 280px 窄窗格裁切，并将权限应答重新收敛回 `respondPermission` 单入口。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.502">v0.2.502</a></b>(2026-12-26)· 修复 1 条</summary>

**修复**

<details><summary>第三方 Provider 本地代理 90 秒响应头硬超时误杀修复（r309）</summary>

- 将内置 OpenAI 兼容转换代理（`127.0.0.1:8788`）与 Anthropic 兼容透传代理（`127.0.0.1:8789`）的上游响应头超时从硬编码 `90s` 放宽至 `300s`（对齐 Node `undici` 默认 `headersTimeout`），并支持通过 `CGUI_UPSTREAM_HEADERS_TIMEOUT_MS` 环境变量在 `100..300000ms` 区间内安全覆写，解决大上下文 prefill、深度思考、非流式子请求及上游高峰排队超过 90 秒被本地代理提前掐断报 `502 upstream fetch failed: This operation was aborted` 的问题。
  - 响应头超时报错统一输出明确文案 `upstream fetch failed: upstream headers timeout (300s)` 并保持 `x-should-retry: false` 防止重复扣费；同步识别底层 `UND_ERR_HEADERS_TIMEOUT` 竞态错误避免被误判为连接重置而误发 `probeUpstreamAuth` 二次探测。
  - 为两路本地代理补齐幂等且并发安全的 `stopOpenAIProxy` / `stopAnthropicProxy` 启停状态机与客户端断开提前返回保护，收到响应头即清除定时器，不切断长流式正文。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.501">v0.2.501</a></b>(2026-12-24)· 修复 2 条</summary>

**修复**

<details><summary>重接运行中提前显示用量、速率与重做按钮修复（r307）</summary>

- 修复刷新或切回会话重接（reattach）仍在后台运行的多步工具调用回合时，因历史 `.jsonl` 已累计前序 API 调用的中间态 `usage`，导致气泡底部提前渲染「输入 / 输出 / tok/s 速率 / 费用」及顶部「重做」、底部「重做这条回复」按钮的问题。
  - 完整覆盖默认折叠头承载视图与无折叠头承载场景（聊天模式、末段正文、带重接尾巴、停止中、压缩中），上一轮已完成历史回合不受误伤，当前回合结束或手动停止后立即恢复显示。

</details>

<details><summary>直播期间重拉历史后已并入消息倒挂到 AI 回复上方修复（r308）</summary>

- 修复直播进行中触发历史重拉（如切会话切回命中快照种回）时，本回合已落盘的「已并入」消息（`attachment{queued_command}`）穿透 `streamHistCutoff` 历史截断并被下方切流移除，导致多条并入消息全部堆在正在直播的 AI 回复最上方的问题。
  - 补齐 CLI 在工具边界吸收并入消息出队后的流内闭包接力、切会话渲染期缓存同步与回退 `seenUuids` 覆盖，并加固并入切段回合收尾 `roundLanded` 末段正文校验，保证直播中与回合结束后消息顺序全程一致。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.500">v0.2.500</a></b>(2026-12-24)· 新增 1 条 · 优化 1 条</summary>

**新增**

<details><summary>公开版全量同步（v0.2.497–v0.2.499，r285–r306）</summary>

- 随 `v0.2.500` 公开版同步发布本阶段全部核心能力：定时自动化任务与收件箱（`r300`）、会话专属「制品（Artifacts）」抽屉与离线 React 19 / JSX 安全沙箱（`r303` / `r306`，收敛为 3 类交付物并补齐 4 处区域拖拽）、跨平台系统媒体控制与滚动歌词桥接 `window.__cguiMedia`（`r298` / `r305`）、侧栏独立「置顶」栏目与多维筛选（`r302`）、简洁首页模式（`r291`）、左侧会话批量多选删除（`r295`）、单屏消息区边界拖拽调宽（`r293`）、1–6 分屏横向自由滑动（`r294`）、右侧功能面板统一宽度记忆至 840px（`r286`），以及桌面操控一键授权引导与「禁用桌面操控内置浏览器工具」开关（`r288` / `r297`）。

</details>

**优化**

<details><summary>项目文档与发版说明同步</summary>

- 同步更新中英文 `README`、`npm/README.md` 与 `docs/computer-use.md` / `docs/terminal.md`，对齐桌面操控开关与原生选程序、定时自动化、系统媒体桥及 Artifacts 抽屉最新行为，并完成 `0.2.500` 跨平台兼容审查。

</details>

</details>

<details>
<summary><b>v0.2.499</b>(2026-12-24)· 优化 1 条 · 修复 1 条</summary>

**优化**

<details><summary>Artifacts 抽屉交付物收录收敛与安全边界加固（r306）</summary>

- 将「制品（Artifacts）」抽屉与「审查」面板彻底分工，仅收录 3 类面向人工审阅/演示的交付物：① 规划计划书（`ExitPlanMode` 与 `~/.claude/plans/` 单层直属非隐藏 `.md`/`.mdx` 只读白名单）；② 对话内独立可预览代码块（`html` / `svg` / `mermaid` / `jsx` / `tsx`）；③ 本会话首次成功 `Write` 新建的 8 种非隐藏交付文档（`.md` / `.mdx` / `.markdown` / `.html` / `.htm` / `.svg` / `.mmd` / `.mermaid`）。
  - 彻底移除「代码」分类、普通源码与落盘 `.txt` / `.jsx` / `.tsx` 扫描、仅被 `Edit` 修改的老文件、分层项目元文件及 17 类工程维护目录（同时保护 `.claude/worktrees/` 内合法文档）；顶栏筛选精简为「全部 / 文档与计划 / 交互预览」3 项互斥选项，盘面计划文件隐藏「文件树」入口且导出仅用纯文件名。
  - 加固计划目录两级实时 `lstat` 禁软链与单句柄 `O_NOFOLLOW` 1 MiB 限量读盘、worktree 软链反穿透与 Linux 大小写边界拦截，以及导出接口禁覆写 `.claude` 与自定义 `CLAUDE_CONFIG_DIR`（超时 504 / 错误 fail-closed 403，全链路零本地路径泄露）。

</details>

**修复**

<details><summary>Artifacts 面板 4 处区域全量可拖拽调节（r306）</summary>

- 为 Artifacts 抽屉补齐宽屏制品列表栏（`148–380px`，默认 `210`）、宽屏 Markdown 侧栏 TOC（`136–320px`，默认 `188`，常规停靠态即自动显现）、窄屏顶部列表高度（`76–360px`，默认 `156`）与浮动覆盖态外框左缘骑跨分隔条（`left: -4px; width: 8px`）4 处拖拽手柄。
  - 全面支持 `localStorage` 独立记忆、双击一键复位、拖动中实时动态夹紧防溢出、跨 `680px` 宽窄切换清轴零残留、`--ui-zoom` 1:1 折算、零位移单击不覆写偏好，以及横扫 HTML / React 沙箱 `iframe` 不吞指针不粘滞。

</details>

</details>

<details>
<summary><b>v0.2.498</b>(2026-12-23)· 新增 2 条 · 优化 1 条 · 修复 3 条</summary>

**新增**

<details><summary>会话专属 Artifacts 抽屉与 React / JSX 离线安全沙箱（r303）</summary>

- 新增右侧第 15 面板「制品（Artifacts）」抽屉（侧栏快捷面板与会话头常驻带计数入口），自动聚合当前会话通过 `Write` / `Edit` / `MultiEdit` 写出的落盘文档与代码、规划计划书（`ExitPlanMode`）及对话内可预览代码块，并按文件路径自动串联多版本历史（v1 / v2 / … / 最新）、支持源码 / 预览 / Diff 三态切换、退出扩大态一键跳回所属对话回合与安全双通道导出 / 访达定位。
  - Markdown 制品内嵌 H1–H4 自动目录导航（TOC），支持目录折叠、阅读进度自动高亮（ScrollSpy）与缩放倍率精准锚点跳转。
  - 新增全离线零 CDN 的 React 19 / JSX / TSX 安全预览沙箱（懒加载 `sucrase`，首屏体积零增量），内置 96 个常用 Lucide 图标与安全降级占位、严格无同源权限隔离与离线 CSP 策略、源码行号还原与报错一键「发给 AI」、256 KiB 体积上限、3000ms 死循环看门狗一键中止及 4 实例内联配额；抽屉内 SVG 预览统一经清洗转非同源静态图片渲染。

</details>

<details><summary>侧栏独立「置顶」栏目与多维筛选（r302）</summary>

- 侧栏工作区列表顶部新增独立「置顶」栏目，同时支持置顶单个会话与整个工作区文件夹，下方主列表保持原位并保留图钉标记。
  - 侧栏视图菜单新增 3 项临时筛选（按最近活跃时间 / 仅看运行中或待处理未读 / 仅看已归档）及跨端持久化的「显示自动化会话」开关。

</details>

**优化**

<details><summary>快捷面板「更多 ▾」角标降噪（r302）</summary>

- 左侧快捷面板右上角「更多 ▾」按钮仅聚合未固定面板中的待处理提醒（红点），不再因为后台会话进程运行中而常亮未读绿点。

</details>

**修复**

<details><summary>macOS 第三方音乐软件媒体控制全面修复（r305）</summary>

- 废弃损坏的 JXA `NSEvent.CGEvent` 桥接，改为第三方播放器声明式「控制 / Controls」菜单栏精准优先通道 + 随包原生 `darwin-media-key` 辅助程序（公开 AppKit / CoreGraphics / IOKit 接口），后台播控不抢焦点且可准确读取真实播放态。
  - 统一 8 档活跃播放器优先级排序与单循环首位锁定，修复空闲 `Music.app` 截胡网易云音乐、QQ 音乐等第三方播放器的问题。

</details>

<details><summary>第三方本地代理 Provider 点击「拉取最新」模型弹窗修复（r304）</summary>

- 修复经本地转换代理接入的第三方模型提供商（如 DeepSeek、Gemini 等）在输入框模型选择器点击「拉取最新」时不弹出勾选窗口的问题，与服务商编辑页统一弹出 `ModelPickModal` 勾选应用。

</details>

<details><summary>快捷面板英文标签下伸字形截断修复</summary>

- 调整左侧快捷面板瓷砖文字行高，修复「Agent」字母 `g` 下半截被裁切显示不全的问题。

</details>

</details>

<details>
<summary><b>v0.2.497</b>(2026-12-23)· 新增 6 条 · 优化 5 条 · 修复 6 条</summary>

**新增**

<details><summary>定时自动化任务与收件箱（r300）</summary>

- 新增「自动化」面板，支持按周、固定间隔或一次性（按所选 IANA 时区墙钟精准调度）在指定工作区或隔离 Worktree（新建 / 复用）中无人值守定时执行任务，支持一键立即运行、暂停/恢复、取消在跑与默认暂停保护。
  - 内置自动化收件箱，集中回看每次执行的产出摘要、状态筛选与独立工作树安全清理；桌面端支持系统原生通知，并在权限门控（隔离桌面操控工具注入）、并发队列、停机安全与 Windows 路径防触网方面全量加固。

</details>

<details><summary>跨平台系统媒体控制与滚动歌词桥接（r298）</summary>

- 内置零配置跨平台系统级媒体状态读取与播控（支持播放/暂停/切歌及一键唤起网易云、QQ 音乐、Apple Music、Spotify、汽水音乐、酷狗、酷我等客户端），接入免费免登歌词源实时同步时间轴滚动歌词。
  - 向 T2 自定义皮肤暴露只读冻结宿主对象 `window.__cguiMedia`，支持按需订阅、零订阅零轮询与皮肤卸载自动清理。

</details>

<details><summary>简洁首页模式（r291）</summary>

- 首页与设置页新增简洁首页开关，可一键隐藏顶部用量概览卡片与日历热力图，仅保留居中问候与输入框，避免遮挡自定义皮肤人物形象与背景视觉。

</details>

<details><summary>单屏消息区宽度拖拽调节（r293）</summary>

- 在单屏对话视图下支持直接拖动消息流左右隐藏边界自由调整内容宽度（同步作用于 AI 回复与用户消息），并持久化记忆偏好。

</details>

<details><summary>左侧会话批量多选删除（r295）</summary>

- 侧栏工作区列表新增批量管理模式，支持跨项目多选会话并一次确认批量删除，完整保留删除互斥锁与在跑回合保护。

</details>

<details><summary>「禁用桌面操控内置浏览器工具」开关（r297）</summary>

- 桌面操控设置新增独立开关，开启后彻底屏蔽 `cua-driver` 内置浏览器工具调用，防止不需要浏览器操控时反复自动拉起浏览器；切换后自动失效会话复用键即时生效。

</details>

**优化**

<details><summary>1–6 分屏横向自由滑动浏览（r294）</summary>

- 多分屏超出可视宽度时支持连续横向滚动浏览，不再将非活动分屏折叠为标签条且不被左右侧栏遮挡；切换聚焦窗格时自动平滑滚动对齐视野。

</details>

<details><summary>右侧快捷面板共享统一宽度记忆（r286）</summary>

- 全部 13 个右侧功能面板统一共享并持久记忆用户拖出的面板宽度（最高支持 840px），在各面板间切换不再反复跳回默认窄宽。

</details>

<details><summary>桌面操控授权流程简化（r288）</summary>

- 提供一键基础授权引导、全应用一键放行开关与系统原生文件选择器添加应用，不再要求手动查找并填写应用路径。

</details>

<details><summary>自定义皮肤导入流程简化与 AI 提示词全面增强（r287 / r301）</summary>

- 将复杂的显示层/代码层双提示词收敛为面向普通用户的单一导入式自定义皮肤流程。
  - 全面升级 AI 皮肤提示词规范：覆盖首页标准/简洁双形态适配、全区域明暗强对比度底线（正文 ≥ 7:1、次级 ≥ 4.5:1）、快捷面板瓷砖（`[data-cgui="panel-dock"] button[aria-pressed]`）与周边面板统一风格、全区域禁用 emoji 且图标元素一眼表意，以及开放动画与小游戏等创意元素（附禁外网、省电暂停与完整卸载护栏）。

</details>

<details><summary>首页热力图补齐周日「七」标签</summary>

- 首页日历热力图左侧行标签补齐周日「七」，完整呈现「一 / 三 / 五 / 七」。

</details>

**修复**

<details><summary>顶栏点击文件夹自动滚动定位侧栏工作区（r285）</summary>

- 点击左上角当前工作区文件夹按钮后，除在左侧项目树中展开外还会自动平滑滚动至该工作区位置，无须手动翻找。

</details>

<details><summary>Windows 更新图标后任务栏残留旧图标修复（r289）</summary>

- Windows 安装器收尾增加刷新系统图标缓存钩子，并在 `build.rs` 监听图标资源变更，避免升级新图标后任务栏仍显示旧缓存图标。

</details>

<details><summary>修改自动压缩窗口后第三方 1M 模型缓存失效修复（r290）</summary>

- 保存 `autoCompactWindow` 设置时主动失效 `resolvedWindowCache`，修复 Windows 与 macOS 上修改自动压缩窗口后仍命中旧缓存显示 200K 上下文窗口的问题。

</details>

<details><summary>增删皮肤确认后保持主题/皮肤面板展开（r292）</summary>

- 修复删除或导入皮肤点击确认弹窗后主题/皮肤浮层立刻收起的问题，支持连续管理皮肤，并修正弹窗层级。

</details>

<details><summary>皮肤移位顶栏时消除 macOS 左上角多余留白（r296）</summary>

- 自定义皮肤隐藏或移位顶栏时自动撤除 macOS 红黄绿灯预留安全区，消除面板收纳按钮与侧栏间的大片异常空隙。

</details>

<details><summary>全界面 11 项实操 UI 交互与布局缺陷修复（r299）</summary>

- 修复全界面实操巡检发现的 11 项点击交互、面板拖拽越界、文本/图标遮挡与浮层溢出问题。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.496">v0.2.496</a></b>(2026-12-23)· 修复 2 条</summary>

**修复**

<details><summary>上传附件卡片保留原始文件名与防 WebKit 断行空格（r284）</summary>

- 修复待发送输入框与已发送消息气泡中上传的图片/PDF 附件被后端临时落盘路径（`cgui-attachments/<uuid>`）覆盖为 UUID 名称的问题；真实本地同名文件仍保留最近一级父目录区分，并贯通 macOS NFD/NFC 归一化。
  - 按视觉列宽与容器宽度分档决定是否拆分主干与扩展名（图片底条 / 文件卡 / 消息气泡三档），超长上传名截断后悬停 `title` 同时保留完整原文件名与路径，常规短文件名在 WebKit 下连续渲染不再插空格。

</details>

<details><summary>公开版同步（r281–r284）</summary>

- 随 `v0.2.496` 公开版同步发布：移除压缩分隔线 `✅` 图标（r281）、修复第三方 1M 模型设置显式自动压缩窗口后跌回 200K（r282）、全新深色「曜石夜枭 × CC」全平台应用图标（r283）及上述附件文件名修复（r284），并完成全量单测（812/812）与全套验收回归归因。

</details>

</details>

<details>
<summary><b>v0.2.495</b>(2026-12-22)· 优化 1 条</summary>

**优化**

<details><summary>全新应用图标「曜石夜枭 × CC」（r283）</summary>

- 全平台替换为深曜石哑光底 + 对称双 `C` 几何夜枭图腾与暖陶双瞳尖喙设计；macOS `.icns` 按 Apple HIG 824×824 安全区精修对齐 Dock 尺寸，同步更新 Windows `.ico`、Tauri 全尺寸图标、PWA 图标与浏览器标签页 favicon。

</details>

</details>

<details>
<summary><b>v0.2.494</b>(2026-12-22)· 修复 1 条</summary>

**修复**

<details><summary>第三方 1M 模型设置显式自动压缩窗口后跌回 200K 修复（r282）</summary>

- 拆分「显式自动压缩窗口（`autoCompactWindow`）」与「模型物理窗口注入（`CLAUDE_CODE_MAX_CONTEXT_TOKENS`）」：第三方非 `claude-` 模型在设置页选定 500K / 1M 等显式压缩窗口时，仍会注入真实物理窗口并按两者取小生效，不再被钳回 200K；同时防止 128K 小窗模型超出物理上限，且常驻进程在含后台任务时切换自动压缩窗口会立即冷启生效。

</details>

</details>

<details>
<summary><b>v0.2.493</b>(2026-12-22)· 优化 1 条</summary>

**优化**

<details><summary>移除压缩分隔线中的勾选图标（r281）</summary>

- 去掉 `/compact` 压缩分隔线前的 `✅` 图标，保留干净的纯文字提示「上下文已压缩，可继续对话。」。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.492">v0.2.492</a></b>(2026-12-22)· 修复 1 条</summary>

**修复**

<details><summary>同步内置皮肤渲染与可读性精修至公开版（r279 / r280）</summary>

- 公开版同步合入 5 套内置 T2 皮肤的完整视觉修复：卡片规则收窄至 `button[aria-pressed]` 不再误伤「更多 ▾」按钮、快捷面板网格补充留白消除阴影裁切、用户消息样式收窄至 `.chat-user-bubble` 消除通栏大边框，以及修复 4 套皮肤浅色模式会话标题栏与浮层黑底黑字问题（全部 80 组明暗表面对比度 ≥ 7:1）。

</details>

</details>

<details>
<summary><b>v0.2.491</b>(2026-12-22)· 修复 1 条</summary>

**修复**

<details><summary>内置皮肤用户气泡满宽横幅与浅色栏黑底黑字修复（r280）</summary>

- 将 5 套内置皮肤的用户消息样式精确收窄至 `[data-cgui="message-user"] .chat-user-bubble`，不再对满宽外层消息行容器刷底色与大边框。
  - 修复 `manga-pop` / `grand-line` / `black-myth` / `nerv-eva` 浅色模式下全局 `--glass-bar-bg`（及 `nerv-eva` `--glass-thick-bg`）误用深黑/深紫底导致会话标题栏等浅色区出现黑底黑字的问题，全套 5 皮肤 80 组明暗表面对比度全部锁定 ≥ 7:1。

</details>

</details>

<details>
<summary><b>v0.2.490</b>(2026-12-22)· 修复 1 条</summary>

**修复**

<details><summary>5 套内置 T2 皮肤渲染与快捷面板阴影裁切精修（r279）</summary>

- 将 5 套皮肤对快捷面板卡片的样式选择器全部收窄至 `button[aria-pressed]`，避免误伤右上角「更多 ▾」轻按钮；为快捷面板网格补充四周呼吸留白，消除硬投影与悬停弹跳被滚动容器切平的问题。
  - 对齐 5 套皮肤在浅/深双态下的侧栏、输入框与消息气泡表面层次，收敛 `ghibli-sky` 与 `manga-pop` 小格描边与阴影比例，使实际应用效果与设计原型保持一致。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.489">v0.2.489</a></b>(2026-12-22)· 修复 1 条 · 说明 1 条</summary>

**修复**

<details><summary>更新说明与新版本弹窗居中修正与子条目完整展示（r278）</summary>

- 修复内容区居中浮层（更新说明弹窗、发现新版本提示）在版式 C 下因 `--content-left` 偏移被相对定位容器抵消而偏左的问题，改为沿 `offsetParent` 累加至根容器 `data-cgui-app-root`，在任意侧栏宽度与缩放档位下均精准居中于可见内容区。
  - 修复 `gen-release-notes` 解析器丢弃二级缩进子列表的问题，完整保留 `0.2.486`–`0.2.489` 与历史版本嵌套条目，同步更新弹窗与 README 折叠正文；移除弹窗头部 emoji 图标改用矢量图标。

</details>

**说明**

<details><summary>公开版累计更新与 Windows 平台边界</summary>

本公开版累计包含自 `v0.2.469` 以来的版式 C 一体化贯通顶栏、120fps 拖动、输入框模型选择与不限格快捷面板、15 套精选双态配色、5 套原创带特效 T2 内置皮肤、纯模型解码吐字测速、工作区信任与 `.mcp.json` 审批、内置电脑操控驱动、原生文件还原与权限判定加固等全部更新；自 `0.2.470` 起新增与重构的 Windows 底层能力已完成代码侧跨平台适配与审查，尚未在 Windows 物理机完成全项真机复核（属实验性支持）。

</details>

</details>

<details>
<summary><b>v0.2.488</b>(2026-12-22)· 新增 2 条 · 优化 1 条</summary>

**新增**

<details><summary>15 套精选双态主题色板与新默认配色「曜石暖陶」（r277）</summary>

- 将默认主题升级为更克制的冷灰分层与温润暖陶点缀（浅色冷灰侧栏 `#F6F6F8` + 纯白主舞台 + `#C45A36`；深色冷蓝墨灰 `#161619` + `#D96E48`/`#C0522E`），配套 14px 实体输入框、12px 弥散浮层、10px 微悬浮快捷瓷砖与多屏聚焦暖陶顶线。
  - 新增 9 套高质感浅/深双态配色家族（青瓷静石、靛青工坊、松烟苔绿、绯砂赤墨、琥珀黑金、雾梅烟紫、冰川钴蓝、钛灰无彩、焙铜暖啡），连同默认与保留的 5 套经典主题（玻璃拟态、暖陶、炭橘、青碧、晴空）精简为 15 套精选主题；历史已保存的旧主题自动平滑回退。

</details>

<details><summary>5 套原创带特效内置 T2 皮肤（r277）</summary>

- 全量替换旧内置皮肤为 5 套零 emoji、零简笔画水印、带轻量 Canvas/CSS 互动特效且完整可卸载的原创 T2 皮肤：**伟大航路 · 航海令**（海风金尘漂浮 + 发送星辉）、**初号机 · MAGI 指挥台**（黑橙巡航警戒带 + 六边形同步涟漪）、**玄墨金漆 · 东方神话**（鎏金余烬上浮 + 水墨金环波纹）、**夏日云海 · 手绘绘本**（蒲公英绒毛 / 夜间油屋萤火虫双态切换）、**热血漫画 · 黑墨网点**（纯黑分镜硬影 + 发送矢量爆发星芒），全部尊重减弱动态效果与后台标签暂停渲染。

</details>

**优化**

<details><summary>顶栏减负、模型选择器迁入输入框与快捷面板解除 4 格上限（r277）</summary>

- 移除顶栏与会话头重复的全局缓存命中率胶囊，保持顶栏聚焦于工作区、服务商与分屏控制。
  - 模型选择器迁入桌面会话与首页输入框底部权限模式左侧（轻量无框样式、向上弹出、240px 极窄分屏自适应收拢，多个窗格共享带单调代次守卫的目录加载器防覆盖与支持失败重试）。
  - 取消等待回复时服务商头像的缩放呼吸动画；解除左侧快捷面板 4 格固定上限，支持自由固定 0–12 项（固定一项即在网格新增一项，全部固定时「更多」浮层自动给出提示）。

</details>

</details>

<details>
<summary><b>v0.2.487</b>(2026-12-22)· 优化 1 条 · 修复 1 条</summary>

**优化**

<details><summary>版式 C 120fps 拖动与视觉质感精修（r276）</summary>

- **左右面板与分屏分隔条零卡顿拖动**：左侧栏、右侧功能面板与多屏中间分隔条在拖拽期间全部改为 `requestAnimationFrame` 直接写 DOM 尺寸（按 `--ui-zoom` 折算布局像素并暂停过渡与 `ResizeObserver` 重排），实现 0 次 React 全树重渲染与 0 次实时磁盘写入，松手后一次性提交状态并落盘持久化。
  - **顶栏分屏与「更多」短名回归清爽**：顶栏分屏选择器恢复紧凑单按钮「分屏[:N] ▾」与 1–6 屏网格菜单，释放顶栏留白；左侧快捷面板「更多」浮层全面恢复简洁短名（`文件` / `终端` / `审查` / `监控` / `Agent` / `工具` / `技能` / `用量` / `市场` / `指令` / `进程` / `生图`）。
  - **三层明度分层与微悬浮快捷卡片**：在默认与全部非玻璃配色下为左栏/收起轨与纯白主舞台建立柔和冷灰分层，4 格快捷面板升级为微悬浮圆角卡片 + 干练选中反差，补齐侧栏悬停反馈与浮层多层次弥散阴影（完全保留玻璃拟态与自定义皮肤覆写）。

</details>

**修复**

<details><summary>全皮肤输入框聚焦零额外边框（r276）</summary>

在样式顶层兜底压制任意内置或外部导入皮肤（含 `[data-cgui]:focus-visible !important`）对会话/首页 `<textarea>` 强加的聚焦外框，收敛 `whale-song` / `xp` 输入框 `:focus-within` 粗描边，并完整保留键盘 Tab 导航焦点环；同步补充皮肤提示词焦点规范。

</details>

</details>

<details>
<summary><b>v0.2.486</b>(2026-12-22)· 新增 1 条 · 修复 3 条 · 说明 1 条</summary>

**新增**

<details><summary>版式 C 深度重构与 macOS Overlay 一体化顶栏（r274 / r275）</summary>

- **贯通融合顶栏与平台适配**：macOS 原生桌面窗口启用 `TitleBarStyle::Overlay` + `hidden_title`，红黄绿灯自然悬浮于贯通顶栏左上（原生全屏自动撤除左侧安全区，退出即恢复）；Windows 保持原生标题栏无冗余留白；顶栏保留完整「主题 ▾」弹层与使用指引，窄窗按组级原子退化；分屏切换升级为 `1/2/3屏` 唯一直选（支持 `4–6屏` 扩展）且记忆各分屏比例，双击相邻分隔条仅均分该相邻两格。
  - **左侧栏快捷面板与收起态全工具轨**：彻底移除最右侧常驻竖轨释放主区宽度；左侧栏展开态顶部新增 0–4 格可自定义快捷面板 + 「更多」锚定浮层（点击外部/Esc 收起，完整保留原有工作区折叠树与搜索/分组/Worktree 操作）；收起态呈现 44px 竖轨直接展示全部 12 项功能图标；自定义固定顺序与全局 `⌘/Ctrl+1..0` 快捷键解耦。
  - **底栏版本号位零抖动双链路更新**：移除右下角独立悬浮更新钮，统一收敛至左侧底栏「设置」右侧的版本号位；采用 8 级优先级真值表与隐式占位实现全状态切换宽度零抖动，点击外层仅开关双链路浮层不误触发下载/重启，关浮层或切面板不中断后台下载；重启前继续执行主动启动竞态与服务端 fail-closed 双重阻断及运行中会话内联二次确认。
  - **右侧面板专属宽、作用域锁定与窄窗无损退让**：按面板独立记忆专属宽度并改用单线拖拽分隔条；多屏下活动窗格加柔亮焦点边线，项目级面板标题栏清晰标注「项目 / 分支」并支持内存态「锁定当前项目」；内置终端与文件审查支持「扩大到主区 / 还原侧栏」（保持同槽位不卸载 PTY 与聊天草稿）；窗口拉窄或展开右面板触发窄窗无损退让，先将右面板转「窄窗浮动」，仍不足时将非活动分屏折为可切换标签条，拉宽自动恢复且不丢草稿。
  - **五项交互细节与皮肤/指引同步**：对话图片保持真实宽高比与受控预览框，保留 `loading="lazy"` 并在非贴底阅读时保护滚动锚点不跳动（同源 `/api/` 仅白名单放行只读图片端点并防编码穿越）；复制与远程控制按钮文案切换零抖动；工具栏采用独立实体点击盒且为附件关闭钮补安全外扩热区；同名文件自动补最近父目录并保留复合扩展名（兼容 Windows 反斜杠与 UNC 路径）；弹窗/浮层轻量过渡并支持减弱动态效果；同步适配 `miku`/`xp` 内置皮肤与自定义皮肤提示词、使用指引步骤。

</details>

**修复**

<details><summary>输入框焦点视觉去黑框（r274 / r275）</summary>

移除鼠标点击输入框时浏览器默认生硬黑色外框，改为外层输入框容器 `:focus-within` 柔和提亮，同时完整保留键盘 Tab 导航的清晰 `:focus-visible` 焦点环。

</details>

<details><summary>Windows 家目录对齐与 WebView2 缩放适配（r272）</summary>

桌面端 Rust 侧统一按平台口径解析用户主目录（Windows 优先读取非空 `USERPROFILE` / `HOMEDRIVE+HOMEPATH`），避免配置了异值或空串 `HOME` 的 Windows 机器与后端路径失配触发窗口凭证门 403；工作区信任弹窗与更新浮层统一改用 `--app-w` / `--app-h` 缩放不变量，防止 WebView2 高缩放下内容撑出视口；同步加固 Windows 进程启动时间 PowerShell 绝对路径与 `-ExecutionPolicy Bypass`、`ProgramFiles` 环境变量大小写回落、电脑操控运行时默认日志落盘 `server.log` 及会话分叉子进程 `windowsHide: true`。

</details>

<details><summary>多窗口观测同一会话防互踢修复（r273）</summary>

同页活跃流释放通知携带释放窗格令牌，订阅方忽略自身窗格释放事件且仅在存在后台进程时唤醒接流，修复多标签页或桌面/手机同时打开同一运行中会话时接管闩锁被自清除导致的双端互踢。

</details>

**说明**

<details><summary>Windows 平台真机验证边界</summary>

自 `0.2.470` 起新增与重构的内置电脑操控驱动、后台代理权限钩子、工作区信任、远程控制、原生文件还原与权限判定等能力均已完成代码侧跨平台适配与单元测试，但尚未在 Windows 物理机完成全项真机实测（属实验性支持，欢迎反馈具体环境现象）；仓库内 `*.bat` 脚本按 CRLF 检出。

</details>

</details>

<details>
<summary><b>v0.2.485</b>(2026-12-22)· 修复 5 条</summary>

**修复**

<details><summary>回退、草稿与双屏流式交互加固（R216 / R247 / R196 / R198 / 新R2）</summary>

为交付门与历史操作接口补齐兜底超时（含压缩片段 150s 上限），补全撤回 409 竞态与窗格归属守卫及回滚早退 stash 清理；回复定稿副本改用 `startTransition` 消除重影闪烁；新会话首页文字与附件随草稿持久化；草稿附件落盘自动剥离超限预览并提示写盘失败；后台排空受理后核对不到进程不再静默删除（超时转人工复核）；同页双屏打开同一会话时抑制另一窗格抢占重连，发消息窗格不再丢失回复。

</details>

<details><summary>队列思考强度热切与核对超时上限（R223-1 / R237-2）</summary>

回复进行中经排队或引导发出的消息透传当前思考强度并在推入前短超时热切，预检未过或档位未变直接同步跳过；核对保持态新增 10 分钟总等待上限，超时自动转人工复核。

</details>

<details><summary>会话删除锁、原生文件还原与遗留备份清理（R228-3/4/5/6/8/10）</summary>

删除会话纳入按会话互斥锁并在锁前中止在跑续接进程，防止并发写复活记录；真还原与单文件恢复拦截排队中消息；续接进程按本轮备份登记匹配工作目录（不匹配回 409），单文件恢复安全认可同仓 `.claude/worktrees` 真实目录边界；设置页「回滚点占用」新增已删会话遗留的命令行原生备份统计与按三条件清理。

</details>

<details><summary>MCP 配置降级、远程控制与跨平台启动加固（R229-7 / R230-1/2/3 / R249-12/16/17/27 / R241-3）</summary>

工作区 `.mcp.json` 损坏、带 BOM 或超限时独立降级，不再牵连 `.claude.json` 导致全部开关 503；http/sse 类型 `.mcp.json` 服务器在批准行展示目标 URL，修复窄面板卡片挤压与菜单锚定；远程控制启动交互式 CLI 同步套用 `.mcp.json` 未批准拦截；统一 5 处文件管理器打开路径逻辑并兼容 Windows 空格/逗号/盘符根；后台代理空 MCP 配置改为持久化文件并优化参数顺序；越界强制确认删除卡回车默认「仅本次允许 ↵」；加固 Windows 读配置重试与 PID 复用防误杀。

</details>

<details><summary>历史备份跨重启清理、守护退避与代理防绕过（R209-2 / R248-2 / R181-1/2 / R242-1）</summary>

已删会话备份的连续两轮状态跨重启持久化至 `~/.claude-gui/histbak-gone-state.json`；应用内重启改用专属退出码 75，守护脚本对 30 秒内退出码 0 同样执行指数退避；同主机重定向第二跳前重新校验公网地址守卫，非 Gemini 生图拉取模型列表接入代理；模型/插件列表文本解析改为线性扫描。

</details>

</details>

<details>
<summary><b>v0.2.484</b>(2026-12-21)· 修复 3 条</summary>

**修复**

<details><summary>命令权限判定边界与防绕过加固（R225-6 / R241-13b / R254-1）</summary>

加固 PowerShell 嵌套 shell、provider 写入、动态成员调用与窄判据拦截，封堵 Bash 跨续行 `$`、命令替换、反引号、变量展开、花括号列表与算术/heredoc 组合拆词绕过，并全链路补齐 16 KB 线性预算，消除极端构造下的性能退化。

</details>

<details><summary>中转代理流解析性能与上游报错脱敏加固（R240-11）</summary>

重写 Anthropic/OpenAI 中转代理的流式扫描与 5 轨互补滑窗，消除 16 MiB 连续注释流与纯空白响应下的 CPU/内存放大；封堵超长块跨分片换行边界、非 SSE 断连/超时正文的明文凭证泄露及流出口未取消上游连接问题；统一对 ANSI/URL/JSON/HTML/多行拆分等混淆凭证做整体脱敏。

</details>

<details><summary>并发文件限量读取合并与 MCP 配置回读超时守卫（R230-8）</summary>

在 `readRegularFileCapped*` 中引入纯词法键在途读取合并与升限兜底机制，避免阻塞路径在并发请求下耗尽线程池；会话路径回读耗尽总时限时不再误判无变化或继续拉起中和进程。

</details>

</details>

<details>
<summary><b>v0.2.483</b>(2026-12-21)· 新增 1 条 · 修复 3 条</summary>

**新增**

<details><summary>纯模型解码吐字速度（tok/s）与悬停明细</summary>

服务端实时采集每次模型调用的首字延迟（TTFT）与纯流式解码耗时，剥离工具执行、人工审批等待、子代理与失败重试干扰，并对假流式缓冲突吐与极短输出自动回落全请求口径；按步旁路安全落盘至 `~/.claude-gui/turn-metrics/`（不改写 CLI 原始记录，删会话同步清理、分叉独立隔离）；回合底部行内保持 `XX.X tok/s`，悬停用量行在原有 3 行缓存明细后追加速率、首字延迟、计算模式与整轮耗时，历史老会话无感回落整轮口径。

</details>

**修复**

<details><summary>实时与刷新读盘速率一致（R251-1 / R251-2）</summary>

流式结束与刷新读盘共用同一聚合口径并累加收尾去抖窗续跑耗时，消除速率跳变；丢弃空助手回合或连续两次无回复提问后清空上一回合引用，避免后续系统耗时误累加到前一轮。

</details>

<details><summary>右下角更新重启防误杀与检查态提示（REL483-6）</summary>

重启前向服务端核对 CLI 更新状态改为 fail-closed（接口报错、超时或返回异常结构均弹窗拦截并提示稍后重试）；自动更新检查期间右下角按钮悬停明确显示「正在检查 CC-GUI 更新…」。

</details>

<details><summary>Windows 电脑操控运行时与应用枚举补齐（REL483-5，代码侧）</summary>

补齐 Windows 侧进程启动时间（含异步热路径缓存）、进程可执行路径与 `taskkill /T /F` 进程树终止，实现单次异步 PowerShell 应用枚举、两阶段清洗、按名申请与歧义提示，异步化 Session 0 检测并加固驱动下载解压脚本（Windows 真机验证待物理机复核）。

</details>

</details>

<details>
<summary><b>v0.2.482</b>(2026-12-20)· 修复 1 条</summary>

**修复**

<details><summary>工具（MCP）面板首帧崩溃与错误边界粘连</summary>

修复打开右侧「工具」面板时 `wsState` 初始为空导致首帧抛出 `null is not an object (evaluating 'E.mcpjson')` 渲染出错的问题；同时为右侧面板错误边界按面板标识重置状态，单个面板异常时切换至其他功能面板不再被错误页粘住。

</details>

</details>

<details>
<summary><b>v0.2.481</b>(2026-12-20)· 优化 2 条 · 修复 1 条</summary>

**优化**

<details><summary>右下角就地后台更新与面板解耦</summary>

将 CC-GUI 本体更新（自动更新与一键下载流）及 Claude Code CLI 更新状态全部提升至应用级全局管理，关闭或切换右侧功能面板不再中断更新或丢失下载进度；右下角更新按钮平时隐藏、有更新/更新中/结束态时出现，点击在右下角弹出紧凑浮层就地启动并可随时收起，按钮实时显示进度百分比或更新态，设置面板与右下角进度日志完全同步。

</details>

<details><summary>右侧功能竖轨图标对齐</summary>

调整 4 处功能面板图标以匹配文本语义（监控改用波形图标、Agent 改用机器人图标、工具改用扳手图标、市场改用扩展包图标），桌面竖轨与手机菜单同步生效。

</details>

**修复**

<details><summary>Claude Code CLI 更新半装期误报路径失效与误重启中断</summary>

CLI 更新进行中时，版本检测与安装列表接口屏蔽 `npm` 替换二进制期间的半装窗口，不再误报「未安装」或「手动指定路径已失效」；CLI 更新期间同步拦截 CC-GUI 的「立即重启」（并向服务端二次核对），防止重启中断半截更新导致找不到 `claude` 路径。

</details>

</details>

<details>
<summary><b>v0.2.480</b>(2026-12-20)· 优化 3 条 · 修复 4 条</summary>

**优化**

<details><summary>分屏比例均分与右侧面板联动</summary>

多窗格分屏改为按比例权重伸缩，切换分屏数自动等宽均分；展开右侧功能面板时各分屏同步等比收窄，不再将最右侧分屏裁切遮挡；拖动分屏分隔条仅调整相邻两格比例，双击分隔条一键恢复均分。

</details>

<details><summary>权限模式与思考强度迁回输入框</summary>

将「权限模式」与「思考强度」从顶栏移回每个会话输入框与新会话首页输入框底部工具行，窄分屏自动缩为图标不溢出，使用指引步骤顺序同步更新。

</details>

<details><summary>MCP 批准行展示启动命令</summary>

工作区 `.mcp.json` 服务器批准行在按钮下方展示该服务器的 `command` 与 `args`，批准前即可核对将执行的命令。

</details>

**修复**

<details><summary>每轮输出速率（`tok/s`）串值与耗时失真</summary>

修复重接会话时内存速率缓存覆写历史多轮导致全显同一速率的问题，优先按磁盘回合自身耗时独立计算；服务端同回合多条 `turn_duration` 改为累加、真实耗时覆盖推算值，并排除工具结果时间戳对提问时间的污染。

</details>

<details><summary>子代理终态、未信任停止键与侧栏搜索命中</summary>

子代理停止或后台失败后视图立即退出「工作中」并摘掉停止按钮；发送触发未信任工作区弹框等待选择期间点停止，立即取消本次发送并收起弹框；侧栏搜索命中页面打开后外部新建工作区的会话时自动重取列表并打开。

</details>

<details><summary>代理心跳与 MCP 子命令钩子</summary>

OpenAI 转换代理不再把空负载 `data:` 心跳计入解析失败，流式解析失败达上限改写 SSE 错误事件；后端调用 `claude` MCP 子命令在个人设置含钩子或外部命令时条件禁用个人钩子。

</details>

<details><summary>安全加固</summary>

修复 `find -exec` 词间反斜杠续行与反引号紧贴绕过删除确认；工作区路径门禁命中登记目录名后核对登记完整路径，防止中文等有损目录名碰撞；改写会话与备份保留原文件权限（`0600`）；文件回退与删除会话统一小写化 `sessionId`；历史、删除与记忆接口 500 响应不再回显本机路径。

</details>

</details>

<details>
<summary><b>v0.2.479</b>(2026-12-20)· 新增 5 条 · 修复 1 条 · 优化 1 条</summary>

**新增**

<details><summary>内置电脑操控驱动</summary>

电脑操控改用随安装包分发的 cua-driver 0.76.7，取代旧版需要另行准备 Python 环境和独立服务的实现。会话里自动接入「cua-driver」与「ccgui-cu-access」两个 MCP 服务，提供 41 个允许的工具；终端、系统设置等 22 个敏感工具始终禁用，旧版保存的用户级登记在首次使用时自动迁移。

</details>

<details><summary>电脑操控确认卡与授权面板</summary>

「桌面操控」面板可启用、卸载、重新检测权限，查看与撤销已授权的应用；模型申请操控其他应用、读取剪贴板、使用浏览器资料或前台控制时，在对话区弹出确认卡，可选「只这个会话」「以后都允许」或拒绝。禁止名单与前台限时授权由后端强制，模型无法自行批准。

</details>

<details><summary>桌面端版式 C 布局重构与组级原子退化</summary>

推拉式左栏 + 单线分隔条去双边框 + 最右侧常驻可拖拽 12 面板竖轨 + 顶栏 8 项原生下拉视口钳制；窄窗或拖窄竖轨时同组控件整组原子退化为纯图标；右侧 12 个功能面板支持容器查询自适应（220px 下自动降单列零溢出）。

</details>

<details><summary>会话监控抽屉与消息 `tok/s` 输出速率</summary>

输入框上方新增状态胶囊条与「会话监控」抽屉（按当前聚焦会话查看并操作绑定子代理与后台命令行）；每条回复底部与流式状态行新增平均输出速率（`tok/s`，兼容历史会话 `turn_duration` 记录）。

</details>

<details><summary>使用指引按新布局重排</summary>

按从上到下、从左到右分块分组引导，覆盖全部 12 个右侧面板入口。

</details>

**修复**

<details><summary>压缩上下文之后的完成提示显示在消息列表最下方</summary>

`/compact` 完成后「✅ 上下文已压缩，可继续对话。」排在最新消息下面，挡住后续对话。现在提示并入压缩位置的分隔线，不再作为一条助手消息追加到末尾；`/clear` 的提示不变。

</details>

**优化**

<details><summary>电脑操控安全加固</summary>

面板凭证只交给原生桌面窗口；桌面应用启动的后端要求本机请求携带窗口凭证，用模型自带的浏览器打开本机页面既读不到接口，也用不了内置终端。通用文件接口与文件回退拒绝访问电脑操控的运行目录；驱动子进程只继承基础系统环境；单实例锁与 Windows 应用路径、禁止名单逐项校验。

</details>

</details>

<details>
<summary><b>v0.2.478</b>(2026-12-18)· 新增 2 条 · 修复 1 条</summary>

**新增**

<details><summary>打开未用过的工作区前先确认信任</summary>

从未使用过的工作区，在侧栏点「新建会话」、首页「选择工作区」或侧栏「添加工作区文件夹」选中时，先弹出「信任此工作区？」确认框，显示路径、所属 git 仓库与信任范围；点「信任」后正常新建会话，点「取消」则新建会话与添加工作区都不进行。信任记录写入与命令行共用的 `~/.claude.json`。未信任的工作区仍可浏览已有会话，输入框上方提示并提供「信任此工作区」按钮；未信任时不在该工作区启动命令行进程，也不执行会加载仓库配置的 git 命令。家目录的信任只在本次运行期间有效，不写入记录。

</details>

<details><summary>工作区 `.mcp.json` 里的 MCP 服务器逐个批准</summary>

工作区及上级目录 `.mcp.json` 中的服务器在批准前不启动（开会话、每回合、后台派发、`/context` 与查看工具清单均如此），在 MCP 面板中逐个批准、拒绝或撤销，下一条消息起生效；会话页输入框上方提示未批准的服务器数量，`.mcp.json` 无法解析或无法完整读取时给出提示，后者不启动任何 MCP 服务器。批准记录写入该仓库的 `.claude/settings.local.json`（与命令行共用），并把 `.claude/settings.local.json` 加入全局 git 忽略。

</details>

**修复**

<details><summary>会话目录里有命名管道时后端启动被卡住</summary>

启动时建立信任快照只读取普通文件并设总时限，遇到命名管道、设备文件等不再阻塞，后端正常启动。

</details>

</details>

<details>
<summary><b>v0.2.477</b>(2026-12-07)· 优化 4 条 · 新增 1 条</summary>

**优化**

<details><summary>文件还原改用命令行自己的备份</summary>

「回退消息和文件」「编辑后重发」「回到检查点」以及文件改动面板里单个文件的「恢复」，现在都按命令行在每次发消息前自动保存的备份还原，不再在每次发消息前给整个工作目录另存一份快照。能还原的是模型用写文件、改文件工具改过的文件，这一轮里模型新建的文件会被删除；命令行（Bash）和子代理改过的文件不会还原。命令行只保留最近 100 轮的备份；这一版之前的老回合没有这类备份，只能回退对话。使用第三方服务商时同样可用。

</details>

<details><summary>还原之前先列出会被还原的文件</summary>

确认框逐个列出文件，工作区外的文件单独列一段，并说明命令行和子代理改的文件不会还原；确认之后文件又有变化时，按新的清单再确认一次。

</details>

<details><summary>「检查点」列表</summary>

改为按提问列出（提问前 80 字与时间），去掉「新快照」和删除按钮。

</details>

<details><summary>设置里的「回滚点占用」</summary>

旧的整目录快照不再新建，也不会自动删除，仍可在这里按会话删除或全部清理。

</details>

**新增**

<details><summary>消息菜单新增「只还原文件」</summary>

把文件还原到这条消息发送前的状态，对话保持原样。

</details>

</details>

<details>
<summary><b>v0.2.476</b>(2026-12-05)· 修复 2 条</summary>

**修复**

<details><summary>权限检查过程本身出错时，「接受编辑」档的删除类命令可能不经确认就执行</summary>

现在检查出错时，「接受编辑」档弹确认卡；「不打扰」档拒绝这次调用，并在对话里显示「执行前检查出错,本次调用未执行」；使用第三方服务商时其余档位先询问。已经判定拒绝的调用不受影响。

</details>

<details><summary>「始终允许」没有排除首尾带空白的文件路径</summary>

这类路径不再写成权限规则，避免规则与实际写入的文件不一致。当前版本的命令行在弹确认卡之前已经整理好路径，平时不会遇到。

</details>

</details>

<details>
<summary><b>v0.2.475</b>(2026-12-05)· 优化 2 条 · 修复 1 条 · 提示 2 条</summary>

**优化**

<details><summary>「接受编辑」「不打扰」「放任」三个权限档位改用命令行自带的权限模式</summary>

哪些操作直接执行由命令行判断，与在终端里使用 Claude Code 一致。
  - 「接受编辑」：文件编辑、读取，以及工作区内的 mkdir、touch、cp、mv、写入重定向直接执行；删除文件、`sed -i`、强制推送、`git reset --hard`、安装依赖、`sudo`、管道到 `sh` 这类命令仍弹确认卡，卡上不提供「始终允许」；即使设置里已写了允许规则，这类命令也先询问。
  - 「不打扰」：只读操作与已勾选自动执行的 MCP 直接执行；其余操作直接拒绝，对话里逐条显示被拒绝的调用和原因。
  - 「放任」：跳过权限确认卡，工具直接执行。

</details>

<details><summary>「始终允许」只写入允许规则</summary>

不再顺带把档位切成「接受编辑」，也不再在工作区写出 `.claude/settings.local.json`；写文件的确认卡只放行这一个文件。根目录、家目录及其上级不能整体授权。

</details>

**修复**

<details><summary>子代理视图里，工具结果中的图片只显示文件路径</summary>

现在与主对话一样显示图片预览。

</details>

**提示**

- 「全局可读」改为只读规则：「接受编辑」档下写工作区以外的文件会先弹卡，可点「授权此目录」放行本会话。

- Windows 上「接受编辑」档的 PowerShell 命令比原来多询问：带管道、变量等写法的命令会弹卡。

</details>

<details>
<summary><b>v0.2.474</b>(2026-12-04)· 修复 1 条 · 提示 1 条</summary>

**修复**

<details><summary>连不上谷歌字体服务、请求又迟迟没有回应时，打开应用后首页一直空白</summary>

界面用到的三种字体（Newsreader、DM Sans、JetBrains Mono）改为随应用自带，打开首页不再向任何外部地址发请求；字体外观不变。

</details>

**提示**

- 安装包约增大 500KB（字体文件与字体的开源许可证）。

</details>

<details>
<summary><b>v0.2.473</b>(2026-12-04)· 优化 1 条 · 修复 1 条 · 提示 4 条</summary>

**优化**

<details><summary>回复进行中发出的消息改交给命令行自带的消息队列</summary>

排着的几条消息在当前回复结束后合成一条发给模型，模型只回复一次，与终端里的 Claude Code 相同；斜杠命令仍单独发出。排队栏里的消息照旧可以删除、取出编辑，或按 ⚡ 并入当前回合。

</details>

**修复**

<details><summary>发送接口的地址写成大写或末尾带斜杠时，消息大小上限（8MB）不生效</summary>

现在这些写法同样受上限约束。

</details>

**提示**

- 命令行版本较旧、不支持这项能力时，排着的消息仍按原来的方式在回复结束后逐条各发一轮。

- 退出应用时还排着的消息不会丢：重新打开应用、打开那个会话后，先核对命令行是否已经处理过，没处理的再发出，处理过的不重发；核对期间排队栏显示「正在核对是否已经发出…」。

- 回复进行中在顶栏切换模型或思考强度时，已经交给命令行的排队消息先取回，这一轮结束后按新设置发出（第一条单独一轮，其余合成一轮）。

- settings.json 的自动备份（每次切换服务商前生成）只保留最近 2 份（原为 3 份），多出的旧备份在下一次切换时删除。

</details>

<details>
<summary><b>v0.2.472</b>(2026-12-03)· 优化 1 条 · 修复 2 条 · 提示 2 条</summary>

**优化**

<details><summary>会话分叉改用命令行原生的分叉方式</summary>

分叉出的会话里每条消息换上新的编号，不再和原会话共用。

</details>

**修复**

<details><summary>对还没有消息的会话分叉，会生成一份空会话</summary>

现在提示「会话里还没有可分叉的消息」，不再生成。

</details>

<details><summary>页面没有刷新时，从已被回退或改写的旧消息处分叉，会按会话记录的先后顺序截取，带上不该带的内容</summary>

现在提示刷新会话后重试。

</details>

**提示**

- 分叉出的会话，最后一条消息的时间记为分叉的那一刻。

- 会话记录大于约 1.5GB 时分叉会失败并给出提示（分叉要把整份记录读进内存；以前没有这个上限）。

</details>

<details>
<summary><b>v0.2.471</b>(2026-12-02)· 修复 2 条 · 提示 1 条</summary>

**修复**

<details><summary>会话里在终端换过工作目录后，每次打开会话、往前翻页都要把整份会话记录重读一遍，比 0.2.469 慢（0.2.470 带来的；329MB 的会话打开约慢 1 秒）</summary>

现在第二次起的打开与翻页用上缓存，不再重读。

</details>

<details><summary>会话在终端换过工作目录、别的工作区里又有同一会话编号的副本时（Claude 桌面版切进工作树会复制会话），读历史会把已经回退掉的对话也显示出来（0.2.470 带来的）</summary>

现在以本会话的记录为准。

</details>

**提示**

- 第一次打开很大的会话仍比 0.2.469 慢一些（会多读一遍会话记录），之后的打开与翻页不受影响。

</details>

<details>
<summary><b>v0.2.470</b>(2026-11-30)· 修复 8 条 · 优化 2 条 · 提示 3 条</summary>

**修复**

<details><summary>回复进行中从检查点时间线「回到该 checkpoint」，回合还没停就开始还原</summary>

现在先停下这一轮、等停稳再还原文件；回合在跑时，确认框会多一行提示。

</details>

<details><summary>新会话的第一条消息刚发出、命令行还在初始化时点停止没有作用</summary>

现在拿到进程后立即停下这一轮。

</details>

<details><summary>关闭会话的常驻进程后，回复已经结束、只剩后台命令在跑，停止键一直亮着、点了没用</summary>

现在这种情况下会话转为空闲。

</details>

<details><summary>回滚被拒，提示会话里有「没有结果的工具调用」</summary>

现在一律放行，续接时由命令行自行处理。

</details>

<details><summary>刚发出的消息「回退到这条消息」「编辑后重发」「回到检查点」按发送设备的时钟定位，设备时间不准时会截错位置</summary>

现在按消息编号定位。

</details>

<details><summary>最新一轮回复特别大（超过 8MB，常见于带很多图片）时，刚发出的消息在回合结束后消失</summary>

现在读历史时不会把一轮从中间切开。

</details>

<details><summary>通过符号链接、超长路径、含带声调字母或日文韩文字符的路径、或大小写与磁盘写法不一致的路径添加的工作区，看不到命令行存下的会话</summary>

现在工作目录到会话目录名的换算与命令行一致。

</details>

<details><summary>删除会话后，它的子代理对话记录和另存的工具输出还留在磁盘上</summary>

现在一并删除，确认框里写明了这一点。

</details>

**优化**

<details><summary>回退改用命令行原生的续接方式</summary>

回退不再改写会话记录，也不再为此写备份；撤回还在排队的消息改用命令行原生的撤回。

</details>

<details><summary>设置 →「高级」→「存储清理」删除前写明其中有几份 `.jsonl.bak`</summary>

。

</details>

**提示**

- 以前通过符号链接路径添加的工作区，登记还在旧位置，那一栏仍看不到会话；重新添加一次即可，侧栏会显示真实路径。

- 删除会话是永久删除。由被删会话分叉或复制出来的会话里，另存的超长工具输出只剩预览。

- Windows 上工作目录到会话目录名的换算与这一版之前相同，待实测后再改。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.469">v0.2.469</a></b>(2026-11-23)· 修复 2 条 · 优化 2 条 · 提示 1 条</summary>

**修复**

<details><summary>会话记录的备份越攒越多，从不清理</summary>

回滚、去思考块、压缩、体检与清理这类改写会话记录的操作，每次都会先把整份记录复制一份当备份，以前从不清理，会话大的话能攒到好几十 GB。现在按规则自动清理：每个会话只留最近 14 天内、最多 3 份；刚写下的那一份一定保留；会话记录已经不在的会话，它的备份在连续两轮清理都确认之后全部删除。清理在应用启动约 1 分钟后跑一轮，之后每小时一轮，直接删除，不进废纸篓。以 `.jsonl.bak` 结尾的旧备份不自动删，只能在设置里手动删。

</details>

<details><summary>删除会话后，它的备份还留在磁盘上</summary>

现在删除会话时连同它的备份一起删，确认框里写明了这一点。

</details>

**优化**

<details><summary>设置 →「高级」里的「存储清理」改为管理会话记录备份</summary>

按会话列出备份份数和占用的空间，可以删单个会话的备份，也可以全部清理。

</details>

<details><summary>体检与清理只写一份备份</summary>

以前一次会写两份内容相同的备份。改写前还会核对一遍，要改写的内容和备份对不上就不改写。

</details>

**提示**

- 装上这一版后第一次启动约 1 分钟，会按上面的规则清掉以前攒下的旧备份，直接删除、找不回来。想先留一份的，装之前自己把会话目录里的 `*.histbak-*` 文件挪到别处。

</details>

<details>
<summary><b>v0.2.468</b>(2026-11-22)· 修复 4 条 · 优化 1 条</summary>

**修复**

<details><summary>超大的会话打开慢，读得久了就提示「读取超时」打不开</summary>

打开会话时不再把会话记录里页面用不到的那些记录也解析一遍；子代理的记录没变就不重读，变了只重读变了的那一个。这台机器上最大的会话（主记录 300 多 MB），第一次打开从 2.9 秒降到 1.9 秒，切回从 1.5 秒降到 0.9 秒。超时也改成按进展算：一直在往下读就不判超时，连续 15 秒没有进展才算超时，最长等 120 秒。

</details>

<details><summary>会话历史第一次没读出来时，显示「该会话没有可显示的消息」</summary>

现在写明原因（「读取会话历史超时，可重试」或「读取会话历史失败，可重试」），并给一个「重试」按钮。

</details>

<details><summary>发消息时切到别的会话，这条按别的会话的模型发出</summary>

消息发出前要先等文件快照拍完，这期间切走，原来会按切过去那个会话的模型发；被「会话正忙」退回排队、之后自动发出时也一样。现在一律按发消息的那个会话自己的模型。

</details>

<details><summary>同一次压缩显示两条「上下文已压缩」</summary>

进入一个正在回复的会话（比如刷新之后）、这一轮里又压缩了上下文时，原来会画两条分隔线。现在只画一条。

</details>

**优化**

<details><summary>一轮回复结束后不再整份重读会话历史</summary>

核对这一轮是否已落进会话记录时只取最后一页，不再把整份历史拉回来。

</details>

</details>

<details>
<summary><b>v0.2.467</b>(2026-11-21)· 修复 4 条 · 优化 1 条 · 提示 2 条</summary>

**修复**

<details><summary>回复收尾后切到别的会话，排队的消息不发出</summary>

原来排队栏里的消息要等你回到这个会话才发。现在这一轮结束后，会自动发进原来那个会话，不管你此刻在看哪个会话、它在不在分屏的任何一格里；排了几条就按顺序一条一条发。自动发出的那一轮用这个会话自己的模型、思考强度、Provider 和权限档；会话自己没有记下权限档的（比如在终端里开的会话），按「逐步确认」跑。自动发出期间，排队栏那一条显示「正在自动发出…」，不能编辑、删除或并入；没发成的留在排队栏，写明原因。新会话第一条还在准备时就切走，这期间排进去的消息会等新会话拿到编号后照常发出。

</details>

<details><summary>回滚时会话记录其实已经退回去，页面却提示「会话记录裁剪失败」</summary>

会话记录裁好之后、页面接着处理时出了错，原来也一律说裁剪失败、会话记录没有改动。现在照实说会话记录已经回退、是页面接着处理时出错，原定要重发的内容放回输入框，并重新读一次这个会话；后端日志也不再多记一行并不存在的失败。

</details>

<details><summary>子代理隔了很久才换的模型，也被说成「被安全检查拦下后换的」</summary>

现在只有被拦下的那次调用之后紧接着换了模型，才这样写。

</details>

<details><summary>旁问（/btw）里换了模型，主对话里也画出一行换模型说明</summary>

现在主对话里只画主对话自己换的。

</details>

**优化**

<details><summary>主对话里的换模型说明改成居中横幅</summary>

和后台任务通知一个样子，点一下展开命令行原文。

</details>

**提示**

- 应用重启或刷新之后留在排队栏里的消息不会自动发出，仍等你进入那个会话再发；「执行计划」、跨会话卡片「处理」在会话忙时排进去的隐藏项，以及排队栏里的 /clear，也一样。

- 同一个浏览器里开两个标签页同时用 CC-GUI 时，同一条排队消息有小概率被发两次（应用窗口加一个浏览器标签不受影响）。

</details>

<details>
<summary><b>v0.2.466</b>(2026-11-20)· 新增 2 条 · 修复 6 条 · 提示 2 条</summary>

**新增**

<details><summary>回复进行中发消息时，正在跑的命令转到后台</summary>

回复进行中有命令在前台跑（比如长时间的构建、测试）时，按回车发出的消息照旧进排队栏，同时把正在跑的命令转到后台，回复接着往下走，不被它挡住；消息被并入时同样会转。命令卡片和收起的那一行上有「移到后台」按钮，可以手动转；转走的命令在卡片上显示「已移到后台」，进程面板里也列得出。前台时限超过 30 分钟的命令不自动转。

</details>

<details><summary>子代理或主对话中途被换了模型时，写明换了什么、为什么</summary>

Claude Code 发现回复被安全检查拦下后，会换一个模型接着答（子代理不问直接换）。现在子代理的卡片、子代理页、监控面板显示「原模型 → 新模型」，子代理页多一行说明（原模型的回复被安全检查拦下、换成了哪个模型、拦下的类别）；主对话这一轮里也显示一行说明，不弹框，也不改模型菜单里选的模型。子代理的费用按每次调用实际用的模型分别计价。

</details>

**修复**

<details><summary>压缩上下文后点「输入预测」直接发送，压缩失效</summary>

同一个会话有时同时留着两个能接消息的命令行进程，消息落到旧进程上，模型看到的还是压缩前的上下文。现在一个会话同一时刻只交给一个进程；这一轮还在跑时，新消息先排队，这一轮结束后自动发出（要立刻发送，先点停止）。

</details>

<details><summary>点停止之后，命令行接着回复的那一段被提前当成结束</summary>

点过停止后，Claude Code 有时会在后台命令跑完后自己接着回复。原来页面会把这一段提前当成结束，或者重复显示半截正文；在等输入预测的那几秒里点停止，进程会被强行结束。现在这一段跑完之前一直算在忙、照常显示，停止它时正文不再重复；等输入预测时点停止会马上结束，不再强行结束进程。

</details>

<details><summary>重新接上一条还在回复的会话后，实时变化的那一行停在中间的旧回复上</summary>

刷新页面、或后台任务完成后重新接上这条会话时，如果这一轮下面还画着「已并入」的消息或正在写的那一段，计时和状态那一行会停在中间。现在画在这一轮的最底下。

</details>

<details><summary>分屏时在右边新建会话，选的模型自动回退成默认</summary>

分屏时在右边那格开新会话，顶栏选的模型和思考强度其实写到了左边那格的会话上，新会话按默认模型发出。现在作用于你聚焦的那一格。

</details>

<details><summary>截图快捷键、「添加到上下文」、「发给 AI」塞错输入框</summary>

分屏时聚焦右边的新会话首页，截图和文件浏览器的「添加到上下文」会进左边那格的输入框；不分屏时在新会话首页用，内容直接丢了，提示却说已添加；预览报错的「发给 AI」在新会话里点了没反应。现在都只进你聚焦的那个输入框，新会话首页也收得到。

</details>

<details><summary>回滚时出现「会话记录裁剪失败」，看不出原因</summary>

这条提示现在写明原因（这一轮还没停下来、会话记录里找不到这条消息、从这里裁开会拆散一次工具调用和它的结果等），并给出能做的下一步；后端日志也记一行失败代码，便于排查。

</details>

**提示**

- 回滚提示「会话记录裁剪失败」时，工作区文件已经退回去，但对话没有退。先再点一次回滚；还失败，就别在这个会话里接着改代码，回滚到更早的一条消息或另开会话。

- 子代理只有部分调用查得到价格时，金额只算查得到价的那几次，并标出「未能计价」。

</details>

<details>
<summary><b>v0.2.465</b>(2026-11-18)· 修复 4 条 · 提示 4 条</summary>

**修复**

<details><summary>带图消息里稍大的图片，模型说没看到</summary>

超过 256KB 左右的图片，原来只把文件路径交给 Claude Code，要模型自己去读，经常回答「没有看到图片」。现在发送时直接把图片带上，模型一定看得到。有图没能带上（文件已被清理、格式不支持、文件损坏、单张或一条消息合计超过 20MB、超过 20 张）时，页面提示原因，消息照常发出。设置里「发送时直接带上图片」可以关掉，关掉就回到原来的发法。

</details>

<details><summary>同一个会话，浮条、标题、顶栏和侧栏显示的名字不一样</summary>

会话在别的工作区回复完成时，顶部「回复完成」浮条上的名字可能和侧栏不同（例如分支时自动起的「…分支1」）；从浮条或后台代理面板打开的会话，标题和顶栏也可能不同。现在都和侧栏显示同一个名字。给已经改过名的会话再改名，侧栏和标题原来不跟着变，现在几秒内一起刷新。

</details>

<details><summary>回退之后，会话名变回旧的</summary>

改过名的会话，回退到改名之前的消息后，名字会变回原来的。现在保持回退前的名字。

</details>

<details><summary>命令行 15 秒没完成初始化时，排队的消息时发时不发、报错出现两条</summary>

这时这一轮其实可能还在跑。现在超时提示只显示一次，这一轮照常接着显示，排队的消息等它真正结束再发。

</details>

**提示**

- 带图的斜杠命令（技能、自定义命令）保持原来的发法：超过 256KB 的图仍要模型自己去读。

- 带图消息的正文里用「@文件」引用的文件，不再由 Claude Code 自动带上，改由模型自己去读。

- 带上的是原图文件，照片里的拍摄地点等附带信息可能一并发给模型。

- 发出第一条消息后、命令行完成初始化之前（最长 15 秒）点停止，这一轮停不下来；要停，请等超时提示出现或回复开始之后再点。

</details>

<details>
<summary><b>v0.2.464</b>(2026-11-16)· 修复 15 条 · 优化 2 条 · 安全 2 条 · 提示 5 条</summary>

**修复**

<details><summary>刷新页面后回到正在输出的会话，正在写的那一段不显示</summary>

一轮回复正在输出时刷新页面再回到这个会话，或者后台任务完成后 Claude 自动接着写，原来只有一行状态，正文和思考要等这一段写完才出现。现在正在写的那一段马上显示并继续增长；这时点停止，已经输出的内容不丢、不重复。

</details>

<details><summary>重新接上正在跑的回合时，状态行单独排在最下面、点不开</summary>

刷新页面后重开、后台任务完成后续跑时，带实时状态的那一行原来单独排在最下面，点了没有反应。现在由这一轮最后一组工具的折叠行显示实时状态，可以点开收起。

</details>

<details><summary>一轮回复被停止后，已经显示的内容消失</summary>

回复被你停止，或者因为长时间没有输出、进程异常退出而结束后，还没写进会话文件的那部分内容原来会从屏幕上消失。现在留在原位，切到别的会话再切回、接着发下一条都还在；刷新页面后不保留。

</details>

<details><summary>回复进行中做回退、编辑重发或重做，旧消息残留</summary>

一轮回复还在进行（或刚点完停止的几秒内）时点「编辑后重发」「仅回退消息」「回退消息和文件」「重做这条回复」「重做此工具」，原来旧消息会留在屏幕上、新消息接在旧消息后面。现在先停下当前这一轮、等它停稳，再回退并发出；回退失败时不再照样发出，内容放回输入框。

</details>

<details><summary>来回切会话后，旧消息在对话末尾堆成一串</summary>

每切回一次，没有加载进当前这一页的旧消息原来会被当成还没存盘、补到对话最后，带图的长会话最明显。现在不再补；`/compact` 的气泡在压缩完成后也不再留在末尾。

</details>

<details><summary>在新会话里发出第一条消息后马上切走，这条消息不发</summary>

原来这样切走后消息一直不发，页面上也看不到，要重启应用才提示「上次有 1 条未发出的排队消息」。现在照常发出，新会话照常出现在侧栏。

</details>

<details><summary>报错和提示出现后自己消失</summary>

Claude Code 不存盘的报错与空回复提示、因长时间没有输出而结束一轮的提示、「上下文已压缩」完成提示，原来出现后不久就被清掉。现在留在原位；已知形态的报错附中文说明。

</details>

<details><summary>中转站返回的不是回复时，报错看不懂</summary>

OpenAI 兼容格式的中转站把余额不足的 JSON、网页错误页、空响应体当作成功返回时，原来显示一串看不懂的诊断文字，并且白白重试 4 次。现在报「API Error: 502 上游返回了无法识别的响应」并附上中转站的原话，不再重试。

</details>

<details><summary>编辑 Provider 时改了接口地址，「拉取模型」仍发往旧地址</summary>

编辑已保存的 Provider（文本的与生图的）时改了接口地址并重新填了 Key，原来请求仍发往保存的旧地址。现在按表单里的地址发；Key 留空（沿用已保存的 Key）时只发往已保存的地址，地址改了就不发请求并给出提示。

</details>

<details><summary>偏好文件开头带 BOM 时读不出</summary>

在 Windows 上用记事本改过偏好文件就会带上 BOM，原来有几处读取会失败。现在各处都读得出。

</details>

<details><summary>家目录路径带空格时，npm 渠道的安装 / 更新以失败结束</summary>

只涉及 macOS 与 Linux，现在正常。

</details>

<details><summary>会话目录里有命名管道时，用量统计卡住</summary>

现在不再卡住。

</details>

<details><summary>把待发消息取出到输入框时，图片变成一串路径文字</summary>

回合进行中发出的带图消息会先排在待发列表里。点它的铅笔按钮、或在空输入框里按上键把它取回来编辑时，原来图片变成文字里的「附件: @路径」。现在图片回到输入框上方显示成图片卡片，输入框里只有当初打的字；输入框里已经挂着的附件保留。

</details>

<details><summary>「编辑后重发」放回输入框的图片不显示</summary>

对一条带图的已发消息点「编辑后重发」，稍大的图片（几百 KB 以上）原来只显示成带文件名的卡片，看不到图。现在显示成缩略图，可以点开放大。首页「上次未发出的排队消息」填回输入框时同样。

</details>

<details><summary>按上下键直接翻到别的历史消息，没法在多行文字里移动光标</summary>

原来只要文字里没有手动换行、或者正在翻输入历史，上下键就一律翻历史。现在看光标在哪一行：在第一行按上键才翻到上一条，在最后一行按下键才翻到下一条，其余时候只移动光标；自动折出来的行也算行。只有一行的文字照旧一按就翻。

</details>

**优化**

<details><summary>新会话发出第一条消息后就出现在侧栏</summary>

不用等第一轮回复结束；另一个窗口、手机上同样。

</details>

<details><summary>设置页「跨会话消息」的说明补充一句</summary>

写明首次开启时默认是自动处理。

</details>

**安全**

<details><summary>带 Key 的探测请求不再跟随跳转到别的主机</summary>

「拉取模型」「测试连接」和生图的拉取模型，同一主机内最多跟随 1 次跳转，跳到别的主机一律拒绝；借用已保存的 Key 而接口地址被改时，拦下并提示；报错文字里的 Key 打码。

</details>

<details><summary>对话里的报错原文按原样显示</summary>

上游接口报错、命令行报错、发送失败的原文不再当成 Markdown 排版，不加载图片、不能伪装成链接、不画交互组件，裸写的网址仍可点。子代理视图、子代理卡片、监控面板里同样。

</details>

**提示**

- 刷新页面后回到正在输出的会话时，正在生成的工具调用仍要等生成完才显示；回合转到后台之后，不再显示正在写的那一段。

- 回复进行中做回退要等几秒（官方 Provider 约 4 秒），这几秒里屏幕上是被停下的那一轮；期间对同一个会话再做回退类操作不会执行，只提示回退正在进行。

- 中转站报错的改进只对 OpenAI 兼容格式的中转站生效。

- 从待发列表取回、或「编辑后重发」放回输入框的图片，和手动添加的图片一样不随草稿保存：这时切到别的会话或刷新页面，文字还在，图片要重新添加。

- 超过 256KB 的图片，Claude Code 不会直接交给模型，要靠模型自己去读文件；模型有时不读，就会说没有看到图片，一条消息里有大有小的几张图时更常见。这一版还没有处理。遇到时可以在消息里加一句「先读一下附件里的图」，或把图截小一些。

</details>

<details>
<summary><b>v0.2.463</b>(2026-11-13)· 修复 1 条 · 提示 1 条</summary>

**修复**

<details><summary>等回复时切到别的会话再切回来，正文不显示</summary>

消息发出后、Claude Code 还没开始输出的那几秒里（启动慢的机器上更久）切到别的会话再切回来，新一轮回复的正文不出现，只剩一行状态，要等整段写完、再切一次或点停止才显示；之后再切换还可能出现内容重复或少一截。现在切回后照常逐字显示，新会话的第一条消息同样适用。

</details>

**提示**

- 刷新页面后回到正在输出的会话、后台任务完成后 Claude 自动接着写，这两种情形仍是等一段写完才显示，这次没有改。

</details>

<details>
<summary><b>v0.2.462</b>(2026-11-12)· 修复 2 条 · 优化 3 条 · 提示 2 条</summary>

**修复**

<details><summary>接口报错后，「检查 Provider 设置」等按钮一闪就没了</summary>

API Key 填错（401）、内容被上游拦截、会话里存在空内容块，这三种报错的消息下面本应有处理按钮（检查 Provider 设置 / 回退到上一条 / 清理会话），以前只出现一瞬间就消失，刷新或重开会话后也没有。现在按钮一直留在那条报错下面，刷新、重开会话后仍在。

</details>

<details><summary>npm 12 上点「npm 安装」，装出来的 Claude Code 不能用</summary>

npm 12 默认不再运行安装包自带的安装后脚本，而 Claude Code 的 npm 包要靠它把真正的程序放到位。结果是安装窗口正常结束、环境检查却一直显示未安装。安装和用 npm 更新的命令现在会放行这一个包的安装后脚本（只放行它，不改你的 npm 配置）；npm 10、11 上照常可用。

</details>

**优化**

<details><summary>用 npm 安装完会自检一次</summary>

装完当场运行 `claude --version`，没装好时在窗口里说明原因、给出重装命令。

</details>

<details><summary>安装 / 更新窗口的最后一句不再一律写「完成」</summary>

Windows 和 Linux 上改为「已结束」，成功还是失败看上面的输出。

</details>

<details><summary>皮肤可定位的界面元素清单补齐</summary>

消息数、统计范围、费用范围、回合导航范围、会话内搜索范围等 7 处界面元素加入皮肤提示词里的清单；旧标记 `peer-message` 已随跨会话消息改版停用，改用 `xs-notice`。

</details>

**提示**

- npm 11.16 起安装时会打印一段 `npm warn allow-scripts …` 警告，这是 npm 对 12 版变化的预告，不影响安装。

- 报错下面的处理按钮只在会话最后一条消息是报错时显示。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.461">v0.2.461</a></b>(2026-11-12)· 优化 2 条 · 修复 1 条 · 提示 1 条</summary>

**优化**

<details><summary>加载动画换样式不再突然跳变</summary>

「随机」模式下换样式时，所有圆点先用 1 秒收拢到中心，再用 1 秒从中心展开成新样式；3 个点和 4 个点之间的变化发生在中心重叠的那一刻。状态行换位置（一组思考 / 工具刚开始）的同时换样式也是一样：先在新位置上把旧样式收到中心，再展开成新样式。过渡时长固定，和转速档位无关；系统开了「减弱动画」时不做过渡，直接显示新样式的静止帧。

</details>

<details><summary>换样式的最短间隔从 1.5 秒改为 4 秒</summary>

过渡本身要 2 秒，间隔拉长后连续调用工具时每种样式都能完整转一会儿；不满 4 秒就进入新阶段时不换，之后也不补换。

</details>

**修复**

<details><summary>读取会话历史超时后，后端仍在后台把整个文件读完</summary>

会话文件特别大、读取超过 15 秒时，界面会提示读取超时，但后端还会继续把文件读完、整理完才丢弃；反复打开这样的会话，后台的读取会越叠越多，占内存和处理器。现在一超时就停止读取。

</details>

**提示**

- 读取超过 15 秒的超大会话目前仍然打不开（会提示读取超时），这次只是让超时后不再白读。

</details>

<details>
<summary><b>v0.2.460</b>(2026-11-12)· 修复 1 条 · 提示 1 条</summary>

**修复**

<details><summary>往上翻看历史时，画面突然跳到最近的消息</summary>

长会话里已加载的消息超过 400 条之后（连续点第 3 次「加载更早的消息」，或者正在往上翻看历史时会话来了新消息），页面上会只留下最近 30 条，正在看的内容被收起，画面跳到最近的消息；这时已经在顶部，再往上滚没有反应，再点「加载更早的消息」画面也不变。现在往上翻看历史期间，已经显示的消息不会被收起：继续加载更早的消息、会话来新消息，眼前的内容都留在原位；回到底部之后才恢复只保留最近一批。

</details>

**提示**

- 往上翻并加载了很多更早的消息（最多 2000 条）时，拖动窗口宽度、开关侧边面板会比平时慢；回到底部后恢复。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.459">v0.2.459</a></b>(2026-11-12)· 修复 3 条 · 提示 1 条</summary>

**修复**

<details><summary>切换会话时卡住、加载不出来、会话区一片空白</summary>

在会话之间来回切换时（尤其是回复进行中，或连续快速点击），之前被顶替的历史请求既不会取消，后端也照样把整份会话读完、打包完。Windows 版（以及用 Chrome / Edge 打开的网页）里，这些请求还会一直占着与后端的连接，切换五六次后所有请求都在排队，会话区只剩一个加载圆点；Mac 版则是越切越慢，连续快速点击后，最后一个会话要等二十多秒才出来。现在被顶替的请求会立即取消，后端发现请求方已断开就停止读取；每次切换只请求一次历史；连续快速点击时会话区保持加载状态，不会闪出「该会话没有可显示的消息」。

</details>

<details><summary>截图很多的会话打开很慢</summary>

这类会话第一屏的 120 条历史可以超过 100MB（截图原图随历史一起返回）。现在第一屏除了最多 120 条，还限制在约 8MB 以内；截图多的会话第一屏条数会少一些，往上翻点「加载更早」继续加载。

</details>

<details><summary>会话窗口停在底部时不跟着往下滚</summary>

任意会话窗口（单窗格，或分屏的任一窗格）停在最底部时，回复的新内容、回合结束后补出的内容都会让视图保持在最底部。以前遇到窗口变高、分屏里切换窗格、回复结束、切走再切回等情况，视图会停在半路不再跟随，「回到底部」按钮也不出现。往上翻看历史时不会被拉回底部；离底部较远时显示「回到底部」按钮（按钮新增无障碍名称，读屏软件可以读出）。

</details>

**提示**

- 截图多的会话里，如果一轮回复一次加入了大量截图（超过约 8MB），这轮结束刷新后，之前已经加载的更早消息会收起，需要再点一次「加载更早」。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.458">v0.2.458</a></b>(2026-11-10)· 提示 1 条 · 优化 1 条</summary>

**提示**

<details><summary>加载动画升级后第一次打开会重置为「随机」</summary>

不管之前在 设置 → 主题 → 界面 → 加载动画 里选过什么（三体旋转、四体旋转、CLI 等），更新后第一次打开都改成「随机」（每次进入思考、或开始一次新的工具调用时，从 16 种旋转动画里换一个）。这个重置只做一次：之后在加载动画里再选什么都会保留。重置只改样式，不动转速（转速的变化见下一条）。不想用随机的，打开后重新选一次即可。

</details>

**优化**

<details><summary>加载动画「转速」默认改为「标准」</summary>

原来没选过转速的默认是「慢」，现在是「标准」（慢 0.7 倍、标准 1 倍、快 1.4 倍；「随机」和所有旋转类动画都按这个转速转）。只影响没选过转速的人（新安装的，或从没动过转速的），转速会比以前快一档；选过慢、标准、快的人保持原来的选择。在 设置 → 主题 → 界面 → 加载动画 → 转速 里可以随时改。

</details>

</details>

<details>
<summary><b>v0.2.457</b>(2026-11-10)· 修复 1 条</summary>

**修复**

<details><summary>每个新进程都弹一长串 MCP 黄字的误报</summary>

命令行启动时 MCP 服务器多数还在「正在连接」，旧版把没连上的全当成出了问题（实测 15 个服务器里 13 个，其中 10 个只是在连接），回滚、空闲回收、新开会话之后都会重弹一遍。现在「正在连接」「已停用」不再提示，只提示需要登录或连接失败的服务器；同一个服务器同一种状态在一次运行里只提示一次，状态变了、或恢复后又出问题才再提示；窗口在后台时不算提示过。重开应用后第一次发消息仍会提示一次。

</details>

</details>

<details>
<summary><b>v0.2.456</b>(2026-11-09)· 优化 1 条</summary>

**优化**

<details><summary>聊天里的折叠行去掉左侧灰条</summary>

「N 次工具调用」「思考」这类折叠行左边的灰色竖条去掉了，折叠行直接贴着正文左缘，样式对齐 Claude 桌面版；展开后的思考内容块左边的灰条也一并去掉。默认折叠、点一下展开、展开后条目缩进都不变。

</details>

</details>

<details>
<summary><b>v0.2.455</b>(2026-11-09)· 优化 3 条</summary>

**优化**

<details><summary>思考、工具调用时的旋转动画整体放大</summary>

状态行里的旋转指示器由 14 像素加大到 20 像素，轨道和圆点按同一比例放大（界面字体大小选「中」时的数值，默认的「大」按 1.2 倍放大）。设置里「加载动画」每一格的预览本来是 20 像素，现在与状态行的大小和比例一致。

</details>

<details><summary>旋转类圆点的前后大小差缩小</summary>

最前面的圆点约 3.3 像素，最远的约 2.6 像素（同样是「中」档数值），前后大小比由 1.56 倍降到 1.28 倍，圆点的平均大小不变。

</details>

<details><summary>「三体旋转」「四体旋转」的快慢变化反过来</summary>

轨道展开最大时转得最快，点排成一条线时转得最慢（以前是排成一条线时最快）。四体旋转排成一条线时前后两点会重叠，转慢以后重叠的时间比以前长；其余 14 种动画的快慢不变。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.454">v0.2.454</a></b>(2026-11-08)· 提示 1 条 · 优化 1 条</summary>

**提示**

<details><summary>Windows 上电脑操控的「禁止操控名单」有一条已知限制</summary>

名单在 Windows 上按 exe 文件名匹配，而商店风格应用（「设置」「计算器」等）的窗口由 `ApplicationFrameHost.exe` 托管，经典「控制面板」由 `explorer.exe` 托管，名单对这两类窗口可能不生效。请不要授权 `ApplicationFrameHost.exe` 或 `explorer.exe`。这条限制已写进「桌面操控」文档，授权面板里也加了提醒，等 Windows 真机确认后再改；macOS 不受影响。

</details>

**优化**

- 「桌面操控」文档补了 Windows 上撤销授权的写法（用面板，或把请求体写进文件再用 `curl.exe` 发）；授权面板里「手动填写」输入框的示例文字，在 Windows 上改成 exe 路径的样子；Windows 上「添加应用」展开后的候选列表上方加了一句提示：不要授权 `ApplicationFrameHost.exe` 与 `explorer.exe`。

</details>

<details>
<summary><b>v0.2.453</b>(2026-11-07)· 新增 2 条 · 优化 3 条</summary>

**新增**

<details><summary>加载动画新增「随机」，没选过样式的环境默认使用</summary>

每次进入思考、或开始一次新的工具调用时，从 16 种旋转动画里换一个；距上次切换不满 1.5 秒不换，也不会连续两次相同；输出文字、停止中、压缩、连接中几个阶段不换。设置 → 主题 → 界面 → 加载动画里「随机」排在第一位，也可以固定选其中任意一种。选过加载动画样式的环境保持原来的选择，需要随机时在这里点「随机」。

</details>

<details><summary>旋转类加载动画新增 14 种</summary>

摆动偏转、忽停忽翻、三维翻滚、呼吸环绕、邻位交换（三体、四体各一款），对角换位、内外对转、双星互绕（四体），八字轨道（三体）；和原有的三体旋转、四体旋转一起共 16 种，都在设置的加载动画里可选。

</details>

**优化**

<details><summary>旋转类圆点变小，近大远小</summary>

最前面的圆点约 2.5 像素，最远的约 1.6 像素（界面字体大小选「中」时的数值，默认的「大」按 1.2 倍放大）；新增的每一种旋转动画都有远近大小变化。

</details>

<details><summary>每轮回复顶部的汇总行去掉</summary>

回复最上面「扳手图标 + 最近一次工具标题」那一行不再显示，过程块始终展开，各个工作组仍可单独点开、收起。设置里的「过程块自动折叠」一并去掉，以前保存的这项偏好不再起作用。

</details>

- 设置里加载动画「转速」的说明改为「随机与旋转类动画的速度」。

</details>

<details>
<summary><b>v0.2.452</b>(2026-11-07)· 优化 4 条 · 提示 2 条</summary>

**优化**

<details><summary>工具卡统一外形，颜色跟随主题</summary>

展开后的 Bash、Read、Edit / Write、Grep / Glob、网页、MCP 工具、已停止的调用和未知工具，现在是同一个外形（状态图标、工具名、标题、右侧信息）：出错是红边，已停止是虚线边，运行中是小转圈。浅色主题里不再有黑色的 Bash 头，深色主题里不再有浅粉、浅蓝的亮块。

</details>

<details><summary>Bash 展开是终端块，Diff 更清楚</summary>

Bash 展开后依次是命令行（带复制）、输出区（最高约 210 像素，内部滚动）和底部状态条（「成功」或「退出码 N」，加输出行数）。Edit / Write 的 diff 改成整行红绿底、符号单独一列、同一行里改动的词再加深，卡头和文件头带增删统计（如 +2 −2）；文件改动面板和界面生成里的 diff 一起改版。

</details>

<details><summary>回答里的代码块和 Markdown 跟随主题</summary>

代码块有语言标签、复制、运行（shell 类）和折叠；行内代码、引用块（不再斜体）、表格（圆角、隔行淡底）改用主题色；浅色底上选中代码也看得见。html / svg / mermaid 的预览块仍是深色预览窗。

</details>

<details><summary>所有折叠行不再有展开箭头，靠颜色和正文区分</summary>

过程条、工作组、思考行、工具卡、子代理卡、工作流卡和各类通知行都去掉了箭头，整行仍可点；折叠行文字比正文淡，鼠标悬停时变回正文色。solarized-light、tokyonight-day、solarized-dark 三个主题的正文本身偏淡，折叠行与正文同色。

</details>

**提示**

- 收起时，Read 的路径行、Grep 的路径和过滤行、网页卡的「指示」行不再常驻，展开后才显示；Bash 带说明时，收起态标题是说明，命令在展开后的终端块里。

- Edit 卡头的数字顺序改为 `+N −M`；Read、Edit 的出错信息展开后才显示（收起时仍有红边和红色图标）；diff 的符号列不可选中，复制 diff 时不带加减号。

</details>

<details>
<summary><b>v0.2.451</b>(2026-11-07)· 优化 3 条 · 修复 1 条 · 提示 1 条</summary>

**优化**

<details><summary>运行中的思考、工具调用、子代理调用默认折成一行，和桌面版一致</summary>

生成过程中，最新一组的思考、工具调用、子代理调用会收成一行，这一行本身就是实时文字——转圈、用时，加上最新那个工具的标题（或思考内容）；点一下才展开明细。正文开始输出后，这一行变成静态的「最新工具标题 · N 次工具调用」，正文下面显示「正在输出」，或者下一组折叠的工具 / 思考。原来运行中的那一组是展开的，实时文字另起一行放在最底下。「停止中」「正在压缩上下文」「连接中」仍显示在最底下。把整条过程条（回合最上面那一行）收起时，这一行仍留着；点它会把过程条和这一组一起展开。

</details>

<details><summary>子代理（Agent）调用折进过程组</summary>

现在和普通工具一起折进过程组，不再单独占一块常显的卡；点开组仍能看到它，历史回合里同样如此。工作流卡片不变，仍常显。

</details>

<details><summary>折叠行带出错标记</summary>

组里有工具调用出错时，这一行右侧多一个小红点，悬停显示出错数量；计划被要求修改或取消、已回答的提问这类正常流程不算出错。

</details>

**修复**

<details><summary>旋转加载动画改回上下点头，圆点不再被压成椭圆</summary>

0.2.449 把三体旋转的轨道改成了平面正圆，不符合桌面版；现在改回上下点头（过水平线时排成一条线，点头到最高 / 最低时是钝角三角形）。另外在 macOS 里，原来 3.6px 的小圆点会被压成横向椭圆（Chromium 里正常），现在圆点本身是正圆。

</details>

**提示**

<details><summary>0.2.449 更新说明里「旋转加载动画的轨道改为正圆」那一条有误</summary>

那次改错了方向，已在本版改回上下点头。

</details>

</details>

<details>
<summary><b>v0.2.450</b>(2026-11-06)· 修复 1 条</summary>

**修复**

<details><summary>用户目录经过软链接时，分叉会话不再一直报「invalid projectHash」</summary>

分叉（从某条消息起另开一个会话）要先确认会话目录在 `~/.claude/projects` 里面。原来拿“解析过软链接的真实路径”和“没解析过的项目目录路径”比较，用户目录本身经过软链接时（例如 macOS 的 `/var` 实际指向 `/private/var`，或把用户目录链接到别处），两边永远对不上，分叉恒返回 400。现在两边按同一基准比较；指向项目目录之外的软链接、不存在的目录、`..` 上跳仍然被拒绝。大多数人的用户目录是真实路径，不受影响。

</details>

</details>

<details>
<summary><b>v0.2.449</b>(2026-11-06)· 新增 2 条 · 优化 2 条 · 修复 2 条 · 提示 2 条</summary>

**新增**

<details><summary>记住窗口大小和位置</summary>

关闭或重启后再打开，窗口回到上次的大小和位置，最大化、全屏状态也一并恢复；换了显示器或屏幕缩放不同时，窗口会被调整到屏幕以内、不小于最小尺寸，不会跑到屏幕外。应用内自动更新后重启同样保持上次的样子（移动或缩放停下约 1.5 秒后会自动保存一次）。状态文件是应用数据目录里的 `.window-state.json`（macOS 在 `~/Library/Application Support/com.claudegui.desktop/`，Windows 在 `%APPDATA%\com.claudegui.desktop\`），删掉它就回到默认大小。

</details>

<details><summary>「前台操控」改为由你按应用授权</summary>

电脑操控里会移动真实鼠标、把目标窗口切到前台的「前台操控」，此前模型自己传参数就能用；现在必须由你在「桌面操控 → 应用授权」里为该应用单独打开「允许前台操控」（点开会有确认，开启后 60 分钟自动失效，随时可关）。没开时模型会收到明确提示并停下来等你，不会自己抢鼠标；已有的应用授权不会自动带上前台权限。

</details>

**优化**

<details><summary>生成中的底部状态行更贴近当前动作</summary>

思考阶段显示最新一句思考内容（原来是整段思考的开头，长思考时几乎不变）；工具刚开始、参数还没传完时，沿用上一个工具的标题，不再闪一下「运行 / 写入 / 委派子代理」。过程组的折叠行也改了文案：含工具的组显示「最新工具标题 · N 次工具调用」，只有思考的组显示「思考 · 一行预览」（原来都是「思考 · N 次工具调用」这类笼统说法）。

</details>

<details><summary>旋转加载动画的轨道改为正圆</summary>

（原来是斜着的椭圆）。

</details>

**修复**

<details><summary>多轮回合里底部状态行不再误显示「正在输出」</summary>

前面出现过正文后，如果最后一块是思考或调工具，现在按最后一块显示「思考 · …」或工具标题。

</details>

<details><summary>切回官方 Provider 时，默认模型不再一律变成 sonnet</summary>

从官方切到第三方、再切回官方后，settings.json 里的默认模型原来总被写成 claude-sonnet-4-6；现在优先沿用你在全局设置里选的 Claude 模型（不是 haiku 时），取不到才用 sonnet。

</details>

**提示**

<details><summary>依赖模型自动抢前台的做法需要先授权</summary>

如果某个应用的后台通道无效（部分 Chromium / Electron / Qt 应用），模型过去会自己改用前台；现在它会停下并请你去面板为该应用打开「允许前台操控」，打开后告诉模型重试即可。

</details>

<details><summary>macOS 的绿色按钮是系统「全屏」，不是「最大化」</summary>

窗口记忆能恢复进全屏；退出全屏后的窗口大小可能是整屏大小（系统插件的已知限制）。

</details>

</details>

<details>
<summary><b>v0.2.448</b>(2026-11-06)· 修复 3 条 · 提示 2 条</summary>

**修复**

<details><summary>API Key 填错或失效时几秒内提示鉴权失败</summary>

对话几秒内显示「Failed to authenticate. API Error: 401 …」并给出「检查 Provider 设置」按钮，不再先重试三分半、最后落成 502。原因：个别上游（如 DeepSeek）对错误 Key 的大请求会直接断连，本地代理原来把它当成上游不可达回 502；现在代理在上游断连时用同一把 Key 发一次最小探测，探测得到 401 / 403 才回鉴权错误，并带上 `x-should-retry: false` 让命令行立即停止重试；上游平时直接回 401 / 403 时也带该头。

</details>

<details><summary>生成中点「停止」后，占位行也显示「停止中」</summary>

回合刚发出、模型还没出字时点停止，底部状态行原来仍显示「连接中」，现在显示「停止中」；自动压缩上下文的占位阶段点停止同样显示「停止中」（原来一直显示「正在压缩上下文」）。

</details>

<details><summary>读文件接口加固（安全）</summary>

后台此前把磁盘上的 SVG 等文件原样当后台自己的页面下发；带脚本的 SVG 一旦被浏览器直接打开（或被其他网站、其他端口的网页跳转过去），脚本就以后台页面身份运行，能连上后台、取得电脑操控面板的凭证并开内置终端。现在读文件接口下发的内容（PDF 除外）带浏览器限制，即使直接打开也不运行脚本，聊天图片与文件树预览（图、视频、音频、PDF）不受影响；并且对后台接口，没有来源标记但浏览器自报跨站的请求一律拒绝（对本机回环地址与 https 访问生效）。顺带：WebSocket 握手遇到内部错误会立即拒绝，不再让连接挂住。

</details>

**提示**

<details><summary>来源校验按主机名和端口一起比对（0.2.447 起）</summary>

会改写 Host 且丢掉端口的反向代理（例如 nginx 跑在非默认端口）现在被拒绝，需要让代理原样转发 Host（含端口）；开发模式下浏览器若装了会去掉 `Sec-Fetch-*` 请求头的扩展，经开发代理的保存或发送会被拒绝（服务日志里 `rule=site-mismatch`）；`http://[::1]:端口` 访问此前被误拒，现已放行。

</details>

<details><summary>HTML 预览框与访问方式的变化（r156）</summary>

应用里 HTML 预览框（沙盒页面）直接引用后台 `/api` 地址的图片不再显示（有意收紧：不可信的页面不该向 `/api` 发请求）；经局域网 IP 的明文 HTTP 访问、手输地址与书签链接不受跨站拒绝保护（靠内容限制兜底）。

</details>

</details>

<details>
<summary><b>v0.2.447</b>(2026-11-06)· 新增 3 条 · 优化 3 条 · 修复 3 条</summary>

**新增**

<details><summary>生成中的状态行移到整条回复的最下面一行</summary>

加载动画、已用时间和状态文字排成一行（例如「● 12s · 读取 App.jsx」）。状态文字改为中文（连接中、正在思考、正在输出、读取 / 编辑 / 运行 / 搜索 / 委派子代理 …、停止中、正在压缩上下文），不再显示原来的橙色英文循环词；自动压缩上下文时仍保留进度条。

</details>

<details><summary>新增「三体旋转」「四体旋转」两种加载动画和转速选项</summary>

主题 → 界面页里排在最前面，转速分慢、标准、快（默认慢）。没存过选择的用户默认使用「三体旋转」，选过其它样式的用户保持不变；系统开启「减弱动态效果」时动画静止。

</details>

<details><summary>子代理卡片运行中显示九宫格图标和边框流光</summary>

图标与侧栏会话行的运行图标同款，卡片边框一圈有流光；完成、出错或停止后消失，「减弱动态效果」下不显示流光。

</details>

**优化**

<details><summary>折叠过程条的头行改为静态</summary>

头行固定为扳手图标 + 最新工具标题 + 小三角，不再带点阵动画和用时；生成中的动画和用时看最下面一行。

</details>

<details><summary>展开过程条后每个条目显示各自的状态</summary>

运行中的工具调用前是小圆环，最新一块思考有呼吸动画，完成、出错、已停止各有对应样式；收起时没有动画。

</details>

<details><summary>子代理视图底部的状态行与主界面一致</summary>

同样显示动画、用时和中文状态词。

</details>

**修复**

<details><summary>本机其它端口上的网页不再能连接后台</summary>

后台只放行来源与访问地址同站（主机名和端口都相同）的网页，同一台电脑上其它端口的网页不能再连接后台 WebSocket、读取接口或取得「桌面操控」面板凭证；唯一例外是开发模式下经本机开发服务器访问的页面。后台同源下发可执行内容这一已知边界见 `docs/computer-use.md` 的「已知边界」。

</details>

<details><summary>Windows 安装与更新窗口里的中文不再乱码</summary>

弹出的终端脚本开头设置 UTF-8 代码页（`chcp 65001`），窗口里的中文提示正常显示，路径含中文时也能找到文件。

</details>

<details><summary>全新环境首次启动不再报 500</summary>

`~/.claude/projects` 目录还不存在时，`/api/search` 与 `/api/recent-session` 返回空结果，不再返回 500（`/api/projects` 的同类问题上一版已修）。

</details>

</details>

<details>
<summary><b>v0.2.446</b>(2026-11-05)· 新增 2 条 · 优化 3 条</summary>

**新增**

<details><summary>电脑操控新增「禁止操控」名单</summary>

终端类应用(Terminal、iTerm2、Warp 等)、CC-GUI 自身、系统设置与脚本自动化工具、钥匙串与密码管理器这四类应用不能再被授权。模型对它们发的点击、输入等动作会被拒绝并说明原因,窗口列表里也不再显示这些应用的窗口。名单是已知高危应用的下限,不是边界,不在名单里的应用不代表安全;Windows 上按 exe 文件名匹配,尚未在 Windows 真机验证。详见 `docs/computer-use.md` 的「禁止操控名单」与「已知边界」。

</details>

<details><summary>新增授权必须经过「桌面操控」面板</summary>

新增应用授权、打开主屏范围需要面板持有的确认凭证,模型或脚本照旧文档直接调接口授权会被拒绝(撤销授权不受影响)。面板没连上后台时,授权按钮会提示“尚未连上后台,请稍后重试”。凭证只能挡住不知道它的盲写;本机任意端口上的网页、主动连接后台的本机进程仍能取得凭证,不在这道防线内,见文档「已知边界」。

</details>

**优化**

<details><summary>旧授权失效并在启动时清理</summary>

之前授权过上述禁止类别应用的记录不再生效,服务启动时会从授权文件里移除并在服务日志里记一行。已经在运行的电脑操控进程要重启后才会应用新规则。

</details>

<details><summary>授权标识校验更严</summary>

含逗号、控制符、零宽字符或 JavaScript 保留名称(如 `constructor`)的应用标识会被拒绝;读取授权文件时按同样规则丢弃不合规的条目,应用显示名最多保留 200 个字符。

</details>

<details><summary>授权变更写入服务日志</summary>

每次新增或撤销授权(包括被拒绝的)在服务日志里记一行,不记录凭证。

</details>

</details>

<details>
<summary><b>v0.2.445</b>(2026-11-05)· 优化 2 条</summary>

**优化**

<details><summary>界面里的「项目」统一改称「工作区」</summary>

侧栏标题、搜索框提示、添加与操作按钮、空状态、各处提示和设置项里原来写「项目」的地方，现在都写「工作区」。只改了显示的文字，功能、操作方式、快捷键和已有数据都不变。

</details>

<details><summary>升级内置的 Claude Agent SDK(0.3.306 → 0.3.318)</summary>

应用与 Claude 命令行通信的组件更新到最新版，现有功能的行为不变。

</details>

</details>

<details>
<summary><b>v0.2.444</b>(2026-11-04)· 优化 2 条</summary>

**优化**

<details><summary>跨会话消息的收件箱不再挤占消息窗口</summary>

开启「跨会话消息」后，别的会话发来、还没处理的消息会排在输入框上方。以前每条占两行（约 90px），区域最高能占到窗口高度的 42%——有 3 条待处理时消息区只剩原来的 4 成，上一条回复的正文被整段挤没。现在每条压成一行（来源、到达时间、「展开全文」、原因、【处理】【忽略】在同一行，按钮仍然直接可点），区域最高只占窗口高度的 20%，超出的在区域里滚动。分屏或窗口较窄放不下时，每条回落成两行，来源标题独占第一行，不再被截成几个字。对话流里的接收行和发送行不变。

</details>

<details><summary>收件箱卡片的来源和原因可以悬停看全文</summary>

来源标题或原因被省略号截断时，鼠标悬停会显示完整文字。

</details>

</details>

<details>
<summary><b>v0.2.443</b>(2026-11-04)· 优化 2 条</summary>

**优化**

<details><summary>折叠条的一行文字向 Claude 桌面版靠拢</summary>

回合里折叠起来的条，行内只显示最新一次工具调用的标题（回合里没有工具调用时显示最后一条思考的前 40 个字，两者都取不到时显示“N 轮 M 步”）；原来的“思考与工具调用 · N 轮 M 步”挪到鼠标悬停提示里。条左边那道竖线去掉了，展开 / 收起的标记换成最右边的实心小三角（收起朝右、展开朝下）。点一下仍然是整回合的过程一起折叠 / 展开，这一点没有变化。

</details>

<details><summary>生成中的折叠条改成 2×2 点阵</summary>

回合还在生成时，条左边原来的 4 点横排动画换成 2×2 点阵（按顺时针依次亮起），右边依次是这一回合已用的时间和小三角；回合结束后点阵和用时消失，左边回到扳手图标。点阵颜色跟随主题强调色；系统开启“减少动态效果”时点阵静止。

</details>

</details>

<details>
<summary><b>v0.2.442</b>(2026-10-30)· 新增 2 条</summary>

**新增**

<details><summary>折叠条显示最新工具调用的标题</summary>

回合里折叠起来的「思考与工具调用」条，末尾以前是最后一条思考的前 40 个字，现在显示最新那次工具调用的标题——Bash 取它自带的说明，读文件、改文件、新建文件、搜索、查找文件、抓取网页、搜索网页显示“动词 + 对象”（如“读取 a.txt”“搜索 foo”）；没有说明的工具显示命令的第一行，再不行显示工具名。标题过长按 60 个字截断；回合里一个工具调用都没有时，仍然显示思考预览。

</details>

<details><summary>生成中的折叠条带 4 点跳动和用时</summary>

回合还在生成时，折叠条左边的扳手换成 4 个点的跳动动画，右边显示这一回合已用的时间（和输入框下方橙色状态行同一个起点）；回合结束后两者都消失。已经结束的历史回合不显示用时。

</details>

</details>

<details>
<summary><b>v0.2.441</b>(2026-10-30)· 修复 1 条</summary>

**修复**

<details><summary>会话还有后台任务时，改思考强度等设置不再另起第二个进程</summary>

会话上一回合结束后，它启动的后台命令或后台子代理还在跑时，以前换了思考强度、改了配置文件或关掉「会话常驻」再发消息，会另起一个新进程接着同一份会话记录；旧进程因为后台任务退不掉，两个进程同时往同一个会话写、各按各的配置干活（表现为模型总说“有另一个同名会话在改同一个仓库”）。现在这类偏好改动（思考强度、系统提示追加、输入预测、渲染开关、配置文件含供应商、会话常驻）沿用原来的进程，界面提示一行“要等后台任务结束后才生效”（显示 15 秒）；后台任务结束后的下一条消息才按新设置换进程。权限规则、禁用工具、MCP、读取范围、花费上限、压缩窗口和工作目录这类护栏与正确性相关的改动不延后，仍然马上换新进程。

</details>

</details>

<details>
<summary><b>v0.2.440</b>(2026-10-30)· 修复 1 条</summary>

**修复**

<details><summary>隐藏消息不再被拿去起会话标题</summary>

没有模型标题的会话(第三方渠道常见)里,工具重做后自动发出的「继续」、排队的隐藏消息以及它们的自动重发,回合结束时不再被当成第一条消息去生成标题,会话标题不会被改成与你无关的内容;自己输入的消息照常生成标题。

</details>

</details>

<details>
<summary><b>v0.2.439</b>(2026-10-30)· 改进 2 条</summary>

**改进**

<details><summary>「放任」权限档下的收件箱卡片也折叠</summary>

不再因为放任档而整段摊开正文;折叠态只显示标题、状态与「展开全文」,点开看全文,处理/撤回/忽略仍可直接点。

</details>

<details><summary>展开后的正文版式</summary>

正文块比普通消息窄、整体水平居中,块内文字两端对齐(不是逐行文字居中);换行保留,长段落更好读。

</details>

</details>

<details>
<summary><b>v0.2.438</b>(2026-10-29)· 改进 2 条</summary>

**改进**

<details><summary>跨会话折叠行不再显示正文预览</summary>

收件箱待处理、接收消息、发送提示都只显示标题行 + 状态 +「展开全文」,点开才显示完整正文(展开后正文居中);有正文就有展开入口,哪怕只有一行;处理/撤回/忽略仍在折叠态可直接点。

</details>

- 长单段、分屏/拖窗后折叠形态保持一致;两行带尾随换行不再出现点了没变化的按钮。

</details>

<details>
<summary><b>v0.2.437</b>(2026-10-29)· 改进 3 条</summary>

**改进**

<details><summary>跨会话消息改成居中折叠行</summary>

收件箱待处理卡片、对话流里的接收消息、发送提示（GUI 的 send_message 与 CLI 原生 SendMessage）统一成“两侧分隔线 + 居中标题 + 两行正文预览”的行，点击展开全文；处理/撤回/忽略在折叠态就能点。

</details>

- 原生 SendMessage 发给本 GUI 另一会话被引导拒绝时，发送方显示一条「原生发送被拒」折叠行，点开看完整原因。

- 长单段、分屏/拖窗变窄、两行带尾随换行等边界都能正确折叠与展开；分屏同一消息的正文节点 id 不再重复。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.436">v0.2.436</a></b>(2026-10-24)· 修复 2 条</summary>

**修复**

<details><summary>回合结束后界面不再一直显示 Writing / Connecting</summary>

开着会话常驻进程时，回合进行中又发了消息(引导)、或命令行自己接着跑了一段，回合实际结束后，流式状态行(如「Writing 9m19s」)不再一直计时，切走再切回也不再挂着;此时会话按空闲处理，再引导会提示没有进行中的回合，静默看门狗也不再把这个空闲的进程当成卡住而中止。回合已结束时打开这个会话，接流立即收尾。命令行自己接着跑的那一段结束时，同样发完成提醒、刷新侧栏。

</details>

<details><summary>引导排成的下一回合不再中途显示为已结束</summary>

回合进行中又发了消息(引导),上一回合结束后命令行接着处理它时，如果上一回合开着输入预测、或派过子代理，这一回合停顿超过约 4 秒(等模型首字、跑耗时较长的工具)不再被当成已结束：界面不会先显示结束再跳回进行中，这时切回会话也能接上正在进行的内容;两段合并为一次结束、一次完成提醒。上一回合晚到的输入建议也不再把仍在进行的续跑提前结束。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.434">v0.2.434</a></b>(2026-10-22)· 新增 1 条 · 修复 1 条</summary>

**新增**

<details><summary>静默超时可设置</summary>

设置 → 会话 新增「静默超时」。起过子代理或续跑的回合,上游超过设定时长没有任何输出时,到点结束本回合,已有内容保留;可选 5 分钟(默认,与之前相同)、10 分钟、20 分钟,或「只提示，不结束」:到点(5 分钟)只发一条提示、不结束回合,卡住的回合需要手动点停止。有后台任务在跑、或有卡片等你回答时照旧不触发。改了设置,从上游下一次有输出起按新时长计时;到点前改成「只提示，不结束」的,这一次就只提示。两种提示末尾都写明时长在哪里改。用 `CGUI_STALL_MS` 调过阈值时,等待时长仍按它。

</details>

**修复**

<details><summary>偏好文件带 BOM 时空闲回收设置读不出</summary>

`~/.claude-gui/prefs.json` 被记事本、PowerShell 等存成带 BOM 的 UTF-8 后,「空闲回收」一直按默认 1 小时处理;现在照常读出。偏好文件损坏时「空闲回收」「静默超时」按默认值处理,后端日志里写一行警告(不含文件内容,同样的问题只写一次)。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.433">v0.2.433</a></b>(2026-10-22)· 修复 12 条 · 说明 1 条</summary>

**修复**

<details><summary>粘贴乱码还原不再改坏正常符号</summary>

Mac 用 Option 键打出的符号对(如 `∆µ = 5 kJ`、`≈∞`)、正常外文、以及还原后会出现私用区字符的串,粘贴时原样保留;只有还原后出现中文、`✻`、`“”` 这类字符的乱码才还原,同一段里的 `¬∑` 随之还原成 `·`(单独一个 `¬∑` 不还原)。还原后按一次 Cmd/Ctrl+Z 可回到粘贴前的内容。

</details>

<details><summary>消息全部加载后费用按逐条计价</summary>

会话没有更早消息待加载时,头部费用按每条回复各自计价(长上下文分档、调用时刻都算在内),等于各回复气泡上的费用之和,不再标「按当前价目表估算」;还有更早消息没加载时仍显示全量估算和说明。加载到最后一页时金额可能小幅变化。

</details>

<details><summary>第三方代理的模型名映射跟随当前主模型</summary>

本地代理把 `claude-*` 名换成主模型时,改为每次转发读取用户级 `settings.json` 的主模型(`env.ANTHROPIC_MODEL`,其次顶层 `model`,去掉结尾的 `[1m]`),换主模型后不用重启就生效;settings 读不出时沿用上一次读到的结果,日志里不写 settings 的内容。主模型写成命令行别名(如 `opus`)、或是当前 provider 不认的 claude 名时,不拿它当映射目标,退回 provider 的默认模型。

</details>

<details><summary>卖 claude 的 provider 上,配置的模型名不再被改写</summary>

当前 provider 的模型列表里有 claude 名时,用户级 settings 里以 `_MODEL` 结尾的键和顶层 `model` 配置的名字,即使不在列表里也原样转发;列表里没有 claude 名的 provider 行为不变。

</details>

<details><summary>跨会话入站默认回到「等你确认」</summary>

以前开过跨会话总开关的环境,没单独设置过的会话收到消息默认先显示卡片,关掉再打开也一样;0.2.426–0.2.432 期间第一次打开总开关的环境也算开过。从没开过总开关的环境,第一次打开后仍默认自动处理。偏好文件读不出(损坏、被占用)时,没单独设置过的会话也按卡片处理。单独设置过的会话照旧。

</details>

<details><summary>你的消息不再打断跨会话回合</summary>

会话正在自动处理跨会话消息时,在界面上发的消息不再报错,也不会中止那个回合:消息排回该会话队列的最前面,提示「会话正在处理跨会话消息」,会话空闲后自动发出;要立刻发送,先点停止。跨会话回合中途起了子代理、收尾后又接着跑的那一段同样不会被打断。被挡下后,直到这个跨会话回合结束再过 60 秒(或你的消息开始发送),该会话不再起新的跨会话自动回合。已知限制:上一回合是跨会话回合时,命令行之后自己唤醒的续跑(如后台任务完成通知)也按跨会话回合处理,期间你的消息排队到它结束,要立刻发送就先点停止。另外,跨会话回合收尾后、又接着跑之前的空档里(长短取决于后台子代理还要跑多久)会话看起来是空闲的,这时发出的消息照常起你的回合,之后的续跑算在你的回合里(关掉会话常驻进程时则是先等约 4 秒,再结束那个进程,连同没跑完的后台子代理,然后起你的回合;那个进程还有后台命令在跑时不结束,两者并行);你的消息正在切换模型或权限档位时跨会话回合恰好接着跑,它会按你这次选的模型跑完这一回合,你这次选的若是规划或自动档也会沿用。外部程序在这时调用发送接口 `/api/chat` 会收到 409 `CHAT_SESSION_BUSY`,不再中止该回合。跨会话回合复用了常驻进程时,界面上的停止现在能停下它(此前会被当成对上一条回合的停止而无效);被停过的回合自己接着跑的那段不再挡住你的消息(这段里再点停止不会生效;发一条消息会照常起你的回合:那个进程没有后台命令在跑时,约 4 秒后结束它,连同没跑完的后台子代理;有后台命令在跑时不结束它,两者并行)。外部程序在跨会话回合运行时带旧的回合编号调用停止接口,现在会收到 409 `RUN_STALE`(此前回 200 和上一条回合的结束状态)。

</details>

<details><summary>审核模型不可用时给出提示</summary>

第三方 provider 下审核模型(sonnet 档)是 `claude-sonnet-5-5`、`claude-opus-5-5` 这类名字时,命令行会改用内置的 claude-sonnet-5,经本地代理又转成当前主模型,实际是主模型在审核。现在不再把这类名字传给命令行,设置页提示该型号不能作为审核模型,建议改选列表里的其它模型。

</details>

<details><summary>电脑操控的 node 路径</summary>

后端的 node 装在带版本号的目录里(如 Homebrew)、而 PATH 上的 `node` 指向同一个文件时,面板安装改用 PATH 上不带版本号的路径,升级 node 后不再失效;已注册命令里的 node 路径不存在时,面板提示卸载后重新安装。

</details>

<details><summary>静默看门狗提示写实际时长</summary>

用 `CGUI_STALL_MS` 调过阈值时,卡死提示按实际阈值写(满 1 分钟写分钟,不到 1 分钟写秒);默认仍写「5 分钟」。

</details>

- `CGUI_KEEPALIVE_IDLE_MS` 只在 1000–2147483647 之间的整数毫秒时生效,超出范围按没设处理。之前设得过大时会被按 1 毫秒触发,回合一结束常驻进程就被回收。

<details><summary>切回官方后因空思考段落被拒时也给清理入口</summary>

第三方会话切回官方订阅后,官方以 `each thinking block must contain non-whitespace thinking` 拒收时,错误气泡下同样出现「体检与清理(自动备份原文件)…」,可删掉历史里空的和只有空白的思考段落(此前只认 `text content blocks must be non-empty`)。清理卡多一行说明:清理只删除空段落,清理后仍被拒,就切回原来的 provider,在此会话执行 `/compact` 后再切回,或新开会话。报错是 `Invalid signature in thinking block`(历史里有其他模型留下的思考内容,官方不接受)时,错误气泡里在报错下面给出同样的做法,不出现清理卡。

</details>

<details><summary>OpenAI 协议的第三方 provider 不再留下纯空白思考段落</summary>

经本地代理转换的 OpenAI 协议 provider(如 OpenRouter 上的 DeepSeek)流式回复时,整段思考只有空格、换行时不再生成思考段落,会话记录里不再积累这类官方不接受的空段落;有内容的思考照常逐字保留(包括开头的空白)。Anthropic 协议上游自己返回的空思考段落仍原样保留,切回官方被拒时用清理卡删除。

</details>

**说明**

<details><summary>跨会话与工具搜索</summary>

打开跨会话后,挂着跨会话工具的会话进程会关闭工具搜索,所有 MCP 工具的说明都会进上下文,提示会变长。

</details>

</details>

<details>
<summary><b>v0.2.432</b>(2026-10-21)· 修复 1 条</summary>

**修复**

<details><summary>自己发的消息反复出现在最新位置</summary>

流式状态卡住时,本地的“已发送”气泡不会被历史对账清掉,而历史里其实已经落盘并继续往后推进,于是同一句话在列表末尾重画。现在只要历史里同一句话之后已有内容,就隐藏本地那份,改用历史那份;切换会话不再是唯一解法。

</details>

</details>

<details>
<summary><b>v0.2.431</b>(2026-10-21)· 修复 1 条</summary>

**修复**

<details><summary>粘贴乱码还原补漏</summary>

之前只识别「还原后含中文」的乱码;像 `‚úª API error ¬∑ Retrying in 0s` 这种只含符号/全角标点、不含中文的乱码会被漏掉,这一版起也会还原。(更正:这一版的判定过宽,Mac 用 Option 键打出的部分符号对(如 `∆µ`)会被误改;0.2.433 已收紧。)

</details>

</details>

<details>
<summary><b>v0.2.430</b>(2026-10-21)· 修复 2 条</summary>

**修复**

<details><summary>新版 CLI 下跨会话工具不显示</summary>

CLI 2.1.306 默认把 MCP 工具藏到工具搜索后面,导致 GUI 的跨会话工具(列出/给其它会话发消息)从模型工具表里消失。现在挂载这类会话工具时,只对本次会话的 CLI 进程关闭工具搜索并等待 MCP 连上,工具重新直接可见。

</details>

- 同步把 Agent SDK 升级到 0.3.306,与 CLI 2.1.306 对齐。

</details>

<details>
<summary><b>v0.2.429</b>(2026-10-21)· 修复 1 条</summary>

**修复**

<details><summary>粘贴乱码自动还原</summary>

从终端/日志复制来的文本如果出现「UTF-8 字节被当成 MacRoman 解码」的乱码(例如 `✻` 变成 `‚úª`、中文变成 `ÂΩìÂâç...`),粘进输入框时会自动还原成正常中文;正常中文、英文、法文等文本原样粘贴,不会改动。

</details>

</details>

<details>
<summary><b>v0.2.428</b>(2026-10-21)· 优化 2 条 · 修复 1 条</summary>

**优化**

<details><summary>第三方 provider 的模型名兜底</summary>

切到 Cmdcode、DeepSeek 等非 Claude 模型 provider 后,插件、hook、旧脚本里硬编码的 `claude-*` 模型名会被本地代理自动换成当前正在使用的模型再转发,不再被上游以 400 拒绝;provider 模型列表里已有的模型不会被改写。(更正:这一版里列表外的 claude 名一律会被改写,在 settings 里配置的名字也不例外;0.2.433 起,只有该 provider 的模型列表里有 claude 名时,用户级 settings 里以 `_MODEL` 结尾的键与顶层 `model` 配置的名字才原样转发。)

</details>

<details><summary>分屏操作按钮只留图标</summary>

分屏 2 个以上窗格时,消息操作区只显示图标,不再把「重做/分叉」文字挤成竖排;单屏与手机保持原样。

</details>

**修复**

- 常驻代理 daemon 与 GUI 使用同一映射目标,并同步最新代理代码;需要重启常驻代理后生效。

</details>

<details>
<summary><b>v0.2.427</b>(2026-10-20)· 优化 4 条 · 修复 1 条</summary>

**优化**

<details><summary>长会话打开不再卡顿</summary>

打开会话只加载最近 120 条消息,顶部可「加载更早」按需加载(最多保留最近 2000 条);不再一次性传输和渲染整份历史,手机端同样生效。已加载超过 400 条后自动切回分批挂载,避免一次渲染太多行。

</details>

<details><summary>会话统计改为全量</summary>

费用、工具调用数、用过的模型由服务端按全量历史聚合,不再只算已加载的 120 条;费用旁会标注「按当前价目表估算」以及跨价目/分档/子代理口径差异。

</details>

<details><summary>搜索与回合进度条可扩展范围</summary>

Cmd+F 与进度条会显示「已加载 N / 共 M 条」,可原地加载更早消息再搜/再跳;无结果时提示更早消息尚未加载。

</details>

<details><summary>消息计数显示总数</summary>

会话头部改为显示全量条数(已加载数在悬停提示里)。

</details>

**修复**

- 分页加载时切换会话,「加载更早」状态可能串到另一个会话或卡住(请求代号与加载状态按会话隔离)。

</details>

<details>
<summary><b>v0.2.426</b>(2026-10-20)· 修复 2 条 · 优化 1 条</summary>

**修复**

<details><summary>提问卡不再被误判卡死</summary>

权限卡/提问卡/计划确认卡在等你回答时,静默看门狗不会再把进程拆掉。之前等超过 5 分钟会被当成上游卡死中断,模型看到的是「用户拒绝」。

</details>

<details><summary>会话不会再因为长时间不说话而「下线」</summary>

新增「会话常驻」空闲回收设置(15 分钟 / 30 分钟 / 1 小时 / 2 小时 / 4 小时 / 不回收,默认 1 小时)。设成「不回收」时会话一直在线,原生跨会话随时可达;代价是每个空闲会话常驻约 100–300MB 内存。

</details>

**优化**

<details><summary>跨会话收到消息默认自动处理</summary>

打开跨会话总开关后,没单独设置过的会话收到消息会直接开始处理(可在会话里改回「先收卡片」)。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.425">v0.2.425</a></b>(2026-10-19)· 修复 4 条 · 优化 1 条</summary>

**修复**

<details><summary>后台任务不再被误判卡死</summary>

后台命令(比如跑几十分钟的全量回归)在 2 小时内都算「还在跑」,静默看门狗和空闲回收不会再把它们当陈旧任务拆掉;任务结束后照常回收。

</details>

<details><summary>「自动」档审核模型按你选的那个发</summary>

第三方 provider 下,自动档会用你设置的审核模型;以前某些命令行版本会拿内置的 opus 模型去请求,第三方返回错误后所有工具调用都被拒。审核模型改了会换新会话进程。

</details>

<details><summary>审核失败提示居中显示</summary>

「未执行某某:审核模型没有给出结论」改为整行居中,不再和工具结果挤在左侧。

</details>

<details><summary>卡死提示的文案跟着实际阈值走</summary>

提示里的「超过 N 分钟」按运行时阈值生成,默认仍是「5 分钟」。

</details>

**优化**

- 设置里对审核模型的说明改为如实描述:审核模型会显式传给命令行;旧版命令行不识别时,按 sonnet 档解析。

</details>

<details>
<summary><b>v0.2.424</b>(2026-10-19)· 修复 2 条</summary>

**修复**

<details><summary>长时间后台任务不再被误当成卡死</summary>

后台命令(比如跑 40 分钟的全量回归)在 2 小时内都算「还在跑」,静默看门狗和空闲回收不会再把它当陈旧任务拆掉;后台任务结束后照常回收。

</details>

<details><summary>卡死提示的文案跟着实际阈值走</summary>

提示里的「超过 N 分钟」按运行时阈值生成,默认仍是「5 分钟」。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.423">v0.2.423</a></b>(2026-10-18)· 修复 4 条 · 优化 1 条</summary>

**修复**

<details><summary>发消息期间切换权限档位不再被改回去</summary>

复用常驻进程、同时需要换模型或换档位时，这期间完成的切档不再被旧档位覆盖，这一回合按界面所示档位运行；往更窄的方向切时，需要确认的操作仍然会弹确认卡。

</details>

<details><summary>切档超时界面会回退并说明原因</summary>

命令行不回应切档时，界面会等到服务端的结论（原来 8 秒就放弃重发），回到原档位并显示服务端给的原因。

</details>

<details><summary>跨会话自动处理与切档的先后顺序</summary>

消息带的档位会和这期间完成的切档对齐；同一会话同时发两条消息时提示「会话正在运行」，不再把两条消息塞进同一个进程。

</details>

<details><summary>收尾修正</summary>

冷启动前会等已中止的旧进程退出；被中止的回合在记录里正确记为「已停止」。

</details>

**优化**

- 同一会话的切档请求按发起顺序逐个执行，最后发起的那次说了算。

</details>

<details>
<summary><b>v0.2.422</b>(2026-10-17)· 新增 2 条 · 修复 1 条</summary>

**新增**

<details><summary>「自动」权限档</summary>

让模型逐条审核工具调用，能安全执行的直接执行，拿不准的再问你。官方 provider 直接可用；第三方 provider 在「设置 → 权限」里打开开关（可指定审核模型），第三方下的危险命令仍会强制要求确认。

</details>

<details><summary>跨会话消息</summary>

会话之间可以互发消息（模型用专门工具发送），目标会话可设为「自动处理」或先收卡片；界面有转发按钮、收件箱和侧栏提示，关掉总开关即完全不生效。

</details>

**修复**

<details><summary>边缘场景下判定用的权限档位更贴近界面</summary>

复用常驻进程、冷启动等旧进程退出、多界面同时查看时，跨会话判定改为只看能接新消息的进程，避免按更宽的旧档位自动处理。

</details>

</details>

<details>
<summary><b>v0.2.421</b>(2026-10-13)· 新增 1 条 · 修复 6 条 · 优化 2 条</summary>

**新增**

<details><summary>插件面板显示账号同步的插件</summary>

从 claude.ai 账号同步到本机的插件单独成组显示,可以直接停用或启用;停用后它带来的 MCP 会从列表里消失。

</details>

**修复**

<details><summary>新模型的费用不再显示「未定价」或算错</summary>

补上 Opus 5.5、Sonnet 5.5、Haiku 5.5 的价格;Haiku 5.5 按提示长度分两档计价;opus、sonnet、haiku、fable 这些简称按最新一代计价。

</details>

<details><summary>5.5 一代模型的上下文窗口按 1M 显示</summary>

不再按 200K 计算占用比例。

</details>

<details><summary>本地存储写满又腾不出空间时不再白删输入历史</summary>

腾不出就原样恢复。

</details>

<details><summary>会话里重发过的常用句重启后不再排到后面</summary>

启动时的输入历史清理只做一次。

</details>

<details><summary>存储不足的提示更准确</summary>

消息来自输入框时会说明输入内容仍在输入框中。

</details>

<details><summary>以 - 开头的插件名不再被当成命令选项</summary>

这类名字直接拒绝。

</details>

**优化**

<details><summary>工具面板的列表读取不再互相覆盖</summary>

刷新、切换插件、定时读取同时发生时,以最新的结果为准。

</details>

<details><summary>停用或启用插件后列表立即更新</summary>

不再等缓存过期;命令超时后也会重新读取。

</details>

</details>

<details>
<summary><b>v0.2.420</b>(2026-10-13)· 修复 5 条 · 优化 9 条</summary>

**修复**

<details><summary>首页发消息不再被「本地存储空间不足」拦住</summary>

输入历史不再给每个新会话重复保存一份旧记录;已有的重复内容在启动后自动清理;本地存储写满时先自动腾出空间再重试。

</details>

<details><summary>存储不足的提示不再误提附件</summary>

没有带附件时,提示里不再要求移除附件。

</details>

<details><summary>删除会话时一并清掉它的输入历史</summary>

不再留在本地存储里占空间。

</details>

<details><summary>用量面板的金额在价格更新后马上刷新</summary>

不用等下一次统计刷新。

</details>

<details><summary>上下文明细里的「N 分钟前」会自己更新</summary>

弹窗开着时每 30 秒刷新一次。

</details>

**优化**

<details><summary>空闲时界面不再反复重绘</summary>

开着会话什么都不做时,不再每 1.5 秒整体重绘一次。

</details>

<details><summary>运行状态查询全应用共用一份</summary>

分屏与监控面板不再各查各的;窗口隐藏时降到 15 秒一次;单次查询卡住不会拖停后续查询。

</details>

<details><summary>AI 输出时输入框不再跟着重绘</summary>

同一个窗格里边看输出边打字更顺。

</details>

<details><summary>子代理输出合并刷新</summary>

子代理大量输出时界面更新次数大幅减少。

</details>

<details><summary>长会话的费用与工具统计只在内容变化时重算</summary>

不再每次重绘都算一遍。

</details>

<details><summary>读取上下文明细不再卡住后台</summary>

会话文件很大时其他操作不受影响。

</details>

<details><summary>会话很多时列表索引不再反复重建</summary>

索引上限从 4000 提到 50000。

</details>

<details><summary>启动更快</summary>

MCP 预热、两个版本检查、价格表延后到首屏之后再请求。

</details>

<details><summary>窗口隐藏时首页贪吃蛇暂停</summary>

回到窗口从停下的地方继续。

</details>

</details>

<details>
<summary><b>v0.2.419</b>(2026-10-08)· 修复 17 条</summary>

**修复**

<details><summary>切会话时消息不再显示到别的会话</summary>

在一个会话里发出消息后马上切到另一个正在运行的会话,这条消息的气泡不会再出现在那边;切回原会话时,已经写完的回复会完整显示,不再卡在「Connecting」。

</details>

<details><summary>关掉分屏左边的窗格后,右边的窗格照常工作</summary>

排队的消息会自动发出,转到后台的回合跑完后回复会显示,新会话的首条回复不会再消失或另开一个会话。

</details>

<details><summary>回滚、编辑重发、自动重发不会落到别的会话</summary>

请求还没返回时切走,原会话的历史与原文不会写进新会话,也不会停掉新会话正在跑的回合;本来要重发的内容会留回原会话的输入框或首页「未发出的消息」,并给出提示。

</details>

<details><summary>项目不再从侧栏消失</summary>

回退到会话第一条后,路径含中文、空格或点的项目不会再从列表里消失。

</details>

<details><summary>1M 上下文被拒后的自动恢复沿用你选的模型</summary>

不会再悄悄换回之前用过的模型。

</details>

<details><summary>文件审查面板与检查点下拉不再显示别的会话的数据</summary>

快速切换时只显示当前会话的结果。

</details>

<details><summary>内置终端里按 Esc 有效</summary>

vim 等程序能正常退出插入模式。

</details>

<details><summary>输入法按 Enter 确认候选词不再触发提交</summary>

旁问框、提问卡的自定义回答、会话重命名、目标条、MCP 表单、worktree 名、权限规则等输入框都已修正。

</details>

<details><summary>权限卡上焦点在按钮时按 Enter,执行的是这个按钮</summary>

焦点在「拒绝」上按 Enter 不会再执行「允许」。

</details>

<details><summary>弹窗里按 Esc 只关弹窗</summary>

添加项目、worktree、旁问窗、MCP 表单、添加插件等弹窗和卡片里的输入框,按 Esc 不会再停掉正在生成的回合或关掉整个右侧面板;浮层输入框里用输入法组字时按 Esc 不会关掉浮层。

</details>

<details><summary>设置文件读不出时不再被覆盖</summary>

`~/.claude/settings.json` 有语法错误时,在界面里选模型、切 provider、改缓存开关会提示文件损坏并拒绝写入,不会再把 hooks、权限、插件开关清空。

</details>

<details><summary>MCP 关掉再打开不丢配置</summary>

环境变量、带空格的参数和作用域会原样恢复。

</details>

<details><summary>切换 provider 不再互相覆盖</summary>

连点或多端同时切换时,界面显示的与实际使用的是同一家;写配置失败时不会切到一半。

</details>

<details><summary>主动停止回合时不再多出一条「aborted by user」报错</summary>

。

</details>

<details><summary>局域网访问时,带特殊字符的 cookie 不再让整台设备的请求报错</summary>

。

</details>

<details><summary>单独还原检查点后,其他端会刷新</summary>

。

</details>

<details><summary>旁问接口会校验会话 ID</summary>

;命令行工具提前退出时不再写崩溃日志。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.418">v0.2.418</a></b>(2026-10-04)· 修复 1 条</summary>

**修复**

<details><summary>两个更新弹窗现在在所有字号档下都居中</summary>

(小 0.9 / 中 1.0 / 大 1.2 / 超大 1.45):上一版算位置时用了"浏览器给的坐标",而不同浏览器内核给的这套坐标口径不一样(系统内核给的是未缩放的,测试用的内核给的是已缩放的),结果只有"中"档碰巧对、其余档位越偏越多。现在改成用不受缩放影响的那套尺寸来算,四档都对齐。

</details>

</details>

<details>
<summary><b>v0.2.417</b>(2026-10-04)· 修复 1 条</summary>

**修复**

<details><summary>上一版那两个弹窗在"大字号"档下会偏右</summary>

上一版把它们改成按内容区居中,但算位置时把一个"已经按字号放大过"的尺寸又当普通尺寸用了一次,于是字号档越大偏得越多(默认档就偏 176 像素)。现在按字号换算回去,各档位都居中。

</details>

</details>

<details>
<summary><b>v0.2.416</b>(2026-10-04)· 修复 2 条</summary>

**修复**

<details><summary>两个更新弹窗的位置统一到「内容区正中」</summary>

「发现新版本」提示以前贴顶、且按整个窗口居中;「本次更新」说明按整个窗口居中,有会话列表时看着压在内容区偏左。现在两者都在**去掉左侧会话列表与右侧面板之后的那块区域**里居中,并且是**画面正中**(不再贴顶)。面板、坞、分栏把手这些占宽的东西全部自动算进去,不会漏。

</details>

- 顺带修掉一个更隐蔽的问题:上一版把一个"算宽度"的写法搞错了基准,侧栏展开时弹窗会被压成零宽(本机版 0.2.415 存在,公开版未发布过)。

</details>

<details>
<summary><b>v0.2.415</b>(2026-10-04)· 修复 1 条</summary>

**修复**

<details><summary>更新提示与「本次更新」弹窗,现在都在内容区正中央</summary>

以前有会话列表时,它们按整个窗口居中,看着压在内容区偏左;更新提示还偏在顶部。现在按"去掉会话列表之后的那块区域"居中,并且是画面正中(不再贴顶)。

</details>

</details>

<details>
<summary><b>v0.2.414</b>(2026-10-04)· 修复 1 条</summary>

**修复**

<details><summary>「发现新版本」的提示不再跑到左上角</summary>

在部分设置下(例如大字号档),这条提示会因为定位方式的问题跑到一边,看起来既没居中、也不在最上层。现在改成按可见内容区定位,居中和层级都正常。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.413">v0.2.413</a></b>(2026-10-02)· 修复 1 条</summary>

**修复**

<details><summary>用输入法打字时,在侧栏搜索框按 Esc 不会再误清搜索词</summary>

0.2.412 给侧栏搜索加 Esc 清空时,那半个"输入法组字中不接管"的判断写错了字段(读的是 React 包装后的事件对象,而它根本没有这个字段),等于没生效 —— 结果你在用输入法组字、按 Esc 取消候选词时,搜索框会被一起清掉。现在改成读原始事件,行为符合预期。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.412">v0.2.412</a></b>(2026-10-02)· 新增 2 条 · 修复 1 条 · 优化 2 条</summary>

**新增**

<details><summary>Windows 上也能用 computer use(操作电脑)了</summary>

此前这个能力在 Windows 上被一段平台判断直接关掉了 —— 界面上连卡片都不出现,也没有任何解释,所以你会觉得"Mac 有、Windows 没有"。现在 Windows 上补了完整的执行层:截图、按坐标点击/拖拽/滚轮、键盘输入与组合键,并且**默认不抢你的前台**:能用后台消息投递就用后台,不行才退到需要你显式同意的全局投递。首次使用点卡片上的「准备环境」装一次依赖即可。

</details>

<details><summary>不支持该能力的平台上,卡片不再凭空消失</summary>

改成显示一张说明卡,告诉你这台机器上缺什么、能做什么。

</details>

**修复**

<details><summary>侧栏搜索不会再把人困住</summary>

搜索之后如果点的是会话(而不是「消息匹配」里那条),搜索词会一直留在框里,侧栏就被过滤成只剩一条,看着像「会话全没了」,而且当时按 Esc 没用、也没有清空按钮,只能手动删掉搜索词。现在在侧栏里按 Esc 就会清掉搜索词,搜索框右侧多了一个 × 清空按钮,列表上方还会显示「已按搜索词过滤 · 匹配 N 条会话」加一个「清空」。另外修掉一个更早的行为:以前在搜索框里按 Esc 会被当成「停止当前回复」,现在只要有搜索词,这一击就归搜索框。

</details>

**优化**

<details><summary>Windows 上的按键安全兜底</summary>

拖拽/按住类操作会记一份"按住状态";即使程序被强杀,也会由独立看护进程或下一次启动时把按住的键抬起来,避免出现"某个键一直按着"的失控状态。

</details>

- 说明文档补齐了 Windows 的阶梯、限制与排错(含"前台核验可能拿不到"这条与 macOS 的差异)。

</details>

<details>
<summary><b>v0.2.411</b>(2026-10-02)· 修复 1 条</summary>

**修复**

<details><summary>同一条回复不会再被画两遍</summary>

有些会话里(尤其是切走过、或回复被 compact 打断过的那种)会在界面上出现两条一模一样的回复气泡,而会话文件里其实只有一条 —— 一条是刚跑完的回复,另一条是它"还没落地时"的临时副本,两者没能互相认出来。现在每条回复会带着自己的身份(来源 id / 正文指纹 / 起始时间)去和历史记录对账,认出来就不再重复画。

</details>

</details>

<details>
<summary><b>v0.2.410</b>(2026-10-01)· 修复 1 条</summary>

**修复**

<details><summary>切换会话时,上一个会话的回复不会再跑到新会话里</summary>

以前在"消息已发出、回复还没开始出字"的那几秒里切到别的会话并在那边发消息,正在等待的那条回复会被画到新会话的气泡里(会话文件本身没写错,是界面归错了地方)。现在每条回复都会钉住自己所属的会话,切走就不再接管;切走期间原来的回复仍在后台继续跑完,切回去能看到完整结果。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.409">v0.2.409</a></b>(2026-10-01)· 修复 1 条</summary>

**修复**

<details><summary>切到「模型」页再切回「总览」,贪吃蛇会消失</summary>

切页时蛇的定时器没停、还在画那块已经被卸载的旧热力图,切回来后新的热力图就没人动了;现在切走即停、切回来重新开始。

</details>

</details>

<details>
<summary><b>v0.2.408</b>(2026-09-30)· 修复 1 条</summary>

**修复**

<details><summary>贪吃蛇放慢</summary>

每步 45ms → **100ms**(跑完一趟约 37 秒),不再一闪而过。

</details>

</details>

<details>
<summary><b>v0.2.407</b>(2026-09-30)· 修复 1 条</summary>

**修复**

<details><summary>热力图上的贪吃蛇照 Platane/snk 的算法重做</summary>

按格子颜色**从浅到深**逐级吃(同一级里就近跳着吃,所以看着像随机游走,不再是一条条扫过去);被吃过的格子**只变淡、不再消失**,没有消耗的格子全程保持背景色。

</details>

</details>

<details>
<summary><b>v0.2.406</b>(2026-09-30)· 修复 2 条</summary>

**修复**

<details><summary>热力图上的贪吃蛇重做成「随机爬行 + 吃掉格子」</summary>

上一版是一条一列列扫过去的蛇,而且被吃掉的格子在某些情况下不会长回来(数据刷新后会留下一片永久看不见的格子)。现在蛇在格子里随机爬(每一步都真的相邻、覆盖每一个格子、一趟跑完格子全部长回来),观感对齐 Platane/snk 那种「乱走 + 吃掉格子」的效果;系统开了「减少动态效果」时仍然不出现。

</details>

<details><summary>用量数据陈旧超过 5 分钟时给出错误态与重试入口</summary>

以前静默刷新失败会一直保留旧数字,界面上看不出"这是旧数据";现在手上数据超过 5 分钟又取不到新数据时回到错误态(带重试按钮)。

</details>

</details>

<details>
<summary><b>v0.2.405</b>(2026-09-30)· 新增 1 条</summary>

**新增**

<details><summary>首页热力图加了贪吃蛇动画</summary>

一条蛇沿着日历热力图一格一格爬过去,爬过的格子会被「吃掉」留下痕迹,爬到末尾自动从头再来(一直循环)。它只是盖在图上的一层动画,不改任何数字、不影响鼠标查看某一天;系统开了「减少动态效果」时自动不出现。

</details>

</details>

<details>
<summary><b>v0.2.404</b>(2026-09-30)· 修复 1 条</summary>

**修复**

<details><summary>首页的招呼语与图标没有水平居中</summary>

用量块自己是居中的,但块里的图标与那句「下午好,开发者」贴着左边;现在二者都在块内居中(分屏首页维持原样)。

</details>

</details>

<details>
<summary><b>v0.2.403</b>(2026-09-30)· 优化 1 条</summary>

**优化**

<details><summary>首页用量块顶行去掉「用量总览」四个字</summary>

左边那组「总览 | 模型」分页控件本身就说清了这是什么,标题是多余的;现在顶行是「总览 | 模型」在左、「全部 / 30 天 / 7 天」在右。

</details>

</details>

<details>
<summary><b>v0.2.402</b>(2026-09-30)· 修复 2 条</summary>

**修复**

<details><summary>AI 读图、工具返回图片时聊天里看不到图</summary>

内置 `Read` 工具的卡片(以及其它工具的通用卡)以前只渲染文本 —— 读一张图时卡片只显示「1 行」、图完全不出现,只能去文件浏览器看;现在这些卡片也会直接显示图片,点一下可放大(与「电脑操控截图」那张卡同一套)。

</details>

<details><summary>图片以 base64 文本回来时,聊天里只看到一大串编码</summary>

部分工具/中转把图片塞在文本里(`data:image/png;base64,…` 或 `{"type":"image","file":{"base64":…}}`,甚至双层转义),现在会被认出来渲染成图片、编码不再当正文显示;**不含图片载荷的文本一字不改**。

</details>

</details>

<details>
<summary><b>v0.2.401</b>(2026-09-29)· 新增 2 条 · 优化 2 条 · 修复 4 条</summary>

**新增**

<details><summary>首页用量总览加了「总览 | 模型」分页</summary>

「模型」分页是一张按天的堆叠柱状图(每天一柱、按模型堆叠,同一色相深浅区分),下面列出每个模型的输入 / 输出 token、占比与金额;鼠标停在柱子上看当天各模型的用量明细(手机上点一下)。

</details>

<details><summary>首页用量总览加了「全部 / 30 天 / 7 天」范围切换</summary>

换范围会重算用量数字与模型列表里的 in / out / 占比,按天的热力图与模型柱状图的跨度不变(与命令行工具 `/stats` 面板的行为一致);选中的分页与范围会记住,下次打开还是那一个。

</details>

**优化**

<details><summary>招呼语挪到用量数字上方</summary>

新建会话首页的问候语以前顶在页面上沿、中间空一大块,现在和用量块连成一个整体垂直居中,输入框仍贴底。

</details>

<details><summary>窄视口顶行可以换行</summary>

「用量总览 + 总览/模型 + 全部/30 天/7 天」这行在 320px 宽、120% 缩放下不再可能把页面撑出横向滚动(放不下就换行)。

</details>

**修复**

<details><summary>模型分页的柱段与图例色块在部分构建下分不出深浅</summary>

柱子色带原来靠构建期才生成的工具类,换一种构建或环境可能一个都不生成(各段颜色退成同一种);现在改成内联不透明度,五个档位在任何环境下都分得开。

</details>

<details><summary>模型分页的浮层在界面缩放下与柱子错位</summary>

界面缩放不是 100%(默认就是 120%)时,浮层会偏出几十像素;现在按同一坐标系量算并优先居中 —— 能居中的柱子偏差 ≤2px,贴边的柱子宁可偏心也不越出图表(越出会被裁掉),浮层尺寸或窗口宽度变化时会自动重新定位。

</details>

<details><summary>从旧版本升级的短暂窗口里,模型分页会把「当天总量」记到某个模型名下</summary>

旧缓存回放时响应里没有按天的模型明细,以前拿历史第一名的模型名顶上,看起来像那个模型的用量;现在标成「合计（无模型明细）」,不会再被读成某个模型的数据。

</details>

<details><summary>缓存写盘失败不再完全静默</summary>

写缓存被占住(Windows 上常见)时,server.log 会留一行错误码与路径,不再出现「每次启动都重新统计一遍」却查不到原因的情况。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.400">v0.2.400</a></b>(2026-09-29)· 新增 1 条 · 优化 3 条 · 修复 1 条</summary>

**新增**

<details><summary>首页用量总览与日历热力图</summary>

非分屏的新建会话首页显示会话数、消息数、总 token、活跃天数、连续天数、高峰时段、常用模型等卡片和按天的日历热力图,鼠标停在格子上显示日期与当天 token 数(手机上点击);数据由应用自己扫描本地会话文件算出,不依赖命令行工具的统计缓存;分屏首页维持原样。

</details>

**优化**

<details><summary>用量按本地日期切日</summary>

用量面板与首页的每日数字改按运行机器的本地日期归属(以前按世界时切,早上 8 点前的用量会记到前一天);升级后首次打开先显示旧数据并标「统计中,数据可能略旧」,后台算完自动刷新。

</details>

<details><summary>后台重算加冷却</summary>

会话文件变化触发的全量重算之间至少间隔 30 秒(可用 CGUI_USAGE_RECOMPUTE_COOLDOWN_MS 调整,填 0 关闭),连续写入时不再反复全量扫描。

</details>

<details><summary>单屏首页布局</summary>

招呼语在上、用量图居中、输入框贴底;首页的斜杠命令菜单和 @ 引用面板改为向上弹出,不再被窗格边缘裁掉。

</details>

**修复**

<details><summary>统计不再受特殊模型名影响</summary>

会话记录里模型名或项目目录名是 `__proto__` 这类特殊字符串时,以前会污染后端进程内所有对象的原型,现在按普通键处理。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.399">v0.2.399</a></b>(2026-09-21)· 修复 4 条</summary>

**修复**

<details><summary>配置备份文件名独占落盘</summary>

损坏配置的备份改用硬链接独占命名,同名时顺延而不是覆盖,堵住跨进程同一毫秒撞名时静默覆盖上一份备份的口子;不支持硬链接的文件系统回落原逻辑。

</details>

<details><summary>发消息不再等回滚点清理</summary>

以前每发一条消息,都要先把这个会话所有回滚点逐个精确算一遍占用才肯放行,历史越长等得越久(实测 1 条快照的会话 60 毫秒、25 条的 246 毫秒)。现在响应里只做摘除记录这种毫秒级的事,真正费时的腾空间挪到后台并节流(默认 30 秒,可用 CGUI_CHECKPOINT_REPACK_DEBOUNCE_MS 调整);同一会话改完后是 37 毫秒对 44 毫秒。列表条数、天数上限、总占用上限的表现都和以前一样,主动删除仍然立刻释放空间。

</details>

<details><summary>启动清扫不会再和拍快照打架</summary>

程序启动后的回滚点清扫,正好扫到你在用的那个会话时,可能让新快照创建失败、列表和实际对不上,极端情况下损坏该会话的回滚点仓库。现在拍快照、回滚、删除、清扫、后台回收共用一把会话锁,拍快照会等锁而不是失败;刚写入的数据另有一道 2 分钟保护不被误删。

</details>

<details><summary>开头带 BOM 的配置文件不再被当成损坏</summary>

Windows 记事本和 PowerShell 保存文件时默认会在开头写 3 个不可见字节(BOM),以前这会让完全正确的 provider、模型、生图配置被判定为损坏——读成空、锁住写入,提示还建议你删掉它。现在解析前会剥掉 BOM 正常读取,写回也不带 BOM;真正损坏时的提示改为提醒你文件开头可能有 BOM 或不可见字符,请用能显示 BOM 的编辑器检查。

</details>

</details>

<details>
<summary><b>v0.2.398</b>(2026-09-21)· 修复 3 条</summary>

**修复**

<details><summary>配置文件损坏时不再被覆盖</summary>

custom-providers.json、provider-models.json、active-provider.json、image-providers.json 任一读不出时,先把原文件备份为「原名.corrupt-时间戳」,所有写操作拒绝并说明原因,不再用空列表覆盖原文件(此前会把自定义 provider 连同密钥静默清空);修好或删掉该文件后无需重启即恢复读写。

</details>

<details><summary>Provider 列表里能看到配置警告</summary>

配置文件读不出、或 cc-switch 数据库读取出错时,切换浮层、管理页、手机页显示一行警告(哪个文件、备份在哪、怎么处理);写操作被拒时把原因显示出来,不再静默吞掉。

</details>

<details><summary>删除自定义 provider 前先确认</summary>

避免误点即删。

</details>

</details>

<details>
<summary><b>v0.2.397</b>(2026-09-21)· 修复 4 条</summary>

**修复**

<details><summary>模型勾选弹窗:已选的可以取消</summary>

已在列表里的模型显示为"已勾选、可点击取消",不再灰置;确认后以弹窗里的勾选结果为准,勾掉的从列表移除,手填的模型 id 保留;一个都不勾时不能确认。

</details>

<details><summary>模型页「拉取最新」对所有 provider 都弹勾选窗</summary>

官方、导入、自定义三类都弹出勾选窗;勾选后下拉只显示勾选的模型,从未选择过的 provider 仍显示全部;拉取失败或目录为空时不弹窗、给出原因。

</details>

<details><summary>Provider 列表不再"全部消失"</summary>

加载失败时保留上一次的列表并显示错误与「重试」;连续点击不再堆积请求;服务端局部读不到(如 cc-switch 数据库)时降级返回而不是整体报错。

</details>

<details><summary>生图 provider 下拉旁新增「编辑」</summary>

直接编辑当前选中的提供方,不再需要去列表里找。

</details>

</details>

<details>
<summary><b>v0.2.396</b>(2026-09-21)· 修复 6 条</summary>

**修复**

<details><summary>生图:识别更多任务制中转站</summary>

除 APImart 形态外,还认 OpenAI 视频式任务对象、顶层 task_id、自带轮询地址三种返回,自动轮询取图;轮询地址必须与提供方基址同源,否则拒绝并说明,密钥不会发往别的主机。

</details>

<details><summary>生图:基址填错时说人话</summary>

请求打到网站页面(多半缺 /v1)、/v1 写重了,都给出当前请求地址与建议基址;保存提供方时自动去掉误贴的接口尾段;表单里实时显示最终请求地址,并提供一键补 /v1。

</details>

<details><summary>生图:失败记录分层显示</summary>

一句原因 + 建议动作 + 可展开的诊断详情(请求地址、HTTP 状态、上游正文片段、任务号可复制);密钥不会出现在任何字段。

</details>

<details><summary>生图:两处补读</summary>

聊天协议能从 message.images 取图;按 media_type 决定落盘扩展名。

</details>

<details><summary>生图:「清空」收起的预览不再冒回来</summary>

刷新或重开应用后仍保持收起;受理新任务或重新选一张时恢复显示。任务列表缩略图单击改为"选中并恢复预览",放大改用条目上的「放大」按钮。

</details>

<details><summary>技能仓库:根目录放 SKILL.md 的仓库能导入</summary>

技能名取仓库名;仓库里没有技能时明说"没有找到技能",不再误报"此源已全部安装"。

</details>

</details>

<details>
<summary><b>v0.2.395</b>(2026-09-21)· 新增 3 条 · 修复 2 条</summary>

**新增**

<details><summary>「过程块自动折叠」做成设置项,默认不折叠</summary>

设置面板第一页新增开关。关闭(默认)时,已结束回合的思考与工具调用保持展开、留在各段正文之间;开启则沿用此前的行为(回合结束自动收成一行摘要)。正在生成的回合始终展开;手动点某一轮的摘要行只影响那一轮。

</details>

<details><summary>回滚点启动清扫</summary>

服务启动 60 秒后在后台逐个检查所有会话的回滚点,超过条数 / 天数 / 总占用上限的会话按既有规则回收(从最旧开始、保底最新一条),不再需要该会话"下次拍快照"才触发;10 分钟内有活动的会话跳过;没超限的会话只做便宜检查;每次启动只扫一遍,日志留一行汇总。

</details>

- 内置 provider 预设新增 DMXAPI、云雾两家第三方中转(需自备 key)。

**修复**

- 用量页「价格与来源」版块常态只显示按钮与三个折叠项;原先直接铺开的四行说明(范围、抓取时间、各状态计数、原币种条数)收进对应折叠项里,「刷新全部」入口保留在折叠内;按钮不可用时仍在折叠外说明原因。

- 订阅额度区把"命令行工具没登录"与"账户没有订阅额度"分开:未登录时明说未登录并给出 `claude auth login`,不再误报"该账户没有官方订阅额度"。

</details>

<details>
<summary><b>v0.2.394</b>(2026-09-16)· 修复 2 条</summary>

**修复**

<details><summary>回滚点(检查点)不再悄悄吃掉几十 G 磁盘</summary>

以前每轮对话都会把**整个工作目录**复制一份存起来,目录大就是几十 G 一份;现在:
  - 工作目录超过 2 GB 时**先弹窗问你**要不要为它保存回滚点(会告诉你目录多大、保存要占多少磁盘);**回答之前那条消息不会发出去**,所以"保存"下来的快照是本轮动手**之前**的状态;每个会话只问这一次。
  - 单个会话的回滚点总量上限 10 GB、最多 20 条、最长保留 30 天,超出自动回收(从最旧的开始)。
  - **设置里能看见回滚点占了多少**(总量 + 每个会话),可以一键清理,也可以删单个会话或单条回滚点;删除前都会二次确认。
  - **删掉会话时,它的回滚点一并清除**;删除后磁盘空间会真正释放(修了一处"从列表里删了、对象还留在盘上"的问题)。

</details>

<details><summary>只有本机才能放行"超大目录也照存"</summary>

局域网/手机端即使拿到密码也不能把主机磁盘打满。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.393">v0.2.393</a></b>(2026-09-16)· 优化 1 条</summary>

**优化**

<details><summary>内置的 Claude Code 组件升到 0.3.273</summary>

(同步官方 CLI 2.1.273):其中与本应用直接相关的修复包括——子代理被转到后台后,不再丢失它剩余的消息与最终报告;最终回复缺少用量数据时,子代理不再被误报为失败;长会话里 hook 进度与子代理活动的刷新不再重算整段对话。本版没有其他改动。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.392">v0.2.392</a></b>(2026-09-15)· 修复 3 条</summary>

**修复**

<details><summary>点「停止」和按 Esc 立刻有反应</summary>

以前在模型输出密集时，界面每个字都要把整篇内容重新排版一遍，主线程被占满，你按下去的那一下最多要排队 3 秒才被受理、之后处理又要 8 秒（最坏实测 6–11 秒才看到反应）。现在改为每帧最多重排一次，并且已经排好的段落不再重复排版。实测：长会话点停止从 6474 毫秒降到 **51 毫秒**，主线程最长卡顿从 8.3 秒降到 **66 毫秒**。

</details>

<details><summary>点停止后不再长时间显示「运行中」</summary>

现在按下的瞬间按钮就进入「停止中」（不等服务器回话），真正结束才恢复。

</details>

- 会话正在输出时，滚动、点击、切换等操作不再被拖住。

</details>

<details>
<summary><b>v0.2.391</b>(2026-09-15)· 修复 1 条</summary>

**修复**

<details><summary>切走会话再切回来,刚发的那条消息不再消失</summary>

回合进行中切到别的会话、再切回来时,刚发出的消息以前会消失十几秒(等会话进程开始输出后才回来)——因为切走会清掉本地那条消息,而此时它还没写进会话记录。现在切回后本地那份会保留到会话记录里出现为止,并且不会重复显示、也不会串到别的会话。会话进程启动较慢时(装的扩展较多)最容易遇到。

</details>

</details>

<details>
<summary><b>v0.2.390</b>(2026-09-15)· 修复 2 条</summary>

**修复**

<details><summary>电脑操控的截图可以点开放大</summary>

回复进行中和回复完成后,工具卡片里的截图都能点击放大查看,按 Esc 关闭,不会停止正在进行的回复。

</details>

<details><summary>回复完成后截图不再变成一大段编码文字</summary>

以前重新读取会话时,截图被当成文字显示,出现几十万字符的编码并导致界面卡顿;现在显示为图片。只有文字的工具结果也显示为可读文字,不再是 JSON 原文。

</details>

</details>

<details>
<summary><b>v0.2.389</b>(2026-09-15)· 修复 12 条</summary>

**修复**

<details><summary>电脑操控输入的文字不再出现在进程列表里</summary>

往窗口里输入的文字(可能是密码)和窗口标题,以前作为命令行参数传给执行进程,本机其他程序用 `ps` 就能看到明文。现在改由内部通道传递。

</details>

<details><summary>以 `-` 开头的文字可以正常输入</summary>

输入 `--dry-run` 这类文字,或目标窗口标题以 `-` 开头(如终端的 `-zsh`)时,以前会直接报错。

</details>

<details><summary>读不回内容的输入框,长文字完整送达</summary>

以前改走备用投递时,整段文字放进一个键盘事件,只能打出开头一小段;现在逐字投递。备用投递失败或超时时如实报错,不再回"已投递"。

</details>

<details><summary>电脑操控超时的处理</summary>

超时现在报"超时"而不是"投递失败";结束执行进程前先让它松开按住的修饰键和鼠标左键。

</details>

<details><summary>不再向模型交出未授权应用的信息</summary>

窗口列表不再包含未授权前台应用(如密码管理器)的名称和进程号;未授权全屏时,光标位置只给出已授权窗口内的坐标。

</details>

<details><summary>截图目录不再无限增长</summary>

已退出会话留下、超过 24 小时的截图会被清理。

</details>

<details><summary>终端打开超时后不再遗留后台进程</summary>

超时后才启动成功的终端会被关闭,不占用终端名额。

</details>

<details><summary>价格缓存与用量说明不会因中途退出被清空</summary>

写入改为整份替换。

</details>

<details><summary>价格刷新失败后可以立即重试</summary>

以前失败后 24 小时内再点「刷新价格」不会重新抓取。

</details>

<details><summary>同一会话的两个历史操作同时提交时,只有一个生效</summary>

另一个提示冲突,不再两边都显示成功。

</details>

<details><summary>一天内发送满 512 条后仍可继续发送</summary>

以前之后的发送都会被拒绝,直到最早的记录满 24 小时。

</details>

<details><summary>会话进程启动即崩溃时显示真实原因</summary>

以前误报为"15 秒内未完成初始化,请勿据此重发"。

</details>

</details>

<details>
<summary><b>v0.2.388</b>(2026-09-14)· 修复 3 条</summary>

**修复**

<details><summary>切换 provider 后，用量页的「范围」行跟着变了</summary>

以前它只在打开面板那一刻读一次——你在顶栏切了 provider，卡片还显示着旧的那家（真正刷新的对象是对的，是**旁边的说明在骗人**）。现在跟着变。

</details>

<details><summary>deepseek 发图不再被静默丢弃</summary>

官方从 DeepSeek-V4.1-Flash 起把看图能力并进了 Flash 系，**模型名里不再带 "vision"**，而界面判断"这个模型能不能收图"用的是一张按名字模式匹配的表 —— 于是 `deepseek-flash` 被误判成"不支持视觉"，图片被换成一句占位文字丢掉，你只会看到模型说"我看不见图"。现在 Flash 系（含旧名 `deepseek-v4-flash`）按支持处理；`deepseek-v4-pro` 仍按不支持（官方明写它不看图）。

</details>

<details><summary>使用指引里「进程管理」那一步修好了</summary>

上一版把进程按钮收进设置之后，指引里那一步的锚点失效了（不报错，但会闪一下然后跳过）。现在这一步去掉，「通用设置」那一步里写明了新位置和快捷键。

</details>

</details>

<details>
<summary><b>v0.2.387</b>(2026-09-14)· 修复 1 条</summary>

**修复**

<details><summary>界面字体调大后，「窗内检索」不再冲过头</summary>

搜索一条在视野外的命中、点「下一个」时，落点以前会**按界面缩放倍数偏**——字体调到「大」（1.2×）时命中被推到视野**上方**，调到「超大」（1.45×）时**整个飞出视野**（等于"搜到了但看不见"）。现在统一按布局单位计算，三种缩放下落点一致（实测 0.334 / 0.336 / 0.336，正确值是 0.333）。

</details>

</details>

<details>
<summary><b>v0.2.386</b>(2026-09-13)· 优化 1 条 · 修复 2 条</summary>

**优化**

<details><summary>「刷新价格」默认只刷你当前在用的那一家</summary>

以前点一次会向 17 个地址发请求（43 家里有采集器的那些）；现在默认只刷当前 provider（**1 个请求**），想看别家可以点旁边的「刷新全部 43 家」。当前 provider 没有对应的官方价目来源时，按钮会禁用并写明原因。
  - 顺带说明一件容易误会的事：**刷新价格打的是各家官网的公开说明页，不带你的密钥、也不消耗任何 API 额度** —— 它快只是因为它少打 16 个请求。

</details>

**修复**

<details><summary>条带摘要里不再露出 markdown 记号</summary>

摘要行是纯文本（正文是渲染过的），以前会原样显示 `**加粗**` 这样的符号。现在**成对的记号会被剥掉**（`**粗**` → `粗`、`` `代码` `` → `代码`），**零散的一个不碰**（`foo_bar_baz`、`2*3*4`、`x**2 + y**2` 都保持原样）。

</details>

<details><summary>摘要尾句不再和正文重复</summary>

以前"回合还在跑、以工具调用结尾"时，摘要会摘正文的一句话，和紧跟着的正文一字不差。现在**只用思考当尾句**；没有思考就不显示尾句。

</details>

</details>

<details>
<summary><b>v0.2.385</b>(2026-09-13)· 修复 2 条</summary>

**修复**

<details><summary>刷新页面后，正在跑的工作流不再丢进度</summary>

以前刷新或重开应用后，那条工作流卡片会停在「此运行未提供进度信息」——因为记录只在"工作流刚启动"那一刻创建，刷新时那一刻早就过去了，后来的进度只往**已存在**的记录上贴，没人建就什么都没有；重连回放也补不回来。现在**新的进度一到就把记录接回来**（按正确的会话归属建，且不编造启动时间，所以不会显示一个假的耗时）。工作流跑完照常定格。

</details>

<details><summary>同一个脚本续跑时，不再显示上一轮的数据</summary>

卡片缓存的键以前只有"运行 id"，而续跑会**覆写同名文件**，于是缓存永远命中最开始那一轮——连"已被取代"的提示都会写反。现在按"运行 id + 任务 id"区分，并加了上限（最多留 32 份，超了淘汰最久没用的）。

</details>

</details>

<details>
<summary><b>v0.2.384</b>(2026-09-13)· 更正 1 条 · 修复 1 条</summary>

**更正**

<details><summary>更正一条旧说明（0.2.379 的 computer use 那条）</summary>

那条里说「后台点击/输入只作用于你显式授权并指定的那个窗口」，还说「没有单独勾选『允许主屏全部可见内容』时，截屏会明确拒绝」——这套**按应用授权 + 主屏范围授权的界面目前还没有做出来**，当时是把设计意图当成已有功能写了。现在要用 computer use，授权只能通过接口完成：`POST /api/computer-use/grants`（`{"bundleId":"…","granted":true}` 授权某个应用，`{"screenScope":true}` 允许主屏截图），未授权的行为与那条描述一致。功能本身（后台点击不抢前台、未授权时截屏拒绝、撤销立即生效）没有变化，缺的是界面入口，特此更正。

</details>

**修复**

<details><summary>上一版给「往上滚读历史时视图被顶跑」加的补偿，在 Windows 上会帮倒忙</summary>

自带滚动锚定的浏览器（Windows 用的引擎就是）会**先自己补一遍**，我们的补偿紧接着又补一遍 → 多滚整整一段（实测漂移 300 像素）。现在改成按"变化前的基准"算目标位置，两种浏览器下都收敛（实测 0 像素）。**macOS 用户看不到区别**，这是为 Windows 修的一处。

</details>

</details>

<details>
<summary><b>v0.2.383</b>(2026-09-13)· 新增 2 条 · 优化 1 条</summary>

**新增**

<details><summary>一轮问答的过程收成一条条带</summary>

以前思考、工具调用、子代理这些过程块一条条竖排，一轮里调了几次工具就能占好几屏，把回复正文挤出视野。现在**整轮的过程收成一条可展开的条带**，正文直接就在眼前；想看过程点一下条带就展开，里面每一条的样子跟原来一样、各自还能单独展开。**回答出错、或被你手动中断时，条带保持展开**——不会把出问题的现场折起来。

</details>

<details><summary>后台任务的通知改成居中横幅</summary>

以前它靠左铺开、内容长的时候占掉半屏。现在跟「技能调用」那种横幅一样居中，**默认收起成一行**（仍然看得出是运行中还是已完成），要看详情点一下展开。

</details>

**优化**

<details><summary>拖窗口宽窄、开分屏不再卡了</summary>

这是本次最主要的一项。查下来卡的原因跟计算无关——是**页面上的元素太多**（一个几千条消息的会话有 2 万多个元素），每次改窗口宽度浏览器都要把所有这些元素重新算一遍排版。现在**只保留最近 30 轮在页面上**（往上滚动会自动补回更早的），实测拖窗口每格从 **194 毫秒降到 16 毫秒**。滚动条、吸底、进度条跳转这些行为**跟以前完全一样**（没有用估算高度糊弄）。

</details>

</details>

<details>
<summary><b>v0.2.382</b>(2026-09-13)· 修复 7 条 · 新增 1 条 · 优化 4 条</summary>

**修复**

<details><summary>内置终端不再是一块白纸</summary>

以前不管什么主题，终端都是白底黑字、跟应用整体色调打架。现在**跟着当前主题走**，切换主题时**已经开着的终端当场就变**、不用重开；`ls -G`、`git status` 这类彩色输出也做了适配，深浅两种主题下都看得清；字体跟代码块对齐。

</details>

<details><summary>打开应用、点开项目要等很久</summary>

查下来是**每次都在把会话文件的全文从头读到尾**（最大的项目一次要读几百 MB，3 GB 级的超大目录一次要读到十秒级）。现在改为只读文件头尾的摘要并缓存，**项目列表从数百毫秒降到几十毫秒、大项目的会话列表从秒级降到百毫秒级**。第一次打开一个从没缓存过的项目仍要扫一次，之后就快了。

</details>

<details><summary>排队的长消息把输入框顶飞</summary>

连续发消息时，排队条里的长消息会整段铺开（60 行的消息能撑到 650 像素高）。现在**永远只占一行**，超出用省略号截断，鼠标悬停仍能看到全文。

</details>

<details><summary>点「终端」时设置坞的按钮也跟着变成终端</summary>

那个按钮本来只该显示坞里的内容，而终端并不在坞里。现在终端开着时它保持「设置」的样子。

</details>

<details><summary>生图面板清空后，切走再切回来内容又冒出来</summary>

清空只清了眼前这份，切走时面板被卸载、回来时又自动选中了最近一张完成图。现在清空就是清空，切走切回不会复现。

</details>

<details><summary>「查看备份」点下去整个界面卡死</summary>

那个按钮会把**整份 16 MB 的会话原文**塞进页面渲染，实测卡 **38 秒**完全没响应。现在不再在应用内打开原文，改成**「在访达中显示」**，直接帮你定位到那个备份文件（响应 0.13 秒）。

</details>

<details><summary>队列里的「⚡ 并入」灰着却不说为什么</summary>

当队首那条正处于「已送进本轮、等模型读到」的状态时，它后面所有消息的并入按钮都会置灰——而那条在队列里**根本不显示**，悬停提示还写着"把队列里的下一条消息并入当前回合"（说能点、按钮是灰的）。现在那条会如实显示出来并带一个秒表，按钮灰着时提示也会说清真实原因。

</details>

**新增**

<details><summary>子代理的花费在它跑完的当下就显示</summary>

以前要等整个回合结束、界面重读一次会话记录才看得到（长回合可能十几分钟都看不到）。现在子代理一结束就立刻显示。

</details>

**优化**

<details><summary>订阅额度（官方）只在对的地方显示</summary>

它是 Claude 官方订阅（Pro/Max）的用量上限，走 API Key 的档位和第三方 provider 都用不上。现在只在官方订阅下显示；走 API Key 时保留卡片并说明情况；第三方 provider 整块不渲染（那一档看的是账户余额，是另一个接口）。**服务端只要真的取到了额度数据，一律照常显示**，不会因为身份判断失误把真额度藏起来。

</details>

<details><summary>轮末的金额不再被来源文字撑到换行</summary>

价格来源（官方价 / 分时段 / 估算…）收进金额的悬停提示，鼠标停上去才看；面板窄时不会再因为一长串来源文字折行。

</details>

<details><summary>轮末的 token 明细不再那么技术化</summary>

「实际输入」这个名字容易让人以为自己的上下文有六万多 token（它其实是**这一轮所有 API 调用的输入量之和**——一轮里每调一次工具都要重读一遍上下文），已改名为「本轮累计读取」并收进悬停；行内只留 输入 / 输出 / 花费 三项。「整轮命中率」的名字和数值**一个字没改**，只是移到了悬停里。

</details>

<details><summary>「刷新价格」的逐家结果默认折叠</summary>

以前 43 家逐条铺开会很长，现在默认收起、需要时点开。

</details>

</details>

<details>
<summary><b>v0.2.381</b>(2026-09-12)· 修复 1 条</summary>

**修复**

<details><summary>「并入」被误判为失败，把整条队列卡住</summary>

模型正在回答时插一句话（并入），界面有时会弹出「并入结果无法确认，已暂停后续队列」，还给出「取回为新消息 / 保留不发」两个选择。查下来这是**误判**——并入其实**已经成功写进了会话记录**，只是它落盘要等下一次工具执行完（实测等待从 3 秒到 148 秒不等），而界面的确认环节只等固定 20 秒，超时就判失败，且判定后不会自动回头。现在改成：**只要这一轮还在跑就一直等下去**，只有这一轮彻底结束后内容仍然找不到，才判失败。**真的失败时照样会拦住队列，不会漏**。
  - 两种触发场景都已修：并入进行中时「重载页面」、以及「切到别的会话再切回来」。

</details>

</details>

<details>
<summary><b>v0.2.380</b>(2026-09-12)· 修复 6 条 · 新增 3 条 · 优化 1 条</summary>

**修复**

<details><summary>DeepSeek 的花费按真实时段计算</summary>

官方 2026-08-17 起实行峰谷价（工作日 9–12 点与 14–18 点为高峰，其余时段与周末全天半价）。以前一律按一个固定价算，你填的又是高峰价，于是**夜间与周末跑的量被显示成两倍**。现在按每条记录自己的时间判高峰/空闲，逐条各算各的。

</details>

<details><summary>Claude 的缓存写入按两档分别计价</summary>

官方对"存 5 分钟"收输入价的 1.25 倍、"存 1 小时"收 2 倍。以前把 1 小时档也按 1.25 倍算，**这部分金额一直显示偏低**（你的记录里绝大多数走的是 1 小时档）。现在分开算。

</details>

<details><summary>`glm-5.3-flash` 按官方价计价</summary>

它以前被当成同族的 `glm-5` 算，输入价虚高 5 倍、输出价虚高 6 倍。现在按智谱官方价（输入 0.8 / 输出 2.8 / 缓存命中 0.23 元每百万）。

</details>

<details><summary>官方价目命不中</summary>

官方页写的模型名与本地 id 常有大小写差异（如 `GLM-5.3-Flash` 对 `glm-5.3-flash`），逐字比较永远对不上，会静默退回旧价。现在按统一口径比对，能命中官方价。

</details>

<details><summary>只填了部分单价时不再猜</summary>

手填单价只填了输入/输出、没填缓存价时，以前会用"输入价 × 0.1 / × 1.25"补一个数出来。现在未填的项按"未知"处理、如实标注，不显示一个猜出来的金额。

</details>

<details><summary>`gpt-5.6` 系列价格更新</summary>

，并对超过 272K 输入的长请求按官方的长上下文档计费。

</details>

**新增**

<details><summary>子代理的花费显示在它自己的位置上</summary>

以前子代理花了多少完全看不到。现在前台子代理在对话卡片和监控面板两处都显示；后台运行的子代理只在监控面板显示；工作流（workflow）卡片显示它内部所有子代理的合计、面板里逐条列出。按每个子代理自己用的模型与调用时间计价。读不到用量或算不出价的，显示「未能计价」而不是显示 0。

</details>

<details><summary>填的 baseURL 撞上官方预设时会提示你</summary>

如果地址正好是某个官方入口（换哪种协议都算），保存时会问你要不要切到那个预设——走预设才能自动带上正确的计价规则与额度接口。不点确认不会改动你的配置。

</details>

<details><summary>OpenAI 的额度改走本机 codex 通道</summary>

额度面板能读 OpenAI 的余量了（需本机装有 codex）。

</details>

**优化**

<details><summary>读不到额度的 provider 如实说明</summary>

区分"这家本来就没有额度接口"与"有接口但本期还没接入"，都提示去官网查看，不显示假数字。

</details>

</details>

<details>
<summary><b>v0.2.379</b>(2026-09-11)· 修复 7 条 · 新增 1 条 · 优化 2 条</summary>

**修复**

<details><summary>切会话/切窗格时另一个会话的内容串进来（用户实报"串台"）</summary>

现在每个窗格有自己的身份（会话/draft + 本轮代际 + 运行 id），一个会话迟到的正文、模型、运行状态再也不会写进你正在看的另一个会话；关掉一个窗格只是停止显示，它后台的 CLI 照常跑完并把结果落进历史；切回来能看到自己的后台运行，查不到就明说"暂无可恢复运行"，不会拿别的会话顶替。

</details>

<details><summary>断线恢复后刚发出的消息会消失</summary>

真断线（不是切走）恢复时，那条消息原先会从列表里消失十几秒（要等回合结束才回来）。现在按会话记录就地换成真实 id，全程都在、不会变成两条。

</details>

<details><summary>轮末的花费与「整轮命中率」只算了最后一次调用</summary>

一轮里模型多次调用（带工具、带思考）时，以前显示的是**最后一次**那笔的用量与花费，于是钱看着明显偏少、命中率看着明显偏低（尤其第三方 provider）。现在改为整轮累计口径。

</details>

<details><summary>任务清单点「隐藏」之后会自己弹回来</summary>

列表内容一有更新（勾选、加任务）卡片就重新出现。现在隐藏就是隐藏，只有你自己点「显示任务清单」才回来；隐藏状态按会话记，换会话不受影响。

</details>

<details><summary>并入的消息</summary>

附件以前显示成一串文件路径，现在和普通消息一样出缩略图/文件卡并可以点开；并入的消息也能回退了（以前只对普通消息有效）。

</details>

<details><summary>侧栏项目列表会冒出临时目录</summary>

会话里跑过的临时/内部工作目录（`.scratch/…`、`.claude/worktrees/…` 这类）会像你自己的项目一样列出来。现在这类目录按 worktree 看待、默认不显示（打开「显示 worktree」可见），你自己的项目一个不受影响。

</details>

<details><summary>历史操作（裁剪 / 去掉思考 / 压缩）会直接改会话</summary>

现在先给预览（不写任何东西），确认后才提交，并且可以查看这次操作的备份；用不上的操作会被明确拒绝，不再悄悄改写。

</details>

**新增**

<details><summary>官方价格与用量展示</summary>

价格区从 43 个预设各自的官方来源取价（分时/分档、多币种、缓存读写分别列），能展开看到来源链接、抓取时间、适用条件与过期/估算/缺项；「刷新价格」逐家显示成功/部分成功/失败，取不到的源如实标未映射或来源不可用，不会编一个价出来。用量上，"最近 API 命中率 / 整轮命中率 / 会话累计命中率"三处各自标注口径，分母为 0 显示「—」。

</details>

**优化**

<details><summary>电脑操控（computer use）不再误伤你的桌面</summary>

后台点击/输入只作用于你显式授权并指定的那个窗口，失败时不会"退而求其次"去点你前台的应用；没有单独勾选"允许主屏全部可见内容"时，截屏会明确拒绝而不是把整块屏幕交出去；后台的 `cmd+a` 也能真正生效了。

</details>

<details><summary>官方额度查询</summary>

额度卡片在非官方通道下不再装作有数据，写明"额度暂不可用"并给出在官方 CLI 查看的入口；查询不再自读订阅凭证、不冒充 CLI。

</details>

</details>

<details>
<summary><b>v0.2.378</b>(2026-09-07)· 优化 1 条</summary>

**优化**

- 设置 → 通用 里的按钮文字由「查看更新说明」改为「更新说明」。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.377">v0.2.377</a></b>(2026-09-07)· 新增 3 条 · 修复 3 条 · 优化 1 条</summary>

**新增**

<details><summary>工作流(Workflow)在界面上按阶段显示</summary>

让模型用一个脚本编排几十个助手并行/流水线干活时,以前界面上只有一张干巴巴的"工作流"卡片,看不到里面在跑什么。现在发起工作流的那条消息下方、以及监控面板里,都会展开分阶段的视图:每个阶段一组,组里逐行列出助手的名字、状态(排队/在跑/完成/失败/已停止)、最近用的工具、耗时与 token 用量;点一行可以看这个助手的完整对话。助手多时每阶段只先显示一部分,点「显示全部」展开;阶段可折叠,你折起来的阶段不会被十秒一次的进度刷新重新弹开。工作流跑完后视图定格,并显示返回结果与报错原文。

</details>

<details><summary>打开以前的会话也能回看当时的工作流</summary>

阶段、助手、成败与结果从本机保存的运行记录重建,状态是终态,不会出现假的"还在跑"转圈。旧版本 claude 跑的、没有留下记录的工作流,退化成原来的简单列表,不报错也不空白。

</details>

<details><summary>「停止整个工作流」按钮</summary>

工作流在跑时卡片右上角出现,点了会中止其中正在运行的助手,已完成的结果保留。工作流内部的单个助手在协议上无法单独停止,所以界面不给它按钮,并在卡片底部写明原因,避免以为按钮丢了。

</details>

**修复**

<details><summary>按停止不再连带杀掉后台还在跑的助手</summary>

升级 Agent SDK(0.3.191 → 0.3.261)并声明按任务停止的开关。以前主对话按一次停止,跨回合还在后台跑的子代理和工作流会被一起杀掉;现在停止只停当前这一轮,后台任务继续跑,要停它们用各自卡片上的停止按钮。

</details>

<details><summary>手机上新建会话页排版溢出</summary>

项目文件夹名会顶出输入框边界,发送按钮在字体调大时显示不全、还和项目名重叠。现在发送键改成纯图标圆键(不再是被压扁的文字),项目名可压缩并省略中间,工具条一行放不下时自动换行。320–430px 五档宽度实测无溢出、无重叠。

</details>

<details><summary>模型生成的流程图节点文字被裁掉一截</summary>

根因是界面缩放。mermaid 判断标签要不要折行的依据是"量到的宽度正好等于设定的最大宽度",而界面缩放会把量到的宽度整体放大(120% 时量到 240 而不是 200),等式永远不成立,长标签就停在不折行状态、超出部分被节点框裁掉。现在离屏测量时就地把缩放抵消回原始比例。真机复现:同一张 12 节点的图,改前 8 个节点的文字被裁,改后 0 个。代码预览里的 mermaid 图同一处修复。

</details>

**优化**

<details><summary>历史会话里工作流卡片的细节</summary>

助手行支持键盘 Enter/空格打开;在监控面板里不可点的行不再显示成可点;停止落空时按真实原因分别提示,网络出错不再误报"回合已结束";读取运行记录失败后允许重试,不再一次失败就永久显示"无进度信息";已结束的助手不再显示随时间增长的假耗时。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.376">v0.2.376</a></b>(2026-09-06)· 修复 5 条</summary>

**修复**

<details><summary>Windows 上后台代理的提示词长度限制误伤官方安装器版本</summary>

此前 Windows 上一律按 7000 字符拒绝派发,而只有用 npm 安装的 `claude.cmd` 才经 cmd.exe 传参、受 8191 字符上限约束,官方安装器的 `claude.exe` 直接启动不受此限。现改为只对经 cmd.exe 的安装方式生效,且按引号展开后的真实命令行长度判断(含大量双引号的提示词此前会漏放);超限时报错给出实际长度,且不再留下未使用的授权 hook 配置文件。

</details>

<details><summary>启动瞬间发送首条消息可能让「缓存优化」的快照参数整个运行期失效</summary>

应用启动时会检查 claude 命令行支持哪些参数;若该检查恰好在启动窗口内超时(Windows 首次运行常见),此前超时结论会被当成永久结果,后台预热也不再覆盖它。现将「探到正文」「探测失败」「正在探测」分开记录:同步检查失败不再阻止后台预热覆盖;预热失败 60 秒后允许重试;失败期间不再重复同步探测,界面不卡顿。

</details>

<details><summary>官方账号下把「自动压缩窗口」设得大于模型真实容量时,上下文百分比整轮偏小</summary>

此前显式设置值在会话开始时直接当分母,回合结束才按 claude code 实际容量取小,表现为开头跌到五分之一、结尾跳回;被停止或出错的回合不会自愈,压缩提示与 80% 告警被压住。现三处分母来源统一经同一仲裁函数并记录原始输入,事件任意顺序到达都按 min(显式值, 实际容量) 计算;分母来源说明相应显示「按 CLI 实际窗口取小」。

</details>

<details><summary>Windows 上经 cmd.exe 派发的后台任务若含换行会被截断</summary>

用 npm 安装的 `claude.cmd` 经 cmd.exe 传参时,提示词里的换行会让 cmd.exe 在该处截断整条命令(后半段丢失,甚至被当作第二条命令)。界面输入框本身是单行,只有直接调用接口才会碰到;现服务端对这种安装方式直接拒绝含换行的提示词并说明改法,不改写用户原文;官方安装器与 macOS 不受影响。

</details>

<details><summary>Windows 设置→更新 版本卡片在窄面板下排版错乱</summary>

(0.2.375 后修复,未单独发版):行允许换行、左列保留最小宽度,「当前版本」不再逐字竖排、按钮不再盖住版本号。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.375">v0.2.375</a></b>(2026-09-03)· 修复 1 条 · 优化 1 条</summary>

**修复**

<details><summary>Windows 上添加 paper-search 等命令参数含 `&lt;` 的 MCP 报 "The system cannot find the file specified." 且无任何提示</summary>

用 npm 安装的 claude 是 `claude.cmd` 批处理壳,应用经 `cmd.exe /c` 调用它执行 `claude mcp add` 时,`mcp<2` 这类参数未加引号,`<2` 被 cmd.exe 当成"从文件 2 读取输入",文件不存在即报错,claude 本身没有执行(用官方原生安装器的 claude.exe 不受影响,故表现为"有时会报错")。现在所有经 cmd.exe 调用 claude.cmd 的位置(添加 / 编辑 MCP、标题生成、版本与能力探测)统一改为逐参数加引号的写法,`<`、`>`、`|`、`&`、`^` 等字符原样传给 claude。0.2.374 只修了应用自行探测 MCP 那一条路径。参数以反斜杠结尾(如 `ROOT=D:\data\`、盘根 `D:\`)或反斜杠紧邻引号(如 `{\"k\":\"v\"}`)时按 Windows 命令行规则把这些反斜杠翻倍,后续参数不再被并进同一个字符串。

</details>

**优化**

<details><summary>README 新增「更新记录」</summary>

全部版本默认折叠,点击展开;已公开发布的版本号可点进对应 GitHub Release。发版时 GitHub Release 正文自动带上该版本的更新记录。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.374">v0.2.374</a></b>(2026-09-03)· 优化 1 条 · 修复 6 条</summary>

**优化**

<details><summary>设置里的两个缓存开关合并成一个「缓存优化」</summary>

原「缓存优化」(把工作目录、auto-memory、git 状态等每轮变化的动态段移出系统提示、改注入首条用户消息)经真机 A/B 证实单独开无效 —— DeepSeek 官方端点、每轮冷启动且轮次之间改动 git 状态的条件下,第 2 轮命中率:都不开 0.0%,只开静态系统提示快照 99.0%,只开旧「缓存优化」0.0%,两者同开 99.0%(第 3 轮四种组合均为 99.4–99.6%,无差别)。动态段挪进首条用户消息后,冷启动重算使这条消息本身逐轮变化,其后的内容照样全部未命中,故该开关既无收益又多占一项常驻进程复用键。现移除该开关及其接线,原「静态系统提示快照」条目更名为「缓存优化」并保留全部行为(三态自动/开/关、静态快照 + 关闭 ToolSearch + MCP 阻塞连接、实际值显示与 CLI 支持提示)。旧客户端或旧偏好里残留的该字段一律忽略,不影响使用。

</details>

**修复**

<details><summary>上下文徽章分母不再被 claude code 自报的 200k 覆盖</summary>

第三方 provider 手填或按模型联动得到的窗口(如 1M)此前在第一轮结束后被 CLI 模型表里的默认 200k 顶掉(CLI 实际压缩线按联动值走,只是显示错);现在 GUI 侧窗口优先,用户显式设置的压缩窗口在官方模型上取与 CLI 自报的较小值,徽章弹层显示分母来源(手填 / 实抓 / 规则表 / 联动 / CLI 自报 / [1m])。

</details>

<details><summary>Windows 上用 npm 安装的 claude 未被识别,导致缓存命中忽高忽低</summary>

npm 装出来的 `claude.cmd` 是批处理壳,此前应用认不出真正的可执行文件,聊天改走 SDK 自带的旧版 claude(2.1.191,不支持静态系统提示快照),每次冷启动那一轮命中率 0.5% 左右、进程复用的轮次 70–90%;设置里的「缓存优化」也一直提示"当前经 SDK 自带的 claude 运行"。现在从壳所在目录解析到 `node_modules\@anthropic-ai\claude-code\bin\claude.exe`(校验为 Windows 可执行文件)并直接以它运行;解析不到(scoop / pnpm 安装)时行为与之前相同,设置面板改为给出该 exe 的预期路径与重装 / 改用官方原生安装器的指引。启动日志记录实际使用的 claude 路径与版本。

</details>

<details><summary>Windows 添加 MCP 报 "The system cannot find the file specified"</summary>

MCP 命令(`uvx` / `npx` / `python` 等)只在应用启动时的 PATH 快照里查找,装在 `%USERPROFILE%\.local\bin`、`%APPDATA%\npm`、Python `Scripts` 等常见目录但未进 PATH 的命令找不到。现按注册表里当前 PATH 与这些常见目录逐个查找(同目录内 .exe 优先于 .cmd/.bat,大小写不敏感),仍找不到时报错改为写明命令名并提示改用绝对路径,MCP 表单保存后同时显示该提示。

</details>

<details><summary>思考档位按模型变体回退</summary>

此前只有模型 id 与实测表完全一致才取到该模型的档位(如 `deepseek-v4-flash-vision-exp` 查不到就退回默认五档)。现在查不到时按去掉尾段的基名逐级回退(最多三级、同命名空间、不跨家族,如 `gpt-5-codex-x` 不会取 `gpt-5` 的档位;查到"不支持思考"的判定不沿变体传播,维持全档),思考力度下拉在这种情况下提示按哪个基名判定。DeepSeek 在售三个模型(`deepseek-v4-flash` / `deepseek-v4-pro` / `deepseek-v4-flash-vision-exp`)按官方文档改为 low / high / max 三档;实测表升级到 pi-ai 0.84.4,新增 194 个模型 id(只增不删,旧条目档位不缩)。

</details>

<details><summary>三处命中率口径统一</summary>

会话标题行与手机顶栏为「本轮命中」(黑色字),每条回复末尾为「本轮命中率」,上下文徽章弹层里原「命中率」改为「平均命中率」(累计缓存读取 ÷ 累计输入),本轮命中率一项不变。

</details>

<details><summary>Windows 兼容审查三处必修(与上面 Windows 两条同源)</summary>

①识别到 npm 包内 claude.exe 后,「缓存优化」的版本探测改为应用启动后异步预热,不再在打开设置页或发送第一条消息时同步执行(此前 80MB 程序首次被安全软件扫描时会让后端无响应最长 5 秒),同步兜底探测超时降到 2 秒;②MCP 命令按目录查找改为直接判断文件是否存在,Windows 上不再逐个枚举 PATH 里的目录(此前包含 System32 与断开的网络盘时会同步阻塞数秒到数十秒),查找结果缓存 30 秒,保存 MCP 时的提示探测最多等 1.5 秒;③.cmd/.bat 命令经 cmd.exe 执行时改为整行外层加引号、每个参数单独加引号的写法,修正"命令路径带空格加参数带空格"时被截成 `'C:\Program' 不是内部或外部命令`(只影响 GUI 面板的连通性检测与工具列表)。另:实际使用的 claude 路径与版本日志改走 stderr(装机版可在 server.log 看到);包内 claude.exe 小于 5MB(下载中断留下的残缺文件)时不交给 SDK 而回落自带 CLI;注册表 PATH 里带引号的条目正确去引号;已填绝对路径但文件不存在时的报错改为"该路径不存在或不可执行"。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.372">v0.2.372</a></b>(2026-09-03)· 修复 3 条</summary>

**修复**

<details><summary>OpenAI 兼容通道的缓存命中(所有走该通道的官方预设:DeepSeek 官方 / Kimi / GLM / MiniMax / 千问 / 豆包 等)</summary>

0.2.370 把 claude code 每轮携带的元消息(`<total_tokens>` 提醒等)在翻译时统一成了会话中途的 `system` 角色;真机实测 DeepSeek 会把中途 system 消息并入系统段,其内容一变整个前缀(含系统提示与全部工具定义)作废,表现为每轮只有系统提示正文约 11k 命中、其余全部未命中、命中率停在 25% 左右。现改为一律映射为 `user`(与 Anthropic 直连口一致)。真机复核第 2、3 轮命中率:DeepSeek 97.0% / 98.9%,GLM 99.5% / 99.4%;Anthropic 兼容通道同步复核:DeepSeek 99.4% / 99.8%,GLM 99.9% / 99.9%,Anthropic 官方 99.5% / 99.5%。

</details>

<details><summary>生图面板「清空」</summary>

此前只清提示词与参考图,现在同时收起上一轮的图片预览;受理新任务或在任务列表重新选图时恢复显示。

</details>

- 0.2.371(仅本机安装)的内容一并包含:应用启动时对已激活的第三方 provider 自动补齐三个缓存开关;设置面板显示开关实际值。

</details>

<details>
<summary><b>v0.2.371</b>(2026-09-03)· 修复 1 条</summary>

**修复**

<details><summary>升级后缓存修复不生效</summary>

前缀缓存相关的三个开关(静态系统提示快照、关闭 ToolSearch、MCP 阻塞连接)此前只在切换 provider 时写入 `~/.claude/settings.json`;升级前已选定第三方 provider 的用户升级后一直拿不到修复,表现为缓存命中数逐轮不变、命中率停在 20–30%。现改为应用启动时对当前激活的第三方 provider 自动补齐(幂等:已是目标值不写文件、不改修改时间;官方 provider 或已关闭该功能时不写),并修正备忘记录只在真正改写时记录原值。设置→静态系统提示快照 新增显示 settings.json 里三个开关的实际值与 claude 版本是否支持快照,不一致时提示"重新选择一次 provider 或重启应用"。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.370">v0.2.370</a></b>(2026-09-03)· 新增 7 条 · 修复 8 条 · 已知限制 2 条</summary>

**新增**

<details><summary>Midjourney 通用层</summary>

生图面板的 Midjourney 参数改为统一编译成提示词末尾的 `--flag`(风格化 / 混乱度 / 怪异度 / 种子 / Stop / 画质 / 平铺 / Raw / Draft / 负向提示词 / 参考权重 / 角色·风格参考 / 重复生成 / 个性化 / 附加 flag),按版本显隐与禁用(8.x 下 `--q` 不可用;8.1/8.2 的 turbo 禁选,存量配置在下发时强制改为 fast 并在任务条目注明——实测 turbo 在 8.x 按 2.2 倍计费且不更快;`--draft` 仅 v7+;v6 用角色参考 `--cref`、v7 用 `--oref`);8.x 新增「高清(HD,2 倍像素,不额外计费)」控件。未经官方文档证实的参数不再给独立控件,统一走「附加 flag」。

</details>

<details><summary>第二种 Midjourney 协议 `mj-proxy`</summary>

支持 midjourney-proxy 形态的中转站(`/mj/submit/imagine`、`/mj/task/{id}/fetch`、`/mj/submit/action`,`mj-api-secret` 鉴权,参考图以 base64 随请求提交);plus 版按任务返回的按钮列表给出取出单图 / 变体 / 真放大等动作,原版按 U/V 序号退化。

</details>

<details><summary>参考图三类</summary>

垫图、角色参考、风格参考可从本地文件或 URL 提供,随每次请求发送(不再存进 provider);apimart 的垫图传法可在 provider 里选「先上传换链接 / base64 直传 / 只给公网 URL」(直传实测 2026-09-02 可用,但官方公告称不再支持,可能随时失效)。上传换链接每张单独计费,链接 72 小时有效(应用按此自算并提示)。

</details>

<details><summary>首页新建会话输入框支持 `/` 斜杠命令与 `@` 文件引用</summary>

与会话内输入框同一套命令来源、过滤与键盘操作(↑↓ 选择、Tab/Enter 填入、Esc 关闭;菜单打开时 Enter 不发送);首页菜单向下弹出。

</details>

<details><summary>生图放大层方向键切图</summary>

任务列表点开任意一张图后,←/→ 或两侧翻页按钮在全部已完成的图之间切换(顺序与列表一致),左上角显示「第 k / 共 N」,到头停住;关闭后预览区与单图操作指向刚看的那张。放大层新增像素尺寸显示与 1:1 原始像素查看。

</details>

<details><summary>DeepSeek「400 Content Exists Risk」处理</summary>

该错误是服务商的内容审核拒绝,通常由最近一条工具输出或消息里的敏感内容触发,且内容留在上下文里会让之后每一轮都被拒。现在错误气泡下给出说明与两个动作:「回退到该工具输出之前并继续」(纯截断、写 .bak、不压缩;回退后让模型换一种方式继续,不重跑同一工具;同一会话只自动回退一次)与「新开会话」(带上最后一条消息)。

</details>

<details><summary>本轮缓存命中率显示</summary>

会话标题行与手机顶栏显示「本轮命中」(最近一次 API 调用),每条回复末尾的用量行显示这一轮的命中率;上下文徽章弹层的本轮 / 累计不变。

</details>

**修复**

<details><summary>OpenAI 兼容通道的缓存命中</summary>

本地翻译代理把 claude code 的同一条元消息(`# Environment`、`<total_tokens>` 提醒)在"本轮"与"变成历史"两种形态下翻译成不同的 role,每轮都打穿上游前缀缓存(首次续接只有 78% 前缀相同);现统一 role,零费用假上游三轮前缀相同率 100%。usage 缓存字段换算补齐五种形态(DeepSeek `prompt_cache_hit_tokens`、OpenAI `prompt_tokens_details.cached_tokens`、Kimi 顶层 `cached_tokens`、Anthropic 命名的顶层与嵌套),此前 Kimi 等上游的命中在徽章里恒显示 0。该通道不发送 user 字段(DeepSeek 按该字段隔离缓存,不发是净收益)。

</details>

<details><summary>「始终允许」不再让常驻进程冷启动</summary>

claude code 把权限规则写进用户级 settings.json 后,应用此前按文件修改时间判定配置变化而重开进程(前缀缓存整段作废);现改为按"排除权限规则后的内容摘要 + 外部权限改动代数"判定,自写的权限规则不触发冷启(权限规则在进程内热更新),provider 切换与环境变量改动仍照常重开。

</details>

<details><summary>开始生图后预览区仍显示上一轮的图</summary>

点「生成」或对已完成任务发起取出单图 / 变体受理成功的一瞬,预览区改为显示该任务的状态行,完成后显示新图;失败 / 取消只显示原因。

</details>

<details><summary>中转站模型名带前缀时参数控件消失</summary>

能力表按"以 gpt-image-2 开头"匹配,`openai/gpt-5.4-image-2` 这类写法被当未知模型,张数 / 画质等控件整块消失且不下发;现按前缀分隔符容忍匹配,官方语义下未登记的模型放开通用控件、候选值不过滤。

</details>

<details><summary>生图 provider 编辑页「模型」输入框被「浏览」按钮挤扁</summary>

模型名看不见。

</details>

<details><summary>「放大」按钮改名「取出单图」</summary>

该动作只是把四宫格里的那张单独取出,像素不变(实测 1456×816 → 1456×816);apimart 当前没有真放大动作,面板改为如实说明并引导 8.x 开 HD;有真放大按钮的站点(mj-proxy plus)按按钮列表出现。

</details>

- 单窗格会话容器不再做内缩圆角卡片(标题栏此前看起来像气泡),与左侧会话列表同款贴边平面;分屏多窗格仍为卡片。

- 生图 mj-proxy 提交失败的上游文案经脱敏与截长后才写入历史;动作端点在 8.x 同样强制 turbo 降级;非 Midjourney 协议下的 URL 参考图改为提交前拒绝并提示(此前被静默丢弃仍计费)。

**已知限制**

- Windows 上若代理软件工作在"系统代理"模式,应用后端进程不走代理,拉取模型 / 测试连接可能报"连不上";切换为 TUN 模式即可。后续版本计划让后端读取系统代理。

- 切换模型后的第一轮必然重建一次缓存(不同模型是不同缓存桶),从第二轮起恢复命中。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.369">v0.2.369</a></b>(2026-09-02)· 新增 4 条 · 修复 1 条 · 优化 2 条 · 修复 2 条</summary>

**新增**

<details><summary>OpenAI 系生图参数面板</summary>

provider 编辑页按上游自动识别「方言」（apimart / OpenAI 官方，可手改）。apimart 下提供分辨率（1k/2k/4k）、宽高比预设、输出格式、背景、审核强度、图像数量、质量与「提交前预审」；官方下提供像素尺寸、质量、输出格式、背景、审核强度、图像数量。字段按模型能力显示，且请求只包含该模型支持的参数（换模型后不再残留旧参数）；高级项默认折叠；附加参数仍可覆盖任一字段。

</details>

<details><summary>生图费用显示</summary>

任务完成后条目上显示上游返回的实付金额；apimart 方言下生成前显示预估（按其公开报价接口与张数计算，数据不全时不显示，以实付为准）。

</details>

<details><summary>一次生成多张图</summary>

OpenAI 系模型可选图像数量（1–4），同步返回的多张图全部保存并在条目里逐张切换（此前只保存第一张）。

</details>

<details><summary>模型「浏览」按钮</summary>

生图 provider 编辑页模型框旁新增浏览按钮，弹出已拉取的全部模型（带搜索），不再受输入框已填文字过滤影响。

</details>

**修复**

<details><summary>apimart 上 gpt-image-2 尺寸候选为空</summary>

能力表此前只按模型名判断，把比例与 1k/2k/4k 全部过滤，对 apimart 恰好相反；现按（上游方言，模型）判定。

</details>

**优化**

<details><summary>权限 / 计划 / 提问卡片可折叠</summary>

卡片标题行新增折叠按钮，折叠后只收起正文、保留标题与允许 / 拒绝等操作按钮（约 380px → 75px），Enter / Esc 与按钮行为不变，折叠时已填写的内容不丢失；每张新卡片都默认展开，折叠只对当前卡片生效、不记忆偏好；手机端同样生效。

</details>

<details><summary>第三方模型的提示词缓存命中率</summary>

排查发现 claude code 进程每次冷启动都会重算 git 状态并放在提示词最前面，之后的内容整段未命中；同时 GUI 传入自定义系统提示会关闭 CLI 的「系统提示冻结快照」。现新增设置「静态系统提示快照」（第三方 provider 默认开、官方默认关），切换到第三方时自动关闭会中途改写工具列表的 ToolSearch（切回官方自动还原原设置），并在回环代理中把每个会话不同的用户标识归一（DeepSeek 按该标识隔离缓存，此前每个新会话都从零缓存）。上下文徽章与用量面板新增每轮 / 会话累计命中率。同一开关下另有三项：MCP 服务改为连上后再发首条消息（此前启动慢于 2 秒的 MCP 会让每次冷启动的前两条请求整段未命中，代价是首条消息略等）；新会话自动起标题改为先等待 claude 原生标题写入，未写入时再由应用起一次与原生同形态的轻量调用（不带工具与 MCP，整条兜底路径约 1.2k token；此前约 2.2 万 token 全价未命中，且续接的会话原生不起标题必然触发；小快档模型不可用时自动改用会话模型重试一次）；「提示建议」在第三方 provider 下默认关闭（每回合少打一次模型，可在设置里重新打开）。实测同一场景（进程冷启且 git 状态变化）共享前缀由约 13% 提升到 99%。设置会写入 ~/.claude/settings.json，终端 claude 与机器人同样受影响，可在设置里关闭。较旧的 claude 版本（2.1.252 及更早）不支持快照参数，应用会自动探测，不支持时仅关闭 ToolSearch 生效，面板会提示。

</details>

**修复**

<details><summary>新建第三方文本 provider 时「测试连接」报 max_tokens must be greater than 2</summary>

连接探针此前把 max_tokens 设为 1，部分中转站（如 apimart）要求大于 2 而拒收，被误报为连接失败；现改为 8，成本仍可忽略。

</details>

<details><summary>内置「Paper Search」MCP 预设添加后连不上</summary>

该服务的 Python 包尚未适配 2026-07-28 发布的 mcp 2.x（FastMCP 已改名），而预设命令每次都会解析到最新的 mcp，导致启动即报错。现预设命令固定使用 mcp 1.x（`--with mcp<2`），待上游适配后再放开。已按此预设添加过且连不上的用户，删除后重新添加即可。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.368">v0.2.368</a></b>(2026-09-01)· 修复 3 条</summary>

**修复**

<details><summary>Windows 上通过 npm 安装 Claude Code 报「禁止运行脚本」</summary>

全新 Windows 的 PowerShell 默认禁止运行 `.ps1` 脚本，安装步骤里写入 PATH 的那段命令调用 `npm` 时被解析成 `npm.ps1` 而被拦下，表现为 Claude 已装好但窗口报错、随后检测不到。现改为直接调用 `npm.cmd` 并为该步骤显式放行（仅作用于本次安装进程，不修改系统执行策略），与原生安装器路径一致。

</details>

<details><summary>README 与应用内升级命令补充 Windows 写法</summary>

Windows 下请使用 `npx.cmd @wsxwj123/cc-gui`（PowerShell 会拦截 `npx` 的 `.ps1` 启动器），或在 cmd.exe 中运行原命令；常见问题新增对应条目。macOS / Linux 命令不变。

</details>

<details><summary>provider 头像选择器只显示少数几个内置图标</summary>

内置图标共 56 个，此前网格高度过小且不显示滚动条，看起来只有几个常见厂商。现网格加高并在标签上标明总数与可滚动。

</details>

</details>

<details>
<summary><b>v0.2.367</b>(2026-09-01)· 新增 3 条 · 优化 1 条 · 修复 3 条</summary>

**新增**

<details><summary>Midjourney 放大与变体</summary>

任务列表中的 Midjourney 结果以四格缩略图显示，选中任一张可执行放大、变体、高变体、低变体，或对整组重绘；结果作为新条目进入历史，并标注来源任务与序号。放大结果为单张图。2x/4x 高清放大暂不支持（需上游额外标识，后续版本补）。

</details>

<details><summary>Midjourney 参数面板</summary>

provider 编辑页在 mj 协议下改为比例预设（1:1 头像、3:2 文章配图、3:4 社交媒体、4:3 公众号配图、9:16 海报图、16:9 电脑壁纸）与自定义宽高比；新增写实 / 动漫（niji）切换、版本下拉（8.2、8.1、7、6.1、5.2、5.1；niji 7、niji 6）与速度档（relax / fast / turbo）；高级参数默认折叠，附加参数框旁给出可直接填入的示例与字段范围。

</details>

<details><summary>生成页「清空」按钮</summary>

一键清空提示词（含自动保存的草稿）与全部参考图，可用 ⌘Z 撤回。

</details>

**优化**

<details><summary>provider 头像改为简约风格</summary>

去掉品牌渐变底，改为表面色圆角底加细边框，标识保留品牌色；深浅色模式各自适配。内置图标从 10 个扩充到 56 个（覆盖主流模型厂商与中转站，来源为 MIT / CC0 授权的公开图标集），头像选择器新增搜索。用量面板中的分组名保持 Kimi / Llama 不变。

</details>

**修复**

<details><summary>多图任务只能预览第一张</summary>

Midjourney 一次生成的 4 张图此前只有第一张可在任务列表预览，其余需到保存目录查看；现网格视图、列表视图与生成页均可逐张查看与放大，「以此图修改」「在文件夹中显示」作用于当前选中的那一张。

</details>

<details><summary>Midjourney 尺寸设置不生效</summary>

此前 mj 协议不下发尺寸，宽高比只能写在提示词或附加参数里；现表单中的比例直接生效。旧配置中遗留的像素尺寸（如 1024x1024）会被忽略而不再当作比例发出。

</details>

<details><summary>手机上 provider 头像可能不显示</summary>

内联图标缺少显式尺寸时在 WKWebView 下渲染为 0×0，已统一修正。

</details>

</details>

<details>
<summary><b>v0.2.366</b>(2026-09-01)· 修复 1 条</summary>

**修复**

<details><summary>生成式界面的 3D 场景与流程图在加载失败时一直转圈</summary>

这两类图形的渲染代码是用到时才临时下载的，若下载失败（断网、或应用更新后旧文件已失效），界面会永远停在「加载中」。现在下载失败会如实显示「渲染失败」，流程图则退回显示源码。

</details>

</details>

<details>
<summary><b>v0.2.365</b>(2026-09-01)· 新增 1 条</summary>

**新增**

<details><summary>生图支持任务制接口（Midjourney 等）</summary>

生图 provider 新增「mj」协议，可接入 Midjourney 类的异步接口——提交后面板显示生成进度，完成后把该次生成的多张图全部下载保存（Midjourney 一次出 4 张），条目上标注张数。同时，标准生图接口若返回的是任务号而非图片（部分中转站对 flux / gpt-image / imagen 等模型即如此），也会自动进入同一套等待流程，不再报「取不到图」。单次任务最多接受 16 张图，超出部分丢弃，避免异常上游拖垮后端。已知边界：mj 协议当前不支持参考图与尺寸参数；中途停止只停本地等待，上游任务可能仍在生成并计费。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.364">v0.2.364</a></b>(2026-09-01)· 新增 1 条 · 修复 2 条</summary>

**新增**

<details><summary>provider 自定义头像</summary>

每个 provider 可设置独立头像，消息头、模型选择器、provider 列表同步显示（与署名同源归属）。支持两种方式：上传本地图片，或填入图片链接（抓取一次落地本地，之后永不外呼、不热链）。仅接受 png/jpeg/webp，1MB 上限；删除 provider 或更换头像时自动清理旧文件。

</details>

**修复**

<details><summary>首页选的模型重启后变回全局默认</summary>

在首页（未进入具体会话）顶栏选的模型此前不落盘，重启应用必然回到全局默认模型。现落入待发草稿，发出第一条消息后自动跟随到该会话并持久保存；重启前刷新页面也不再丢失。

</details>

<details><summary>切换过 provider 后，老会话一律显示/发送全局默认模型</summary>

此前切换 provider 会永久性地不信任所有更早会话的历史模型，官方订阅下连完全合法的 claude 模型也被判无效。现官方 Anthropic 下取消该判死（模型合法性仍有白名单把关）；第三方 provider 下防串模型的门控保持不变。

</details>

</details>

<details>
<summary><b>v0.2.363</b>(2026-09-01)· 新增 1 条 · 优化 2 条</summary>

**新增**

<details><summary>助手消息署名跟随 provider</summary>

使用第三方中转时，消息头显示该 provider 的名称（此前固定显示 Claude）。按消息的模型 id 归属：能在已配置 provider 的模型清单中唯一认领的历史消息，跨 provider 切换保持原名；官方订阅恒显 Claude。已知边界：claude- 系模型的历史消息在第三方激活期间按当前 provider 署名（会话记录不含 provider 信息，无法区分），切回官方即恢复。

</details>

**优化**

<details><summary>市场与原面板分工互链</summary>

扩展市场页签行新增「管理已装 →」直达对应管理面板；技能面板导入页与工具面板新增「见扩展市场 →」指路。分工明确：市场管发现，原面板管已装。

</details>

<details><summary>市场技能页布局</summary>

多选/刷新按钮不再单独占一行，并入「全部源」行右端。

</details>

</details>

<details>
<summary><b>v0.2.362</b>(2026-09-01)· 新增 1 条 · 修复 1 条</summary>

**新增**

<details><summary>统一「扩展市场」</summary>

设置里新增「扩展市场」入口，技能 / 插件 / MCP 三类一站浏览。插件页展示官方市场 279 个插件并按真实安装量排序；MCP 页接入官方注册表（4000+ 条），支持首页浏览、翻页、按类型（远程/npm/pypi）筛选与搜索——此前必须先知道名字才能搜到；点「添加」自动预填 MCP 配置表单，不会自动连接。技能页与原技能市场同源。原有三个分散入口全部保留。安装安全模型不变：技能为纯文本落盘，插件走官方 claude 命令行，MCP 仅预填表单；市场不引入任何「点击即执行」通道。

</details>

**修复**

<details><summary>生成式界面的单选/选择组件点了没反应</summary>

模型此前可能把普通单选写成「试卷聚合模式」（选择只在本地记录、需配提交按钮），且不带回传动作，导致点选后对话无法继续。现内置教学明确回传写法，实测模型产出的选项点选后立即回传所选值并继续对话。

</details>

</details>

<details>
<summary><b>v0.2.361</b>(2026-09-01)· 新增 2 条 · 修复 3 条</summary>

**新增**

<details><summary>生成式界面图表一键导出</summary>

图表悬停右上角出现工具条——复制数据、下载 CSV（带 BOM，Excel 打开中文不乱码）、导出 PNG（2 倍清晰度，深浅主题颜色与屏幕一致）。覆盖柱状/折线/环形图、ECharts、函数图、mermaid、架构图与表格（表格仅数据导出）；导出为纯本地操作，不产生模型往返、不外发任何请求。

</details>

<details><summary>技能市场分面浏览</summary>

市场支持搜索（含按标识符搜索）、来源筛选（带条目计数）、名称/来源排序与「只看未安装」；千条级列表流畅滚动。

</details>

**修复**

<details><summary>流式回复中切走再切回，已输出的正文消失</summary>

此前切回后只剩状态行动画，要等整条回复完成才一次性显示。现切回立即显示已输出的全部正文并继续增长，等待耗时不再从 0 重计；超长回合缓冲溢出等极端情况自动退回原行为，不会丢字。

</details>

<details><summary>技能市场经常加载为空</summary>

市场此前使用未认证 GitHub 接口，配额极低（走共享代理出口时几乎必然限流返回空列表）。现自动复用本机 gh 登录态，或在导入页填写访问令牌（新增设置项），六个源可完整加载。

</details>

<details><summary>技能市场「全部源」视图装错来源</summary>

从合并视图安装时此前固定从第一个源安装，跨源同名技能会装错仓库；现按条目自身来源安装，并在合并视图停用「一键导入全部」。

</details>

</details>

<details>
<summary><b>v0.2.360</b>(2026-08-31)· 修复 3 条</summary>

**修复**

<details><summary>生成式界面「N 个不支持的组件已忽略」高频出现</summary>

根因是内置教学只列组件类型名、未给字段定义，模型靠猜写字段（如把代码块字段写成 `language`/`content`，正确为 `lang`/`code`），猜错即整节点被过滤。现内置教学补充全部组件的字段速查（可直接照抄的 JSON 签名），同类问题真机复验为零忽略。

</details>

<details><summary>图表渲染成只有网格线的空框</summary>

模型字段写错导致图表/表格/列表的内容数据全部被过滤时，此前节点以空壳形式渲染为误导性空框；现此类节点整体计入「已忽略」提示，不再显示空框。

</details>

- 设置里「界面输出技能」说明与实际行为对齐：应用已内置基础教学（未安装技能模型也会输出界面），该技能为可选的完整字段规范，安装后复杂组件字段更准确。

</details>

<details>
<summary><b>v0.2.359</b>(2026-08-31)· 优化 1 条</summary>

**优化**

<details><summary>生成式界面开箱即用</summary>

不再需要先安装 cgui-ui 技能——应用在会话开始时自动告知模型这套界面语法，模型在适合结构化呈现的场合会主动输出界面。仅 GUI 会话生效，不影响终端 claude 与机器人；不改动 `~/.claude` 下任何文件。cgui-ui 技能仍可安装，作为完整字段规范供模型按需查阅。设置里关闭「生成式界面」后不再告知，模型恢复纯文本回答。

</details>

</details>

<details>
<summary><b>v0.2.358</b>(2026-08-31)· 新增 2 条 · 修复 1 条</summary>

**新增**

<details><summary>生成式界面（genui）</summary>

模型可以在回答正文中间直接输出可交互界面——图表（柱状/折线/环形/ECharts 全功能）、函数曲线、表格、表单、选择题、时间线、流程图（mermaid）、架构图、3D 场景等 44 种组件，写到哪渲染到哪，流式输出边写边成形。点按钮、提交表单等操作会折叠成一条可展开的「界面操作」消息回传给模型继续对话；若模型尚在输出，操作先排队、本回合结束后自动发出。表格排序、选择题判卷、折叠展开等纯界面操作在本地完成，不产生模型往返。带界面的消息统一显示「模型生成界面」标识。渲染失败时保留原始代码块不留空白；组件树只认白名单类型，模型提供的脚本、外部媒体地址、危险表达式一律拦截；全部图表引擎打包在应用内，不联网加载。设置里可整体关闭；同时识别 `cgui-ui` 与上游规范的 `dsh-ui` 两种围栏标记。交互状态（输入值、选中项、页签位置等）按会话持久保存，刷新后仍在；密码类输入框的内容不落盘、不回传。

</details>

<details><summary>界面手机端适配</summary>

窄屏下多列网格转单列、表格横向滚动、图表宽度自适应、按钮与输入框放大到触控尺寸。

</details>

**修复**

<details><summary>切走再切回时连接状态丢失</summary>

发消息后模型尚未输出任何内容时切到别的会话再切回，状态行此前显示与「正在思考」相同的循环动词，无法分辨是否已连上。现该状态下显示 Connecting，任何输出到达后自动恢复为原有显示；本回合等待耗时不再从 0 重新计。

</details>

</details>

<details>
<summary><b>v0.2.357</b>(2026-08-31)· 修复 3 条</summary>

**修复**

<details><summary>npm 通道安装命令全面改为 npx 形态</summary>

macOS 用官方安装包装的 Node.js，其全局目录归系统所有，`npm i -g` 一律报 `EACCES` 权限错误（与本项目无关，装任何全局包都一样）。`cc-gui` 是安装器而非日常命令，npx 是这类工具的标准用法：`npx @wsxwj123/cc-gui` 一条命令完成安装，不受全局目录权限影响。三份说明文档同步改写并补充 `EACCES` 常见问题；启动器与应用内更新面板给出的重装/升级命令同步改为 npx 形态。

</details>

<details><summary>git 状态横幅认出「命令行开发者工具未安装」</summary>

全新 Mac 上 git 由 Xcode 命令行工具提供，未安装时执行 git 会输出 `xcode-select` 系统提示。此前该情况被归入未知错误、横幅原样显示系统报错；现在显示说明文字与可复制的修复命令（`xcode-select --install`），不再显示原始报错。

</details>

<details><summary>环境扫描补充 git 官网安装包落点</summary>

从 git 官网安装包装的 git 位于 `/usr/local/git/bin`，该路径靠登录 shell 配置生效，桌面应用启动的后端读不到；此前即使正确安装了 git 也可能检测不到。现启动时与环境扫描均补充该路径（仅 macOS）。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.356">v0.2.356</a></b>(2026-08-26)· 修复 1 条 · 说明 1 条</summary>

**修复**

<details><summary>npm 安装：应用装在非默认位置时误报失败</summary>

若当初把 CC-GUI 装到了 `%LOCALAPPDATA%` 以外的地方（例如 D 盘），`cc-gui` 其实已安装成功，却仍提示「没找到安装目录」。现在改为先读注册表里记录的实际安装位置——这也是 Windows 安装器自己升级时认的位置——固定目录仅作兜底；读不到注册表时行为不变，不会因此拦住安装。

</details>

**说明**

<details><summary>Windows 更新装到哪</summary>

应用内「自动下载并安装」与 `cc-gui` 命令都不指定安装目录，安装器会沿用上一次的安装位置（记录在注册表里），原地覆盖升级。只有从未安装过的机器才会用默认位置 `%LOCALAPPDATA%\CC-GUI`。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.355">v0.2.355</a></b>(2026-08-26)· 修复 3 条</summary>

**修复**

<details><summary>npm 通道在 Windows 上装完误报失败根治</summary>

Windows 用 `npm i -g @wsxwj123/cc-gui` 安装，应用其实已经装好，却提示「安装器已退出但没找到安装目录」且不会自动打开。原因是安装目录与主程序名沿用了 macOS 的布局假设，与 Windows 实际结构不符。现已按实际布局修正，装完自动启动；升级前的「应用是否正在运行」检测同步修正——此前该检测恒判「未运行」，可能在你正用着的时候被安装器强制关闭。

</details>

<details><summary>Windows 覆盖安装偶发「无法 write」</summary>

安装器在覆盖前清理残留进程时，用的进程名并不存在，清理一直是空转。现按真实主程序名清理，覆盖安装更稳。

</details>

<details><summary>镜像源缺包时的提示改为可执行指引</summary>

npm 镜像按需同步，新版本的平台安装包可能滞后甚至一直缺失。此前提示「通常十几分钟内完成」会让人干等；现直接给出换官方源安装的完整命令。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.354">v0.2.354</a></b>(2026-08-26)· 新增 1 条</summary>

**新增**

<details><summary>npm 安装通道上线（国内无需代理）</summary>

`npm i -g @wsxwj123/cc-gui --registry=https://registry.npmmirror.com` 安装后，终端运行 `cc-gui` 即可（macOS 装入 ~/Applications；Windows 静默运行官方安装器，产物与官网下载版一致，含开始菜单与卸载项）。升级：重新执行安装命令后重开应用。应用内「检查更新」对 npm 装法显示可复制的升级命令，并在 GitHub 不可达时自动改走 npm 镜像查询最新版本。安装通道经安全审计：不联网下载可执行文件（安装字节全在包内）、升级前检测应用是否运行、失败保留旧版可恢复。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.353">v0.2.353</a></b>(2026-08-26)· 修复 2 条</summary>

**修复**

<details><summary>第三方中转视觉模型识图失效根治</summary>

经 OpenAI 协议中转使用视觉模型（DeepSeek 系等）时，图片在协议转换环节被压平丢失，模型收不到图并回复"不支持视觉输入"。现图片完整转换传给上游；"是否支持视觉"按当前会话实际选择的模型判定（此前误读 provider 模型列表的第一个）；输入框上方的识图能力提示同步修正（此前该提示的场景不提示、不该提示的场景误报）。

</details>

<details><summary>回滚重发丢附件根治</summary>

含图片/文件的消息在「仅回滚消息」「回滚消息和文件」「重做整轮」后重发时附件全部丢失，纯附件消息甚至整条消失。现三个入口重发均完整携带附件并显示缩略图卡片；编辑重发时可在输入框删除单个附件后再发；附件文件已被 7 天自动清理删除的旧消息，重发时明确提示而非静默发出失效引用。

</details>

</details>

<details>
<summary><b>v0.2.352</b>(2026-08-25)· 修复 1 条</summary>

**修复**

<details><summary>更新面板"更新失败:Load failed"假失败根治</summary>

原生安装器下载大包长时间无输出时，进度流会被系统内核的 60 秒无活动超时切断，界面误报失败而实际更新已成功。现进度流每 15 秒发保活心跳；即使连接中断也会自动续看进度并核对真实结果，确认失败才提示。

</details>

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.351">v0.2.351</a></b>(2026-08-25)· 本版说明 1 条 · 🎨 生图工作台（入口：右侧面板 →「生图」） 7 条 · 🧩 模型勾选白名单（文本与生图通用） 1 条 · ⌨️ 全局撤销 1 条 · 🛡️ 权限 2 条 · 🖼️ 皮肤系统（入口：顶栏「主题」→ 皮肤） 1 条 · 👤 称呼与其他 5 条</summary>

**本版说明**

- 本版把 0.2.320 以来的全部新功能整理成下方导览，方便一次看全。逐版细节仍见后续各版本块。

**🎨 生图工作台（入口：右侧面板 →「生图」）**

<details><summary>配置</summary>

＋ 新增 provider → 填协议（OpenAI 系/Gemini 系/对话接口）、接口地址、密钥、保存目录。点「拉取模型」弹窗勾选要用的模型（支持搜索/全选/已添加灰标），成功显示「连接正常」兼作免费连通测试。

</details>

<details><summary>尺寸</summary>

候选按模型自动过滤——gpt-image-2 的 4K 选 3840x2160（横）/2160x3840（竖）；Seedream 系直接选 4K；手动输入不受限。

</details>

<details><summary>代理</summary>

直连境外服务报 fetch failed 时，「代理地址」填本机代理（如 http://127.0.0.1:7897），该 provider 的生成/拉模型/下载全走代理。

</details>

<details><summary>质量</summary>

附加参数填 {"quality": "high"}（gpt-image 系认 low/medium/high/auto，默认 auto）。

</details>

<details><summary>文生图</summary>

写提示词（输入框自动增高、内容自动存草稿）→ 生成。生成在后台运行：关面板不中断，重开可见进度；最多 3 张并行。

</details>

<details><summary>图生图</summary>

提示词框上方「添加参考图」上传（png/jpg/webp 最多 6 张），或在任务列表对已生成图点「以此图修改」图标；Seedream/方舟系把 provider 的「图生图形态」切到方舟形态。

</details>

<details><summary>任务列表</summary>

（第二选项卡）：网格/列表视图可切换；生成中可取消；出错原因显示在图块内；点图放大预览；图标操作＝以此图修改/在文件夹中显示/恢复提示词/删除；「选择」开关批量删除，可勾选连本地文件一起删；历史保留 100 条。

</details>

**🧩 模型勾选白名单（文本与生图通用）**

- Provider 编辑页「拉取模型」→ 勾选 → 确认。默认模型下拉与聊天模型选择器只显示勾选过的；重新拉取只增不减，删除在模型列表框删行即可。

**⌨️ 全局撤销**

- 任何输入框 Cmd/Ctrl+Z 撤销、Cmd/Ctrl+Shift+Z 重做（每框独立 200 步）。此前被系统菜单拦截长期失效，已根治；可退到输入前，自动填入的内容（勾选合并/恢复提示词）也可一键撤回。

**🛡️ 权限**

- 「始终允许」不再跨卡片粘滞（此前会不知不觉攒下几十条永久规则）；允许按钮明示本次点击效果。已有规则在 设置 → 通用 → 权限 查看删除。

- 档位切换被 CLI 拒绝时如实回滚并显示原因；会话启动核对实际生效档位。

**🖼️ 皮肤系统（入口：顶栏「主题」→ 皮肤）**

- 内置 Windows XP/初音未来/QQ2008/鲸歌等，试穿/应用/停用；「AI 生成」页可翻阅完整提示词交给任意 AI 产出皮肤包；导入支持 zip/.cguiskin/文件夹。本批根治了 XP 皮肤冻死、标题栏对齐、停用残留等问题。

**👤 称呼与其他**

- 设置 → 通用 →「称呼」：首页问候显示你的名字，多端共享。

- DeepSeek 识图模型（deepseek-v4-flash-vision-exp 等）经中转使用图片不再被剥除。

- 更新渠道：选定 npm/原生后，提醒与更新只按该渠道比较，双装不再互相误报。

- Windows：更新失败不再清掉已装 claude；删除被占用图片如实提示可重试；多处路径修复。

- Node 20 生图兼容修复；版本不足时明确提示升级。

</details>

<details>
<summary><b>v0.2.350</b>(2026-08-25)· 本版说明 1 条</summary>

**本版说明**

- 累计新功能导览见 0.2.351。

</details>

<details>
<summary><b>v0.2.349</b>(2026-08-25)· 本版说明 1 条</summary>

**本版说明**

- 累计新功能导览见 0.2.350。

</details>

<details>
<summary><b>v0.2.348</b>(2026-08-25)· 本版说明 1 条</summary>

**本版说明**

- 累计新功能导览见 0.2.349。

</details>

<details>
<summary><b><a href="https://github.com/wsxwj123/claude-gui/releases/tag/v0.2.347">v0.2.347</a></b>(2026-08-25)· 修复 1 条</summary>

**修复**

- 生图任务列表的操作按钮（以此图修改/在文件夹中显示/恢复/删除/取消）改为纯图标，不再因文字过长竖排换行；完整说明保留在悬停提示中。

</details>

<details>
<summary><b>v0.2.346</b>(2026-08-25)· 修复 1 条</summary>

**修复**

<details><summary>Cmd/Ctrl+Z 撤销两处实测缺陷</summary>

①任何输入框撤销后残留第一个字母——撤销历史此前从"打完第一个字母之后"才开始记录，现在从聚焦输入框的瞬间开始，可完整退到输入前；②模型列表等由"勾选确认/恢复按钮"程序化填入的内容无法撤销——此类写入现已进入撤销历史，勾选合并、提示词恢复后可直接 Cmd+Z 整体退回（Cmd+Shift+Z 重做），写入后焦点自动落在该输入框。

</details>

</details>

<details>
<summary><b>v0.2.345</b>(2026-08-25)· 新增 6 条 · 修复 5 条</summary>

**新增**

<details><summary>图生图</summary>

生图页新增「参考图」——可上传本地图片（png/jpg/webp，单张 ≤15MB、最多 6 张），或在任务列表对任意已生成图片点「以此图修改」；提示词描述修改内容后生成。支持 OpenAI 官方 edits 形态与 Seedream/方舟形态（openai 协议的 provider 表单可选「图生图形态」），Gemini 与对话接口协议同步支持。历史条目标注「图生图」。

</details>

<details><summary>取消生成中任务</summary>

任务列表的"生成中"条目新增「取消」按钮，点击即中止并释放并发名额；已完成的任务不受影响。Esc 键不绑定取消，关闭面板也不会中断生成。

</details>

<details><summary>任务删除</summary>

任务列表支持单条删除与批量选择删除，确认弹窗内可勾选「同时删除本地图片文件」（默认不勾）；文件删除严格限定在保存目录内。

</details>

<details><summary>按 provider 生图代理</summary>

生图 provider 可选填「代理地址」（如 http://127.0.0.1:7897），该 provider 的生成、拉取模型、图片下载均经此代理——解决直连境外生图服务失败（fetch failed）的问题；留空保持直连。

</details>

<details><summary>尺寸候选按模型过滤</summary>

模型框填入已知家族（gpt-image 系/DALL·E/Seedream）时，尺寸下拉只显示该模型官方支持的取值（如 gpt-image-2 不再显示它不支持的 4096x4096）；未知模型显示全量候选，手动输入始终不受限制。

</details>

- 拉取模型成功的提示补充「连接正常」，兼作免费的连通性测试。

**修复**

<details><summary>权限规则批量泄漏根治</summary>

权限卡的「记住」选择此前会在卡片之间保持——选过一次「始终允许」后，后续每次放行都会静默写入一条永久规则（可累积数十条）。现在每张新卡一律回到「仅此次」，且允许按钮会明示本次点击的实际效果（允许 / 允许并本会话记住 / 允许并写入规则）。

</details>

<details><summary>Node 兼容</summary>

修复 Node 20 用户生图功能不可用且报错误导（显示为网络问题）的兼容缺陷；若未来再遇 Node 版本不足，将明确提示「当前 Node 版本过低，请升级」。

</details>

<details><summary>Windows 删除占用文件</summary>

删除图片时若文件正被其他程序占用，历史记录会保留以便重试，并如实提示「文件可能正被其他程序占用」（此前会误报为路径配置问题且留下无记录的孤儿文件）。

</details>

- 生图代理连接失败时错误信息带上具体原因（如 ECONNREFUSED），不再只显示 fetch failed。

- 参考图预览的内存占用大幅降低；图片类型识别在系统缺少类型注册时按扩展名兜底。

</details>

<details>
<summary><b>v0.2.344</b>(2026-08-25)· 新增 4 条 · 修复 1 条</summary>

**新增**

<details><summary>模型勾选（文本与生图 provider 通用）</summary>

「拉取模型」不再把全量列表直接灌入，而是打开勾选弹窗——搜索过滤、整行点选、已添加项灰标提示、全选/全不选（仅作用于当前搜索结果且跳过已添加）、右上角实时计数。勾选结果即该 provider 的模型清单：默认模型下拉与聊天界面的模型选择器只显示勾选过的；重新拉取只增不减，已勾选的不会被重置，删除仍由手动完成。

</details>

- 生图 provider 的模型候选列表随 provider 持久保存（此前拉取结果仅当次有效）。

- 聊天模型选择器：自定义 provider 的列表不再自动并入服务端全量目录（只显示勾选的）；「拉取最新」改为打开勾选弹窗，确认后持久生效。官方 Anthropic 行为不变。

- 拉取候选自动过滤嵌入/语音/重排等非对话模型；生图侧口径单独放行 FLUX、视频类生图模型。

**修复**

- 任务列表点「恢复」后自动切回「生图」选项卡（此前停留在任务列表）。

</details>

<details>
<summary><b>v0.2.343</b>(2026-08-25)· 新增 3 条 · 修复 3 条</summary>

**新增**

<details><summary>生图后台任务化</summary>

点「生成」立即开始后台任务，关闭右侧面板不影响生成；重新打开能看到"生成中"或已完成的图片，提示词留在输入框（本机草稿自动保存）。多张图可并行/先后生成（同时上限 3 个），历史保留最近 100 条并持久保存。

</details>

<details><summary>生图面板双选项卡</summary>

「生图」｜「任务列表」。任务列表支持网格/列表两种展开形态可切换；生成中显示转圈与已用时长，出错的把错误原因直接显示在图块内；点击任意已完成图片全屏放大预览，可「在文件夹中显示」（macOS 访达 / Windows 资源管理器通用）；每条历史带「恢复」按钮一键回填提示词。

</details>

<details><summary>提示词输入框随内容自动增高</summary>

（上限内自适应，超出框内滚动）。

</details>

**修复**

<details><summary>所有输入框 Cmd/Ctrl+Z 撤销输入恢复可用</summary>

此前 macOS 系统菜单的「编辑→撤销」在按键到达界面前将其拦截，导致任何输入框按 Cmd+Z 均无反应；现调整应用菜单（保留剪切/复制/粘贴/全选与键盘全屏），撤销/重做由界面内建的逐框撤销历史接管（每框独立 200 步，Cmd+Shift+Z 重做）。

</details>

<details><summary>生图"Load failed"假失败根治</summary>

慢速生成（如 4K）超过约 60 秒时，此前界面会先报错而实际图片已在后台生成完成；任务化后不再存在该长连接，生成多久都不会误报。

</details>

- 生成图片下方不再重复显示提示词全文。

</details>

<details>
<summary><b>v0.2.342</b>(2026-08-25)· 新增 2 条 · 修复 3 条</summary>

**新增**

<details><summary>权限档位切换失败如实反馈</summary>

切换档位被 Claude CLI 拒绝时（如「自动」档受账户/模型限制），界面立即回滚到原档位并显示 CLI 的原始错误说明，不再停留在未生效的档位上造成误解；切换等待期间再次改选新档位时，以最后一次选择为准。

</details>

<details><summary>档位生效对账</summary>

会话启动时核对 CLI 实际生效的权限档位，与所选不一致（如「自动」被静默降级）会在消息流中提示，并提供「改用实际档位」一键按钮。

</details>

**修复**

<details><summary>Windows 兼容加固</summary>

皮肤 zip/文件夹内夹带 Thumbs.db、desktop.ini 等系统隐藏文件不再导致导入失败（两种导入方式判定完全一致）；插件安装在企业代理网络下不再误判代理不可用；草稿附件恢复在 Windows 大小写不敏感路径下不再失配。

</details>

<details><summary>「放任」档位说明纠正</summary>

该档位跳过的是权限确认卡（工具直接执行），AI 的提问卡（AskUserQuestion）仍会正常弹出——此前的文字表述有歧义。

</details>

- 「改用终端更新」通道同步清除失效代理设置，与应用内更新链路一致。

</details>

<details>
<summary><b>v0.2.341</b>(2026-08-25)· 修复 2 条</summary>

**修复**

<details><summary>皮肤标题栏改为顶格靠左（终版）</summary>

按最终确认的验收标准，Windows XP／初音未来／QQ2008 的标题栏图标与标题贴左边缘显示（经典窗口形态，左边距 5-8 像素），不再与下方 CC-GUI 图标做位置联动；此前四个版本的自动对齐机制随之停用。

</details>

- QQ2008 皮肤停用后在页面残留标题栏文字：卸载流程中的一处脚本错误导致清理中断，已修复（导入皮肤即时生效）。

</details>

<details>
<summary><b>v0.2.340</b>(2026-08-25)· 修复 2 条</summary>

**修复**

<details><summary>皮肤标题栏对齐第三版（根治）</summary>

此前的自动校准在部分系统 WebView 的界面缩放下仍偏移——不同引擎版本报告坐标的口径不一致。现改为运行时实测换算系数（不再对任何引擎口径做假设），并加固触发时机（字体加载完成、界面结构变化、装载后三秒内定时复查均会重校）；校准结果写入本机诊断日志，便于后续核对。三套内置皮肤与导入的 QQ2008 同步更新。

</details>

<details><summary>导入不合规皮肤时给出可行动的原因</summary>

如导入 dsh 皮肤库格式的文件夹，会明确说明该格式与本应用不通用及可行路径（AI 生成器产出 / 移植改写），不再只报「skin.json 校验失败」。

</details>

</details>

<details>
<summary><b>v0.2.339</b>(2026-08-25)· 新增 2 条 · 修复 1 条</summary>

**新增**

<details><summary>皮肤支持文件夹导入</summary>

「导入皮肤」新增「导入文件夹…」，直接选中 AI 产出或自己整理的皮肤目录（须含 skin.json，≤30MB），与 zip 导入走完全相同的三道安全校验；仅在支持目录选择的系统上显示该按钮。

</details>

<details><summary>AI 提示词生成器页面内显示全文</summary>

不再只有复制按钮，页面下方可直接翻阅完整提示词内容。

</details>

**修复**

<details><summary>皮肤标题栏与 CC-GUI 图标对齐改为自动校准</summary>

此前按固定数值对齐，在不同界面缩放、窗口布局下仍会偏移（缩放 1.2 实报）；现改为运行时测量实际位置自动校正，任何缩放与布局下均对齐，窗口变化时自动重校。导入的 QQ2008 皮肤同步处理，并换用官方经典企鹅标志（个人本地使用）。

</details>

</details>

<details>
<summary><b>v0.2.338</b>(2026-08-25)· 修复 2 条</summary>

**修复**

<details><summary>皮肤卡片恢复一行两个的整齐排列</summary>

此前内置皮肤与导入皮肤是两个独立网格，各自留下单卡孤行；现合并为同一个两列网格，卡片上的「T2 内置 / T2 代码」徽标继续区分来源。

</details>

<details><summary>皮肤标题栏图标与下方 CC-GUI 图标对齐</summary>

（Windows XP、初音未来）：按实际测量校准左边距（原偏右 19 像素）。导入的 QQ2008 皮肤同步对齐，并把企鹅图标重绘为经典样式（黑身白肚红围巾黄嘴脚）——导入皮肤的改动即时生效，无需更新版本。

</details>

</details>

<details>
<summary><b>v0.2.337</b>(2026-08-24)· 修复 1 条</summary>

**修复**

<details><summary>Windows XP 皮肤点「试穿」后整个界面冻死（必须强退）根治</summary>

0.2.336 的诊断记录 + 冻结现场的引擎调用栈快照锁定真凶——皮肤的「选中行高亮同步」在页面变化监听回调里执行无效的样式类移除，部分版本的系统 WebView 对这种无效移除也会重写属性，从而反复触发同一监听器形成无限循环（Chrome 与新版 WebView 无此行为，故此前难以复现）。现改为状态一致时零写入，循环无从形成。其他内置皮肤经排查无同类模式。

</details>

</details>

<details>
<summary><b>v0.2.336</b>(2026-08-24)· 修复 2 条</summary>

**修复**

- 皮肤加载失败不再静默：试穿/应用失败时界面直接说明原因（如需先开启开发者皮肤开关、脚本未通过安全校验）。

- 为排查「Windows XP 皮肤点试穿后整个界面卡死」新增皮肤加载全程诊断记录（仅记录在本机日志，加载每一步与三项界面响应探针，皮肤停用即清理）。复现一次即可定位卡死环节。

</details>

<details>
<summary><b>v0.2.335</b>(2026-08-24)· 修复 3 条</summary>

**修复**

<details><summary>Windows XP 皮肤会把界面卡死</summary>

皮肤脚本此前监听整个页面的任何变动并每次全页扫描，长会话流式输出时主线程被吃满、点什么都没反应。现改为平时零开销、只在侧栏被重建时工作，标题栏/任务栏/状态栏等效果不变。

</details>

<details><summary>Windows XP 皮肤下「主题与外观」弹层白底白字不可读</summary>

顶栏的白字规则连带刷到了弹层。现弹层配 XP 米灰底深字（明暗两态齐），分屏数量弹层一并修复。

</details>

- 顶栏「远程」按钮与「主题」「设置」不同高：改为同款竖排图标加文字，禁用与激活两态都对齐；手机端菜单里的样式不受影响。

</details>

<details>
<summary><b>v0.2.334</b>(2026-08-24)· 修复 2 条 · 优化 2 条</summary>

**修复**

<details><summary>同时装有原生版与 npm 版 claude 时，更新提醒不再被"没在用的那份"误触发</summary>

提醒改为只按当前在用的 claude 自己的渠道比较版本（原生装的只跟原生渠道比，npm 装的只跟 npm 仓库比）。此前显式选过更新渠道后，会拿另一条渠道的最新版来比，两边发版有时间差就一直亮红点。

</details>

<details><summary>DeepSeek 识图模型的图片不再被剥除</summary>

deepseek-v4-flash-vision-exp 等识图模型经 openai 协议的中转/聚合商使用时，图片此前会按"DeepSeek 全系不识图"的旧结论被替换成文字占位（该结论已实测过时，官方两种接口现均支持识图）；聚合商 `deepseek/模型名` 的命名空间形态同样放行。非识图的 DeepSeek 模型维持原有保护。

</details>

**优化**

<details><summary>选择更新渠道 = 同时切换 GUI 使用的 claude</summary>

在设置里选定 npm 或原生渠道后，GUI 起会话、版本检查、执行更新都使用该渠道的安装；所选渠道未安装时提示并继续使用现有安装；清除渠道选择不影响手动指定的安装。

</details>

- 设置页更新区显示当前检测对象（安装方式与路径），两份安装并存时可直接看出提醒说的是哪一份。

</details>

<details>
<summary><b>v0.2.333</b>(2026-08-24)· 修复 4 条 · 优化 1 条</summary>

**修复**

<details><summary>GUI 内更新失败不再清掉已装的 claude</summary>

（Windows 实报：更新中断或网络慢时，npm 与原生安装的 claude 被清空，需要整个重新下载）：更新超过 8 分钟只提示「仍在下载，可能是网络较慢」，不再强行终止安装进程——强行终止正是把安装目录留成半成品的来源；60 分钟仍未完成才停止，并给出两条出口（重跑一次更新即可补齐 / 确认代理已开或改用终端更新）；更新期间可随时手动取消；检测到已失效的代理配置时不再传给安装进程（此前会让下载必然失败进而触发超时强杀）。

</details>

<details><summary>0.2.332 三处未完全生效的修复补齐</summary>

计划卡在部分路径仍会重复叠加；回合进行中发送大图仍可能被拒收；目标条的 ×N 次数徽标丢失。均已修复。

</details>

<details><summary>插件错误提示的密钥遮盖补齐两类遗漏形态</summary>

全小写/全大写连写键名（如 apikey=、ACCESSTOKEN=）与夹不可见字符（零宽空格、变体选择符等）的键名此前会明文透出，现在一律遮盖为 [REDACTED]；monkey 等以 key 结尾的普通单词不受影响。超长错误输出被截断时不再可能把密钥劈在切口上露出尾巴。

</details>

- 插件输出中超长且无终止符的终端控制序列此前可能让后端卡住几十秒（期间界面整体无响应），现已限界处理，2MB 级输入毫秒内完成。

**优化**

- 开发模式下 dev 服务器的文件访问范围收窄到必要目录；附件与草稿的本地存储目录权限收紧为仅当前用户可访问（均不影响安装版使用）。

</details>

<details>
<summary><b>v0.2.332</b>(2026-08-24)· 新增 1 条 · 修复 6 条</summary>

**新增**

<details><summary>首页新建会话支持附件</summary>

附件按钮与权限模式、项目文件夹并列，支持多文件、仅附件发送、失败重试，并在首条消息中显示附件卡片。

</details>

**修复**

<details><summary>目标条、已批准计划和待办跨会话串显</summary>

状态按会话与内容身份隔离；目标条或计划卡隐藏后切走再切回仍保持隐藏，不同计划不再重复叠加，已批准计划可正常展开与收起。

</details>

<details><summary>工具页默认插件全部安装失败</summary>

插件安装与市场刷新统一采用 Claude CLI 的 120 秒预算，自动剔除失效代理、保留可用代理并优先使用本地缓存；失败提示经过脱敏、限长并给出可重试状态。

</details>

<details><summary>附件卡片刷新后丢失</summary>

附件元数据加入持久恢复队列与服务端原子写入，断网、重启和并发发送后会安全重试。

</details>

<details><summary>计划卡在输入框上方越叠越多</summary>

输入框上方只保留已批准的计划。待审查的计划由审批弹窗负责，被驳回的不再留卡，同一轮反复修改计划不会堆出多张卡片。

</details>

<details><summary>回合进行中发送大图被拒收</summary>

排队消息只保存有界的附件预览，超出本地存储预算的图片改为记录文件信息，界面预览不受影响。

</details>

<details><summary>目标提示不再进消息流</summary>

目标钩子的「未达成，已自动继续」改在目标条上显示 ×N 次数徽标，不再逐轮刷屏。

</details>

</details>

<details>
<summary><b>v0.2.331</b>(2026-08-22)· 修复 1 条</summary>

**修复**

<details><summary>隐藏计划卡后切会话再切回又出现</summary>

计划卡隐藏状态改为按“会话 + 计划全文”持久化，切走再切回保持隐藏；批准新计划时自动恢复显示。

</details>

</details>

<details>
<summary><b>v0.2.330</b>(2026-08-22)· 修复 2 条</summary>

**修复**

<details><summary>计划卡/目标条互相影响、点击无法展开</summary>

根因是 TodoPanel 与 GoalBar 作为兄弟节点使用了相同 React key，导致 React 错误复用/重挂。现在改为唯一 key；并移除客户端计划卡全局单例，只保留服务端同计划折叠作为去重层，计划卡恢复可点击展开。

</details>

<details><summary>目标条隐藏后切会话仍出现</summary>

隐藏状态按会话持久化并显式同步，切走再切回保持隐藏；新目标出现自动显示。

</details>

</details>

<details>
<summary><b>v0.2.329</b>(2026-08-22)· 修复 2 条</summary>

**修复**

<details><summary>目标条隐藏状态跨会话失效</summary>

隐藏状态按会话持久化并绑定具体目标，切走再切回仍保持隐藏；新目标出现自动恢复显示，并提供“显示目标条”恢复入口。

</details>

<details><summary>计划卡展开/可见性</summary>

计划卡只让当前活动窗格持有，避免非活动窗格抢走渲染权导致不可见或不可点击。

</details>

</details>

<details>
<summary><b>v0.2.328</b>(2026-08-22)· 修复 2 条</summary>

**修复**

<details><summary>两个会话计划卡串显</summary>

计划卡全局单例改为按“会话/窗格标识 + 计划全文”隔离，不同会话的同名计划不再互相串。

</details>

<details><summary>目标条完成后无隐藏入口</summary>

目标已达成/已清除时增加隐藏按钮，可手动收起常驻目标条；新目标出现时自动恢复显示。

</details>

</details>

<details>
<summary><b>v0.2.327</b>(2026-08-22)· 修复 2 条</summary>

**修复**

<details><summary>目标条/计划卡流式中途消失</summary>

目标条在历史未落定前继续使用乐观态，避免回复正文阶段消失；计划卡增加流式工具调用扫描，批准后尽早显示在输入框上方。

</details>

<details><summary>计划卡展开恢复</summary>

计划卡单例改为只让当前活动窗格持有，修复点击无法展开的问题。

</details>

</details>

<details>
<summary><b>v0.2.326</b>(2026-08-22)· 修复 1 条</summary>

**修复**

<details><summary>新建会话页面缺少权限模式选择</summary>

首页新建会话输入区补回权限模式按钮，新建会话时会把你选的模式带到新会话。

</details>

</details>

<details>
<summary><b>v0.2.325</b>(2026-08-22)· 修复 1 条</summary>

**修复**

<details><summary>计划卡重复叠加再次出现</summary>

改为按“计划全文”全局单例，同一份已批准计划无论来自哪个渲染路径都只保留一张可交互卡，避免多张计划卡叠在输入框上方。

</details>

</details>

<details>
<summary><b>v0.2.324</b>(2026-08-22)· 修复 4 条</summary>

**修复**

<details><summary>目标条/计划卡/待办卡在输入框上方常驻叠加</summary>

目标条现在吸附在输入框上方，像已批准计划和待办一样不会因滚动消失；达成、清除后也会保留最近状态，方便随时回看。

</details>

<details><summary>目标完成结果不再重复刷在消息流末尾</summary>

目标状态只由输入框上方的常驻目标条展示，会话流里不再插入“目标达成/未达成”提示，避免重复占屏。

</details>

<details><summary>计划卡展开恢复</summary>

修复点击“已批准的计划”无法展开的问题。

</details>

- 同计划只保留一张“已批准的计划”卡，避免计划卡重复叠加。

</details>

<details>
<summary><b>v0.2.323</b>(2026-08-21)· 修复 2 条</summary>

**修复**

<details><summary>/goal 目标模式 + 规划模式组合下消息区被刷屏</summary>

目标未达成被强制续跑的每一轮都会重复产生同一份「已批准的计划」卡和一条「目标未达成」提示，按停止后一次性全部冒出，重启也消不掉。现在同一份计划只保留一张卡，连续的未达成提示折叠成一条并带次数徽标（如「×12」），达成的最后一条始终单独显示。

</details>

- 待办事项同族问题：目标强制续跑多轮时，同一个任务可能被重复创建出很多条，现在按任务主题去重。

</details>

<details>
<summary><b>v0.2.322</b>(2026-08-21)· 修复（第二轮交叉审查发现的回归，含四条严重项） 10 条 · 优化 1 条</summary>

**修复（第二轮交叉审查发现的回归，含四条严重项）**

<details><summary>手机端权限弹窗死循环</summary>

手机刷新后点「允许」卡片消失、25 秒后又冒出来反复无常——补拉接口不给局域网设备下发一次性凭据，应答必被拒。现在已认证设备一律下发凭据（该凭据本来就通过实时推送下发给所有已认证连接，旧限制挡不住攻击者只打合法用户）。

</details>

<details><summary>「官方兼容清理」可能吃掉最后几条对话</summary>

修复会话文件时基准快照在拍摄前就已被读取，读取期间写入的新内容会被旧内容覆盖且备份也救不回。现在先拍基准再读取，期间有写入则放弃并提示重试。

</details>

<details><summary>导入皮肤会误删名字是前缀关系的另一套</summary>

（如导入「Whale」删掉已装的「Whale Song」）：同名覆盖的判定收窄为精确匹配或「名字+6 位随机后缀」形态。

</details>

<details><summary>Windows 上「精确计算上下文」永远失败</summary>

路径比对一侧小写一侧保留原样，Windows 必带大写盘符所以必不等；macOS 从 /tmp 打开的项目也中招。现在双侧同口径归一。

</details>

- 老 iPhone/iPad（iOS 16.4 以下）打开即白屏：皮肤脚本校验用了老浏览器不认识的正则语法，模块加载即炸，已换成等价兼容写法。

- 快速切换皮肤后重启会回到旧皮；「停用皮肤」可能顺手摘掉你自己换的主题设置；皮肤在激活期间你改的主题/字体不再被误回滚。

- 新建会话不再继承上一个会话的思考强度；draft 窗格里「添加到上下文」点了没反应（两处键名没跟上队列键改造）。

- 断网时本地缓存里已有的插件装不上（上一版把刷新市场放到了安装前且失败即中止）；现在先直接装，只有「找不到插件」时才刷新市场重试。

- 手机隐藏项目后桌面侧栏仍显示，且桌面再操作会覆盖手机刚做的隐藏：隐藏状态双轨合一，以服务端为准实时同步。

- 第三方 Provider 的上下文占用数字是估算时，界面如实标「估算」而非「精确」。

**优化**

- 设定 /goal 目标后常驻条立即出现（此前要等首个回合结束）。

</details>

<details>
<summary><b>v0.2.321</b>(2026-08-21)· 新增 2 条 · 优化 1 条</summary>

**新增**

<details><summary>目标常驻条</summary>

会话设有 /goal 目标时，输入框上方常驻一条「目标进行中」胶囊，可直接点「编辑」改写目标条件、或「清除」移除目标（此前只能在顶栏看、改目标要手打命令）。顶栏的小徽章随之退役。

</details>

- 目标条与任务清单、已批准的计划同时在时，在输入框上方上下叠加显示，互不覆盖。

**优化**

- 任务清单栏的展开/折叠选择记住本设备：手动展开后换会话、刷新、分屏都保持你的选择（默认仍是折叠）。

</details>

<details>
<summary><b>v0.2.320</b>(2026-08-21)· 近期新功能回顾（公开版用户可见的第一版） 5 条 · 修复 8 条 · 优化 2 条</summary>

**近期新功能回顾（公开版用户可见的第一版）**

<details><summary>皮肤系统</summary>

导入 zip/.cguiskin 皮肤包或粘贴皮肤 JSON，三道安全校验（解包/SVG/脚本）；皮肤面板可直接复制「让 AI 生成皮肤」的提示词。本版起内置三套移植自 dsh 皮肤库的完整皮肤：初音未来、Windows XP、鲸歌（皮肤面板顶部「内置皮肤」区，T2 带界面改造，需开启开发者皮肤开关）。

</details>

<details><summary>自定义称呼</summary>

设置 → 通用里的「称呼」，首页问候会变成「下午好，{你的名字}」；皮肤的问候语模板也能引用它。多端共享。

</details>

<details><summary>自定义生图</summary>

与文本 Provider 完全分开的独立配置（设置坞 → 生图），支持 OpenAI 图像接口 / Gemini 图像接口 / 以 chat 接口返回图片的中转三种形态；出图自动落盘并在界面预览。

</details>

<details><summary>第三方 Provider 余额显示</summary>

用量面板自动探测各家额度，余额偏低时入口标红点；OpenRouter 等可单独填「额度查询密钥」。

</details>

<details><summary>思考强度按模型自适应</summary>

每个模型可选的思考档位以实测数据表为准，不再一刀切。

</details>

**修复**

- 新建会话后，项目文件夹的会话列表里看不到这条新会话（要手动折叠再展开或等很久）；现在转正后立即刷新，展开已加载过的项目组也会重新拉取。

- 在会话里使用 /clear 后：会话列表不再冒出标题为「/clear」的空会话；界面恢复显示「会话已清空」而不是 "(no content)"。并适配 Claude Code 2.1.x 的 /clear 语义（实际是轮换一个新会话）：窗格会跟随绑定到新会话，不会再把旧上下文带回去。

- 分屏时，聚焦一个没有会话的空白窗格，点侧栏项目的「+」现在会在该窗格打开新建会话页（此前毫无反应）。

- 有会话正在窗格中打开的项目不允许隐藏，会弹窗提示先关闭窗格（此前隐藏后窗格里还挂着会话）。

- Windows 安装插件全部报 "not found in marketplace"：根因是插件市场刷新失败被静默吞掉（git 不读 Windows 系统代理设置）。现在自动检测系统代理并注入刷新过程，失败时展示真实原因与手动修复指引，安装前自动先刷新一次再重试。

- QQ2008 等 T2 皮肤只剩配色、界面改造丢失：脚本静态校验误杀了正常的 function 写法，已修正（`prefetch(` 等也不再误伤）。

- 皮肤快速切换不再串皮；停用皮肤不再把期间换过的主题/字体改回去；macOS Finder「压缩」的 zip 包可以正常导入皮肤。

- Windows 覆盖安装时安装器现在能正确结束旧版进程。

**优化**

- Windows 崩溃取证：server 进程异常退出、前端 JS 报错现在都会写入日志文件（`~/.claude-gui/` 下的 tauri-startup.log / crash.log / client.log，超 5MB 自动滚动）；macOS 上渲染进程崩溃会自动重载恢复。下次遇到闪退，把这些日志发给我们即可定位。

- 回合刻度簇限高居中：回合再多也不会顶着标题行。

</details>

<details>
<summary><b>v0.2.319</b>(2026-08-21)· 优化 3 条 · 修复 10 条</summary>

**优化**

- 侧栏冷启动后立即加载全部已展开项目的会话组。此前只加载上次聚焦的项目，其余展开组要等有文件变动、或手动折叠再展开才显示。

- 回合刻度簇限高居中：回合再多也不会顶着标题行，始终在标题行与输入框之间居中、上下留白。

- 启动预热的注释与实现对齐（并发 4 路），隐藏项目的展开组不再被后台轮询反复拉取。

**修复**

- 队列与发送：首页发送后立即刷新或关页时，残留的排队消息不再被下一个同项目新会话继承并自动发出；「取回为新消息」留下的占位槽不再卡死整条队列；切走再切回会话不再把「已并入」误报成「无法确认」而暂停队列。

- 侧栏：拖拽排序不再丢失已隐藏项目的手动排位；隐藏项目状态多端实时同步；全局搜索不再命中已隐藏项目；平铺模式置顶会话前置且列表不再持续整体重渲；命令行改的会话标题即时刷新；关页时的待删会话能真正删除；撤销删除恢复到正确窗格。

- 更新：原生安装选 npm 渠道会先说明并确认，不再"更新成功但没生效"；失效的系统代理设置不再拖死更新；镜像兜底源的版本号与下载链接一致并给出指引；渠道可恢复"跟随安装方式"；新版安装包的自动清理恢复生效（改名后一度失效）；关闭面板再打开能拿到更新结论。

- 权限提示：仓库所有权存疑、磁盘满等不再误报为"系统拒绝访问"；单个项目拒访不再染红其他项目；整个会话目录被拒时明确说明原因而非显示"没有找到项目"；日文/繁中 Windows 的拒绝访问也能正确识别。

- 皮肤：快速切换两个皮肤不再串皮；停用皮肤不再把激活期间换过的主题/字体改回去；Finder"压缩"产出的 zip 可正常导入；重复导入同名皮肤改为覆盖而非产生重复条目；他端删除皮肤后本端自动卸下；支持直接粘贴 skin.json 文本导入。

- 生图与额度：生图请求不再跟随重定向；上游超大响应限量读取；同名图片并发保存不再互相覆盖；OpenRouter 未设花费上限时如实说明而非显示"无限"；修改接口地址后额度缓存立即失效；额度查询失败显示错误卡而不是整卡消失；低额度红点不再抖动。

- 模型与思考强度：切换 Provider 后徽章不再残留旧 Provider 的模型；手机端的模型与力度显示与桌面同一条解析链；手机端也会记住每个模型的力度选择；非思考模型在边界情况下不再被下发思考档位。

- 安全：界面授权弹窗的应答需一次性凭证，本机其他进程无法仿冒"允许"；局域网监听模式下不能清空访问密码；Provider 配置文件落盘权限收紧为仅本人可读；额度查询与生图强制 https（本机回环除外）；T2 皮肤脚本的静态校验补上三种绕过形态。

- 会话修复与翻译：修复会话文件期间若有新消息写入，修复会放弃并提示重试而不是覆盖新内容；并行工具调用的历史切到 OpenAI 协议中转时不再被插入假桩；上下文"精确计算"回落为估算时如实标注，含图片会话的估算不再虚高数十倍；DeepSeek 思考模型的思考过程在界面正常显示；修复备份只保留最近 5 份。

- 其他：称呼里的 emoji 不再被截成乱码；问候语时段随时间自动刷新；Windows 安装器在覆盖安装前能正确结束旧版进程。

</details>

<details>
<summary><b>v0.2.318</b>(2026-08-20)· 优化 2 条 · 修复 8 条</summary>

**优化**

- 启动变快：此前应用启动时会在后台预读最近 16 个项目的会话列表，其中包含用户已在侧栏隐藏、界面上并不显示的项目。同时读取文件的并发数与系统后台线程数相同，导致该过程占满通道，用户正在等待的那次加载反而被排到后面。现在只预读可见项目（上限 8 个），实测预热耗时由 2596 毫秒降至 379 毫秒。

- 新建会话的默认工作目录跟随当前聚焦的窗格：分屏时在一个窗格中打开某项目的会话、于另一窗格新建，默认目录取前者所属项目。正在窗格中打开的项目即使已被隐藏也照常作为默认目录（与侧栏"正在使用的项目始终可见"一致）。

**修复**

- 平铺显示模式下会列出已隐藏项目的会话：隐藏操作不清除已加载的数据，而平铺列表此前不做隐藏过滤。现在拉取与显示使用同一份可见项目集合。

- 系统拒绝访问会话目录时，侧栏持续显示"加载会话…"且不出现任何说明；平铺模式下则显示为"暂无会话"，与真的没有会话无法区分。现在两种显示模式都明确说明原因，并提供打开系统设置的按钮（仅 macOS 提供该面板；Windows 与 Linux 显示对应的处理步骤）。

- 生图下载的地址校验放行了全部环回地址：上游返回指向本机任意端口的图片链接时，服务端会主动请求。现在仅当该链接与用户填写的接口地址同源时才放行，接入本机图像服务不受影响。

- 生图配置文件（含明文密钥）未列入受保护文件名单，可经通用文件接口读取与改写。已列入。

- 打开"更新 Claude Code"面板时可能在无确认的情况下启动一次全局安装；多端同时打开或连续点击会并发启动两次安装。现在续看进度与启动安装分为两个入口，并在解析安装方式前先占位。

- 网络不可达、使用旧缓存时，Claude Code 更新检查仍显示"已是最新版本"。现在明确说明本次未查询成功及缓存时间。

- 所有项目均被隐藏时，平铺模式的空白提示与分组模式不一致。

- 启动时从本地存储恢复的窗格焦点未按当前窗格数量夹紧，可能指向不存在的窗格。

</details>

<details>
<summary><b>v0.2.317</b>(2026-08-20)· 生图（设置坞 → 生图） 5 条 · 皮肤（主题与外观 → 皮肤） 6 条 · 称呼（设置 → 通用 → 称呼） 3 条 · 修复 1 条</summary>

**生图（设置坞 → 生图）**

- 与文本 Provider 完全分开，独立增删改；配置存 `~/.claude-gui/image-providers.json`，不写入 `settings.json`。

- 支持三种上游形态：OpenAI 图像接口、Gemini 图像接口，以及以 chat 接口返回图片的中转。

- 每个生图 Provider 各自填写接口地址、密钥、模型、尺寸与保存目录。保存目录必须是已存在且可写的绝对路径，三种不合规情况分别提示。

- 出图后自动落盘到该目录并在界面内预览，可在系统文件管理器中定位该文件。密钥不回显。

- 本功能在 0.2.313 落地，此前更新说明中只有一行概述。

**皮肤（主题与外观 → 皮肤）**

- 导入 zip / `.cguiskin` 皮肤包，或直接粘贴 `skin.json` 文本导入；可随时删除。

- 两种层级：T1 声明层只含 `skin.json` 与图片资源（颜色、圆角、阴影等 41 个变量，明暗各一套背景图）；T2 允许附带脚本，载入前经静态校验。

- 皮肤经 `data-cgui` 语义锚点定位界面元素（首批 40 个）。锚点承诺跨版本稳定，不依赖会随重构变动的类名。

- 面板内可复制 AI 提示词：把可用变量、图标语义名与锚点清单生成为一段提示词，交给 AI 直接产出皮肤包。

- 安全限制：解包前按清单拒绝符号链接、硬链接与路径穿越，并限制条目数与体积；SVG 按白名单清洗，拒 `script` 与外链；带脚本的皮肤经静态校验后才载入。

- 本功能在 0.2.289 落地。更新说明自 0.2.309 起才开始记录，因此此前从未介绍过。

**称呼（设置 → 通用 → 称呼）**

- 首页问候使用的名字，如「下午好，张三」。最多 20 字符，置空则显示默认文案。

- 存于服务端，所有设备共享。皮肤的问候模板可用 `{name}` 占位符引用它。

- 本功能在 0.2.289 落地，此前从未在更新说明中介绍过。

**修复**

- Windows 上「系统拒绝访问该文件夹」既认不出也指错地方：git 在 Windows 报的是 `Access is denied`（中文版「拒绝访问」），此前的判据一条都不匹配，会落进「未知错误」并显示无法据以操作的原始报错；即使匹配，给出的也是 macOS 的「完全磁盘访问」路径，而该设置面板在 Windows 上不存在。现在按平台分别给出处理步骤（Windows 指向「受控文件夹访问」与文件夹权限，Linux 指向属主与挂载状态），「打开系统设置」按钮仅在确有面板可跳转时显示。涉及 git 初始化、git 状态检测、会话列表三处。

</details>

<details>
<summary><b>v0.2.316</b>(2026-08-20)· 移除 1 条 · 修复 1 条</summary>

**移除**

- 上下文注入显示（0.2.314 引入）：实际使用中每一项各占一行堆在输入框上方，且不随回合结束消失；其中多数条目是 hook 输出而非有意义的注入内容。已整块移除。

**修复**

- 初始化 git 仓库失败时只显示 `Command failed`：超时、未安装 git、系统拒绝访问三种情况的原始错误信息完全相同，无法据此判断该做什么。现在分别说明原因，并给出对应的处理方式。

</details>

<details>
<summary><b>v0.2.315</b>(2026-08-20)· 修复 3 条</summary>

**修复**

- 在未安装代理的机器上切换 provider 报「无法解析 baseURL 主机名」：切换 provider 是纯本地操作，不应因一次 DNS 解析失败而被拒绝。解析不到的主机名后续请求本就发不出去，不构成安全风险；指向内网地址的仍然拒绝。

- 未提交 git 仓库的提示横幅在侧栏中被挤成竖排一列：改为文字与按钮分行显示，完整说明移至悬停提示。

- 系统拒绝磁盘访问时，会话列表显示为「暂无会话」，与真的没有会话无法区分：现在明确提示无法读取会话目录、会话文件没有丢失，并给出开启「完全磁盘访问」的路径。

</details>

<details>
<summary><b>v0.2.314</b>(2026-08-19)· 新增 4 条 · 修复 3 条</summary>

**新增**

- 上下文注入显示：每回合列出本次注入了哪些内容（CLAUDE.md / skills / agents）。数据取自本机代理层的真实请求，只显示分类不显示正文；使用官方订阅时请求不经过本机代理，因此不显示。

- 更新说明弹窗：安装新版打开后展示本次更新内容，完全离线（说明随安装包一起打包，不联网获取）。同时存在 Claude Code 更新提示时，本弹窗在其上层，关闭后再显示下层提示。设置 → 通用 → 「查看更新说明」可随时翻阅历史版本。

- Provider 额度查询密钥（可选）：OpenRouter 填入 management key 后可读取账户余额，不填时仅能读取该密钥的花费上限；MiniMax 的套餐额度接口可能要求订阅密钥。其余 provider 无需填写。

- 工具面板改为选项卡：MCP 服务器 / 插件 / 外部项目分页显示，不再纵向堆叠。页签选择记录在本设备。

**修复**

- 额度卡片在更换密钥后最长两分钟才生效：缓存与失败冷却此前只按 provider 区分，不识别密钥变化。现在换任一把密钥立即失效重查。

- 额度查询密钥超长时静默截断，导致该密钥永远认证失败且不提示原因。现在明确报错。

- 上下文注入的未知分类曾以首行内容作为标签，可能带出文件路径或消息正文。现在仅保留符合样板句特征的英文片段，其余显示为固定标签。

</details>

<details>
<summary><b>v0.2.313</b>(2026-08-19)· 新增 2 条 · 修复 1 条</summary>

**新增**

- 自定义生图面板：支持 OpenAI / Gemini / chat 三种同步协议；逐 Provider 填写接口地址、密钥、模型、尺寸与保存目录，出图自动落盘并在界面内预览，可在文件管理器中定位；生图配置独立存放于 `~/.claude-gui/image-providers.json`，不写入 `settings.json`。完整说明见 0.2.317 的「功能介绍」

- 第三方 provider 的余额与额度显示：探测式查询，结果进用量面板新卡片，额度偏低时在入口标红点

**修复**

- 生图与额度两条新链路的守卫补齐：出站地址加 SSRF 校验、OpenRouter 返回空条目不再被当成「额度为 0」、鉴权头透传的盲区补齐

</details>

<details>
<summary><b>v0.2.312</b>(2026-08-19)· 修复 1 条</summary>

**修复**

- 切换 provider 后模型徽章仍显示旧 provider 的模型，点开列表里却找不到这个模型

</details>

<details>
<summary><b>v0.2.311</b>(2026-08-19)· 优化 1 条</summary>

**优化**

- `max` 档折算改为按模型实测档位。原先一刀切降到 `xhigh`，使 `max` 档在多数中转站白给

</details>

<details>
<summary><b>v0.2.310</b>(2026-08-19)· 新增 1 条 · 修复 5 条</summary>

**新增**

- 思考强度按模型自适应：档位来源从家族正则换成与 dsh 同源的实测数据表

**修复**

- 思考强度自适应对真实用户零生效：读侧补上兜底预填，目录查询剥掉命名空间前缀

- 档位编辑器保存时不再清空用户手写的声明；能力表变化时自动回落

- 补齐数据表快照之后发布的模型档位（glm-5.3 / qwen3.8-max）

- Windows 兼容：生成脚本的动态 import 改用 file URL；数据表加载失败不再静默吞掉

- 手机端接上档位过滤，此前该问题在手机上原样存在

</details>

<details>
<summary><b>v0.2.309</b>(2026-08-19)· 修复 1 条 · 优化 1 条</summary>

**修复**

- 回合刻度指针在装机版（WKWebView）里位置偏移：按两内核的混合坐标口径重新换算，真机取证定案

**优化**

- README 主图更新到 CC-GUI 现状，改为展开设置坞的形态，面板一览无余

</details>

<!-- CHANGELOG:END -->

---

## 致谢

- **[cc-switch](https://github.com/farion1231/cc-switch)**(作者 [farion1231](https://github.com/farion1231))—— 优秀的 Claude Code 多 Provider 配置管理工具。CC-GUI 的「从 cc-switch 一键导入 Provider」功能与它对接,Provider 管理的设计也从中受益良多,特此感谢。

---

## 许可证

MIT,见 [LICENSE](LICENSE)。
