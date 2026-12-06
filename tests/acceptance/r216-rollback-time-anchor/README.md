# r216-rollback-time-anchor 验收套件

验证需求「回滚不再按发送设备(浏览器)的时钟定位会话记录截断点与文件快照」(依据 `.devflow/BRIEF-r216-rollback-time-anchor.md` 与 `.devflow/INTERFACE-r216-rollback-time-anchor.md`,黑盒)。

## 怎么跑

```sh
bash tests/acceptance/r216-rollback-time-anchor/run.sh                                  # 全量(含页面用例,约 25–30 分钟)
bash tests/acceptance/r216-rollback-time-anchor/run.sh --reporter=line,json              # 额外参数原样转给 npx playwright test
PLAYWRIGHT_JSON_OUTPUT_NAME=/某路径/out.json bash .../run.sh --reporter=line,json        # JSON 结果落文件
bash .../run.sh -g 'A3'                                                                  # 只跑某几条(按标题过滤)
R216_HOLD=1 bash .../run.sh                                                              # 只起隔离实例,不跑用例(调试)
```

`run.sh` 自己起隔离后端(6923)与 Vite 源码直出的前端(6924),跑完只按 `.artifacts/pids` 里记录的进程号收尾。不要与别的验收套件同时跑,也不要同时跑两份。

## 文件

- `p-page.spec.mjs`:页面用例 P1–P9(WebKit;P10 旧检查点按时间回到,r228 起退役)。P1–P4 各按 5 种页面时钟偏差(无偏差 / 慢 5 秒 / 慢 2 分钟 / 快 1 秒 / 快 2 分钟)参数化。
- `a-api.spec.mjs`:接口与纯函数用例 A1–A8(A5b 已退役)(不开页面)。
- `helpers/fake-claude.mjs`:假命令行,照真实命令行 2.1.331 的会话记录形态(入队记录 → 出队记录 → 提问行,提问行编号取自标准输入消息的 uuid;已出现过的编号整条忽略)。
- `helpers/fixtures.mjs`、`helpers/runtime.mjs`:夹具(随机 UUID 会话、系统临时目录下的工作区)、页面时钟偏差、回退菜单与检查点时间线的操作。
- 页面时钟偏差:初始化脚本平移页面里的 `Date.now()` 与不带参数的 `new Date()`,时间照常流逝;后端与假命令行不受影响。

## 注意

- 假命令行的日志在 `.artifacts/runtime-data/home/fake-claude/`:`launch-<工作区名>.jsonl`(每次启动一行)、`stdin-<工作区名>.jsonl`(每读到一条标准输入消息一行)。
- 「仅回退消息」「回退消息和文件」在回退成功后会把这条消息再发一次,所以 P1 / P4 / P5 / P6 的断言都按「重发后」的结果写。
- r217 起回退改走命令行原生的截断式续接:会话记录不再被截断或改写,P1–P4、P7、P8、P10 与 A2、A3a/A3b、A7 的期望改成断言回退点文件(`~/.claude-gui/rewind-points/<会话号>.json`)、界面与重发时的续接参数;原 A1(附带前缀)与 A4(判不出本来就不在 → 404)已删。假命令行跟上真实命令行的续接参数与撤回控制请求(见 `helpers/fake-claude.mjs` 头部注释)。
- r228 起文件快照改用命令行原生备份:本套件的假命令行不做文件备份,页面发出的 `POST /api/sessions/:id/rewind-files`(预演 / 还原)与 `GET /api/sessions/:id/file-checkpoints`(检查点条目)由 Playwright 路由桩按接口 3.2.1 / 3.2.2 的形态应答(`helpers/runtime.mjs` 的 `installFileStubs`);真实的文件还原由 r228-native-checkpoint 套件另测。A5b(建检查点 400)与 P10 已退役;A6a / A6b 改为验 3.2.2 的条目与 3.2.6 的 410 停用;P5(发送前快照未完成)改为请求在途时回退,P9 改为列表里没有未写进记录的消息;不再有大目录询问。
