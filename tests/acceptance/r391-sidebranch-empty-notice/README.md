# r391-sidebranch-empty-notice 验收套件

黑盒验收「provider 没有返回任何内容」空回复提示不再被非终态 result 误触发：

- T01：主回合流里先到一条带 `parent_tool_use_id` 的子代理 result（含 usage output_tokens=777），随后主回合继续输出正文——全程不弹空回复提示、正文正常、子代理用量不污染主回合用量行。
- T02：主回合先收到顶层空 result（去抖转空闲、下发非终态 done），随后同一进程被主回合活动复活继续输出思考与正文——不弹空回复提示、复活正文正常显示。
- T03：真正的终态空回复（模型正常结束且无任何内容）仍显示「provider 没有返回任何内容」提示及常见原因（回归 r178/r384）。
- T04：正常有内容的流式回复不弹提示、正文正常。

## 运行

```bash
bash tests/acceptance/r391-sidebranch-empty-notice/run.sh                 # Chromium（默认）
R391_BROWSER=webkit bash tests/acceptance/r391-sidebranch-empty-notice/run.sh
R391_FORCE_BUILD=1 bash tests/acceptance/r391-sidebranch-empty-notice/run.sh
```

端口段 6990–6999，隔离 HOME 与临时目录，退出按 PID 文件精确回收。夹具复用 r386 套件的隔离后端与假命令行；`helpers/fake-claude.mjs` 新增 `parent-result-first`、`empty-result-revive`、`normal-empty` 三种场景模式（均等待约 4.6s 以覆盖服务端 4s 去抖窗口后再复活续流）。
