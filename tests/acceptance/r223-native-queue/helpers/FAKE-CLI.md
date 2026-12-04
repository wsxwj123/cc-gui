# 假命令行用法(r223-native-queue)

文件:`helpers/fake-claude.mjs`。从 r217-native-rollback 的假命令行复制扩展,按真实命令行 2.1.334 的实测(r223 方案阶段取样)模拟排队、合批、撤回、中断、进程登记。只说 stream-json,不连任何上游。

## 启动

```
node fake-claude.mjs --input-format stream-json --output-format stream-json --verbose --session-id=<编号> [--resume=<编号>] [--model <名>] [--effort <档>] [--permission-mode <档>]
```

- 家目录取环境变量 `HOME`:会话记录写 `$HOME/.claude/projects/<工作目录物理路径,非字母数字换成 ->/<会话编号>.jsonl`,进程登记写 `$HOME/.claude/sessions/`。
- 控制目录取 `CGUI_FAKE_CLAUDE_DIR`(默认 `$HOME/fake-claude`):放场景文件与各类日志。
- 初始模型:`--model` > 环境变量 `CGUI_FAKE_MODEL` > `claude-opus-5-5`。
- r217 的启动参数 `--resume-session-at`、`--resume-drops-turn` 及其校验原样保留(见文件头注释)。
- 工作目录含 `cgui-title` 的启动:页面起标题用,立刻回短标题,不写记录、不写登记。

## 往里推消息

标准输入每行一条 JSON。用户消息:

```
{"type":"user","uuid":"<编号>","priority":"later","message":{"role":"user","content":"文字或块数组"}}
```

| 情形 | 行为(取样) |
|---|---|
| 空闲时推 | 立刻 `queued`、`started`,单独成轮 |
| 回合中推 `priority:'later'` | 排队;这一轮结束后排着的 later 一起出队合成一轮 |
| 回合中推默认优先级(不带 priority,或 now / next) | 有工具边界:在边界并入当前轮;没有:这一轮结束后成轮,排在全部 later 之前 |
| 合批 | 同优先级、连续、非斜杠的消息合成一轮:会话记录写 N 行 `dequeue` + 一行提问(`uuid` 取最后一条,其余编号放 `mergedSendUuids`,内容按推入顺序换行拼接;块数组则块依次拼接)。默认优先级的几条之间同样合批(取样 E1b) |
| 斜杠命令(文字以 `/字母` 开头) | 把批次切开、单独成轮、顺序不变;本地命令,`num_turns` 0,不发模型请求 |
| 已出现过的编号(含撤回过的) | 整条丢弃:无生命周期、不写记录、不执行 |
| `runsAlone` 字段 | 忽略(取样 E11、E11b 显示它不改变合批) |

生命周期事件 `command_lifecycle`(字段 `command_uuid`、`state`):`queued`(收到即发)→ `started`(出队或被并入时)→ `completed`;被撤回或被中断的是 `cancelled`。顺序:并入的消息先于本轮结果 `completed`;本轮及合批的 `completed` 在结果之后。

## 消息文字里的记号

| 记号 | 作用 |
|---|---|
| `SLOW<秒>` | 第一次请求耗时(可带小数,如 `SLOW0.8`);期间可被中断。没有记号时一轮约 200 毫秒(`chunkCount`、`chunkIntervalMs`,见场景文件) |
| `TOOL` | 第一次请求之后出一次 Bash 工具调用 + 工具结果(工具边界),并入默认优先级的排队消息;之后第二次请求立即回复 |
| `BASHSLEEP<秒>` | 同 `TOOL`,但工具执行耗时这么久(期间可被中断;父进程被杀后也照常跑完) |

批次里任一条带记号即对整轮生效。回复文字固定为 `片段0001。` 一类(`textPrefix` 可加前缀)。

## 控制请求

| subtype | 行为 |
|---|---|
| `cancel_async_message`(`message_uuid`) | 还排着:应答 `{cancelled:true}`,生命周期 `cancelled`,会话记录写一行无内容的 `queue-operation/dequeue`。已开始 / 已完成 / 不存在:`{cancelled:false}` |
| `interrupt` | 应答 `{still_queued:[排着的编号]}`;被停那一轮写 `[Request interrupted by user]` 行(`rowSource:harness`),输出 `user`、错误结果(`error_during_execution`、`num_turns:2`、`errors` 带 `[ede_diagnostic]…`),随后该轮生命周期 `cancelled`;排着的消息自动合成一轮开始 |
| `interrupt` + `cancel_queued:true` | 应答 `{still_queued:[],cancelled:[编号…]}`;每条生命周期 `cancelled`,会话记录每条一行 `queue-operation/remove`(`reason:cleared_on_cancel`,带 `commandUuid`、`content`),先于中断标记行;不出队 |
| `set_model`(`model`) | 立即生效:当前这一轮工具边界之后的请求用新模型;输出一条 `isReplay` 的 `user`;回合结束后(空闲时立即)写 caveat / `/model` / stdout 三行本地命令记录 |
| `apply_flag_settings`(`settings.effortLevel`) | 思考强度从下一轮起生效(本轮开始时已取定) |
| `set_permission_mode`(`mode`) | 输出 `system/status`(`status:null`,带 `permissionMode`);之后的 init 与提问行用新档 |
| `initialize` 及其他 | 回成功空应答;场景 `hangInit:true` 时 `initialize` 不应答 |

## 输出与记录形态

- 每一轮:`system/init`(含 `model`、`permissionMode`、`claude_code_version:2.1.334`、完整能力表,其中 `interrupt_receipt_v1`、`interrupt_cancel_queued_v1`、`interrupt_send_now_v1`、`interrupt_requeue_taken_v1`、`msg_lifecycle_v1` 与取样一致)→ `system/status`(`status:'requesting'`,`user_message_uuids` 为本轮批次编号,并入后再发一条含并入编号的)→ 流式事件 → `assistant` → `result`。
- 每次请求实际用的模型写进 `stream_event` 的 `message_start`、`assistant` 输出与会话记录助手行的 `message.model`;会话记录助手行另有非标准字段 `fakeEffort`(这一轮开始时的思考强度)。
- 提问行附带 `promptSource`、`sentAtMs`、`rowSource:'local'`、`turnOrigin`、`turnPromptId`、`turnPosition`、`turnAttributionKey`;合批(2 条及以上)才有 `mergedSendUuids`。
- 并入:`queue-operation/remove`(`reason:absorbed_mid_turn`、`commandUuid`、`deliveryId`、`content`)+ `attachment`(`queued_command`,带 `source_uuid`、`delivery_id`、`hostsOwnTurn`)。
- 带块数组(含图片)的消息:入队记录不带 `content`,合批时块依次拼接。
- 每轮结束写 `last-prompt`(带 `leafUuid`);正常退出写 `cost-state`(一条消息都没收到则先写 `mode`)。

## 退出与登记

- 标准输入结束(含父进程被杀、输出管道断开):跑完手上这一轮与排着的消息再退出;管道断开不提前退出。最后一条结果是错误时退出码 1,否则 0。
- `SIGTERM` / `SIGINT`:不跑排着的消息,只追加 `cost-state`,删登记,退出码 143 / 130。`SIGKILL`:什么都不写,登记残留。
- 启动时写 `$HOME/.claude/sessions/<pid>.json`(`pid`、`sessionId`、`cwd`、`startedAt`、`version`、`peerProtocol`、`peerFeatures`、`kind`、`entrypoint`、`pidDomain`)与 `<pid>.<64位十六进制>.key`(内容 `{"peerToken":"FAKE-PEER-TOKEN-NOT-A-REAL-SECRET","pidDomain":"darwin"}`)。登记保留到排着的消息全部跑完,之后删除再退出。

## 环境变量与场景文件

| 开关 | 作用 |
|---|---|
| `CGUI_FAKE_CLAUDE_DIR` | 控制目录 |
| `CGUI_FAKE_MODEL` | 初始模型 |
| `CGUI_FAKE_KEEP_SESSION_REG=1` | 退出时不删登记,模拟「被强杀后登记残留」(推断,未取样) |

场景文件 `$CGUI_FAKE_CLAUDE_DIR/scenario.json`(每轮读一次,没写的取默认):`chunkCount`(3)、`chunkIntervalMs`(100)、`textPrefix`、`appendFile`(每轮往工作区该文件追加 `R:<文字>`)、`tool:true`(每轮都带工具边界)、`cancelPendingMs`(撤回应答 false,过这么久再 `cancelled`)、`rowDelayMs`(`started` 之后过这么久才写出队与提问行)、`noLifecycleCap`(`true` 时每次 `system/init` 的能力表里去掉 `msg_lifecycle_v1`,模拟不声明消息生命周期能力的旧版命令行;只改能力表,其余行为与生命周期事件照旧;第二批第 17、24 条的用例用)、`rejectWith`、`unknownOptionExit`、`hangInit`、`writeUuidLineOnExit`、`leaveRegistration`(同 `CGUI_FAKE_KEEP_SESSION_REG`)。

日志(控制目录下,按工作目录名分开):`launch-<目录>.jsonl`(每次启动一行,含 pid)、`stdin-<目录>.jsonl`(每条用户消息,含 priority)、`control-<目录>.jsonl`(每个控制请求)、`turn-<目录>.jsonl`(每轮的批次编号、模型、思考强度、是否有工具)。

## 推断,未取样

- `SIGTERM` 退出码 143、`SIGINT` 130;被中止时删登记。
- `CGUI_FAKE_KEEP_SESSION_REG` / `leaveRegistration` 开关本身(取样里强杀残留是真实现象,开关只是不用真杀进程)。
- 「最后一条结果是错误则退出码 1」:只有 E13 一个样本。
- `set_model` 的 `isReplay` 用户消息与三行本地命令记录的确切文字(取样只见到形态与 `Set model to` 字样)。
- 登记文件 JSON 在取样摘要里被截断,末尾还有以 `asksF` 开头的字段,字段名与值未知,假命令行没有写。
- 斜杠命令的输出内容(取样 E10a 是真实的上下文用量表,这里只是一句假文字)。
- 续接(`--resume`)后真实命令行会补一条合成的助手行与 `mode` 行(取样 E5br、E5cr),假命令行未模拟。
- 并入的附件行没有 `rendered` 提示文字;会话记录里没有取样里的各类 `attachment`(environment、model、skill_listing 等)、`api-request*`、`atis-latch`、`tools-used` 行。
- 回合被中断时已流出的片段不写成助手行(取样 E4 / E13 被停时模型还没出字)。
- 默认优先级消息在斜杠命令之后的合批边界、`now` / `next` 优先级的区别:取样没有。

## 自检

```
node tests/acceptance/r223-native-queue/selfcheck/run.mjs [场景编号 ...]
```

十个要求场景 E1、E1d、E3、E4、E5a、E5b、E12、E13、E14、E17b,另有六个附加场景 E1b、E7c、E10a、E15、E5c、E17c。约 20 秒。环境变量 `R223_KEEP=1` 保留临时目录,`R223_FAKE=<路径>` 换一个假命令行文件(验证自检能抓出改坏的实现)。
