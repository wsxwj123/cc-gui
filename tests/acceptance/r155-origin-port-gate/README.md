# r155-origin-port-gate 验收用例(后端对浏览器 Origin 的"站点=主机名+端口"校验)

依据:`.devflow/r155-origin-port-gate-接口.md`(22 条行为 O1-O22,O15 预留不写;O19、O20 各按 chromium / webkit 拆成两个用例,共 23 个用例)。
只通过公开面验证:HTTP 状态码/响应头/正文、WebSocket 握手结果、浏览器页面脚本看到的结果、服务日志行。不 import 产品内部模块,不 mock 内部层。

## 守卫与隔离(套件自带,不靠调用者自觉)

- 每个用例自己起一个后端 `node server/index.js`,假家目录在本目录 `.artifacts/<标签>-<随机>/home`;`HOME`、`USERPROFILE`、`CU_TEST_HOME` 都指向它。
  `NODE_OPTIONS` 带两个预加载:`r128-checkpoint-perf/helpers/no-outbound.mjs`(禁外连)与 `tests/unit/q8-helpers/cu-preload.mjs`(把电脑操控的家目录指到假目录,
  否则后端启动清理授权文件会改到真实 `~/.claude-gui/cu-runtime/grants.json`)。子进程环境里删掉 `ANTHROPIC_*`、`CLAUDE_CODE_OAUTH_TOKEN`、所有 `*_proxy`、`CU_ALLOW_*`、`CGUI_TAURI`、`HOST`、`TUNNEL_HOSTNAME`、`PORT`(再按用例显式设置)。
- 端口只用 6700-6999 里空闲的,硬拒 6677 / 6689 / 6710;起服务后用 `lsof` 核对监听者就是刚起的 pid;杀进程只按自己记录的 pid(先 SIGTERM 再 SIGKILL),杀完核对端口已释放。
  进程退出钩子与 `global-teardown`(按 pid+启动时间双重核对)兜底;收尾若发现本套件记录过的 pid 仍在监听,套件失败。
- 6700-6999 可能被其他会话并行的测试占用:选端口时已避开当前监听的端口,但"选定到真正监听"之间有极小的撞车窗口;
  撞车表现为 `ENVIRONMENT_BLOCKED: 实例没起来或端口被别人占了`,重跑即可。收尾只对本套件记录过的 pid 判残留,别的会话的监听只作提示、绝不会被杀。
- 真实授权文件守卫:`global-setup` 对 `~/.claude-gui/cu-runtime/grants.json` 只记 `stat`(mtime+size,不读内容),`global-teardown` 对比,变了就抛错并写出前后值。
- 登录限速:每个实例里"错误密码"登录最多 3 次(实际 O5 每实例 2 次、O20 每实例 2 次);证明"处理器执行了"优先用正确密码。
- WS 帧内容不打印、不落盘,只计数。浏览器用例不用 Playwright 的 route 拦截发往受害实例的请求。
- 局域网用例(O16、O21)会让隔离实例(O21 还有一个静态页服务)短暂绑 `0.0.0.0`(已知随机密码,用户已同意);用例结束、`finally`、进程退出钩子里都会杀掉并核对端口释放。
  本机没有 `en*` 网卡的非内部 IPv4 时,这两条标记为跳过并写明原因(不会默默通过)。
- 依赖都已在仓库里,套件不装任何东西:`node_modules/@playwright/test`(含 chromium、webkit)、`node_modules/ws`、`client/node_modules/vite`。

## 没覆盖的

- Firefox、Windows 真机;真实 Tauri 壳(WKWebView)里的页面(用 Playwright 的 webkit 近似)。
- 真实 Cloudflare 隧道(用伪造的 CF 头模拟);IPv6 局域网地址;多网卡/VPN 下的局域网 IP 选择。
- "跨协议 + 默认端口 + 不带自报"的放行现状(已知局限,接口文件明确不给弱点上锁);无 Origin 的跨站 GET(另立项);非浏览器伪造 `Sec-Fetch-Site: same-origin` 被放行(设计如此)。
- 后端内部异常时的处理(黑盒触发不了);限速(429)本身的行为。
- O14 里 `host=`、`path=` 字段的具体取值只验"符合格式",不验内容(接口文件没规定);`rawHost`/`sfs` 只验缺省时为字面量 `null`。
- O14 中"无 Host 且带 cross-site → sfs-veto"一条,是按接口文件写的判定先后(bad-origin → sfs-veto → no-host → site-mismatch)推出来的,文件里没有直接举例。
