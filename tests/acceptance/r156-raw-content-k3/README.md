# r156-raw-content-k3 验收用例

依据:`.devflow/r156-raw-content-k3-接口.md`(A1-A6、B、C、D1-D7、E1、F1,共 23 个用例;B / C / D7 按引擎拆开)。
只通过公开面验证:HTTP 状态码/响应头/正文、浏览器页面脚本看到的结果、服务日志行、配置文件内容。不 import 产品内部模块,不 mock 内部层,不读实现代码。

## 守卫与隔离(套件自带,不靠调用者自觉)

- 每个用例自己起一个后端 `node server/index.js`,假家目录在本目录 `.artifacts/<标签>-<随机>/home`;`HOME`、`USERPROFILE`、`CU_TEST_HOME` 都指向它。
  `NODE_OPTIONS` 带两个预加载:`tests/unit/q8-helpers/no-outbound.mjs`(禁外连)与 `tests/unit/q8-helpers/cu-preload.mjs`(把电脑操控的家目录指到假目录)。
  子进程环境里删掉 `ANTHROPIC_*`、`CLAUDE_CODE_OAUTH_TOKEN`、所有 `*_proxy`、`CU_ALLOW_*`、`CGUI_TAURI`、`HOST`、`TUNNEL_HOSTNAME`、`PORT`(再显式设置)。
- 端口只用 6700-6999 里空闲的,硬拒 6677 / 6689 / 6710;起服务后用 `lsof` 核对监听者就是刚起的 pid;杀进程只按自己记录的 pid(先 SIGTERM 再 SIGKILL),杀完核对端口已释放。
  进程退出钩子与 `global-teardown`(按 pid+启动时间双重核对)兜底;收尾若发现本套件记录过的 pid 仍在监听,套件失败。
  撞车(别的会话刚好占了选定的端口)表现为 `ENVIRONMENT_BLOCKED: 实例没起来或端口被别人占了`,重跑即可。
- 真实授权文件守卫:`global-setup` 对 `~/.claude-gui/cu-runtime/grants.json` 只记 `stat`(mtime+size,不读内容),`global-teardown` 对比,变了就抛错。
- WS 帧内容不打印、不落盘。浏览器用例不用 Playwright 的 route 拦截发往被测后端的请求。
- Chromium 一律用完整版新无头 `channel: 'chromium'`(默认的 headless-shell 与 Playwright 的 WebKit 没有 PDF 查看器)。
- MP4(H.264)与 WebM(VP8)夹具是 `helpers/media-fixtures.mjs` 里的 base64 常量(ffmpeg 一次性生成),运行时不依赖 ffmpeg;WAV、PDF 由 Node 现场生成。
- 依赖都已在仓库里,套件不装任何东西:`node_modules/@playwright/test`(含 chromium、webkit)、`node_modules/ws`、`client/node_modules/vite`。

## 与接口文件的差异(写明,不悄悄改)

- D4:接口文件第 0 条第 6 项说"隔离实例没有前端构建产物,非 /api 路径都是 404",所以 D4 原文要求那 8 个路径返回 404。
  本工作树里 `client/dist` 是一个软链,后端会托管前端,这 8 个路径实际回前端页(200,text/html),修复前后都一样。
  所以 D4 的断言改成:不是 403、正文没有来源拒绝文案、与"不带 Sec-Fetch-Site 的对照请求"状态码和类型相同。
  在没有 `client/dist` 的环境里对照就是 404,这条同样强制 404;实际观测值写在 Playwright 报告的用例注解里。
  这 8 个路径不是来源拒绝这一要点(K3 的作用范围与路由对 /api 的认定一致)没有放松。

## 没覆盖的

- Firefox、Windows 真机;真实 Tauri 壳(WKWebView)里的页面(用 Playwright 的 WebKit 近似);Chrome 正式版(只测 Playwright 的完整版 Chromium)。
- 真实 Cloudflare 隧道;E1 的内部异常只用"只读 network.json + 缺 tokenSecret"这一种黑盒触发方式,别的内部异常来源测不到。
- 读文件接口的完整 Range 边缘语义（如多区间回退、416 越界、If-Range、并发限流等，由 `r330-office-media-local-preview` 套件覆盖；本套件 A1/A5 已按 r330 新契约同步校验单区间 `Range: bytes=0-1` 返回 `206` 与安全头一致）。
- F1 只检查 `client/vite.config.js`、`client/package.json`、根 `package.json` 的 scripts;不检查其他启动脚本、环境变量(例如 `VITE_*` 或 CLI 之外的 host 设置)。
- 其余 4xx/5xx 的响应头(错误应答是否也带 nosniff 接口文件没要求,不测)。

## 主会话修订(2026-11-06,开发交卷后;原因都是接口文件写得不准,不是产品问题)

- D4:接口文件把 `/api//health` 列成"不是来源拒绝"的对照。实测 `/api` 的挂载匹配也认 `/api//health`(余下的 `//health` 没有路由接),
  K3 对它回 403。任务书对 K3 的口径是"对 `/api/*` 一律拒",这种写法属于被拒的一组,所以把它从对照里挪到"照样 403"的一组。`//api/health`(以双斜杠开头)不属于 `/api` 挂载,仍在对照里。
- D7:拒绝日志的每个字段会被截到 200 字符(r155 定下的口径,接口文件漏写)。本工作树路径长,读文件地址有 241 字符,放在末尾的 `probe=<标签>` 被截没,8 个标签都匹配不到。
  把 `probe` 标记移到查询串最前面;断言本身(每个标签至少一行 `origin=null … rule=no-origin-sfs-veto`、同源对照没有该规则的行)没有任何放松。
- 以上修订的锁定前基线:原锁 tag 在 11befac53;修订后重锁。

## r330 契约同步（2026-12-28，依据 `.devflow/r330-office-media-local-preview-接口.md`）

- A1 / A5：`/api/files/read?raw=1` 新增单区间 `Range` 支持，将 `Range: bytes=0-1` 的状态码断言由 `200` 更新为 `206` 并补充 `Content-Range`、`Content-Length: 2` 与前 2 字节载荷校验；`HEAD` 仍为 `200` 且空正文；`X-Content-Type-Options: nosniff`、`Content-Security-Policy: sandbox`（及 PDF 不带 CSP）安全防线断言全部保留。
- A3 / A4：`.ogg` 映射同步为 `audio/ogg`，`.ogv`（`video/ogg`）、`.flac`（`audio/flac`）、`.aac`（`audio/aac`）纳入 A3 已映射音视频组；A4 保留 `.html`/`.xml`/`.txt`/`Makefile` 等未映射类型按 `application/octet-stream` 下发。

