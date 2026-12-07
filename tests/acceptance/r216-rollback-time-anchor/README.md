# r216-rollback-time-anchor 验收套件

验证需求「回滚不再按发送设备(浏览器)的时钟定位会话记录截断点与文件快照」(依据 `.devflow/BRIEF-r216-rollback-time-anchor.md` 与 `.devflow/INTERFACE-r216-rollback-time-anchor.md`,黑盒)。

## 注意

- 假命令行的日志在 `.artifacts/runtime-data/home/fake-claude/`:`launch-<工作区名>.jsonl`(每次启动一行)、`stdin-<工作区名>.jsonl`(每读到一条标准输入消息一行)。
- 「仅回退消息」「回退消息和文件」在回退成功后会把这条消息再发一次,所以 P1 / P4 / P5 / P6 的断言都按「重发后」的结果写。
- r217 起回退改走命令行原生的截断式续接:会话记录不再被截断或改写,P1–P4、P7、P8、P10 与 A2、A3a/A3b、A7 的期望改成断言回退点文件(`~/.claude-gui/rewind-points/<会话号>.json`)、界面与重发时的续接参数;原 A1(附带前缀)与 A4(判不出本来就不在 → 404)已删。假命令行跟上真实命令行的续接参数与撤回控制请求(见 `helpers/fake-claude.mjs` 头部注释)。
- r228 起文件快照改用命令行原生备份:本套件的假命令行不做文件备份,页面发出的 `POST /api/sessions/:id/rewind-files`(预演 / 还原)与 `GET /api/sessions/:id/file-checkpoints`(检查点条目)由 Playwright 路由桩按接口 3.2.1 / 3.2.2 的形态应答(`helpers/runtime.mjs` 的 `installFileStubs`);真实的文件还原由 r228-native-checkpoint 套件另测。A5b(建检查点 400)与 P10 已退役;A6a / A6b 改为验 3.2.2 的条目与 3.2.6 的 410 停用;P5(发送前快照未完成)改为请求在途时回退,P9 改为列表里没有未写进记录的消息;不再有大目录询问。
