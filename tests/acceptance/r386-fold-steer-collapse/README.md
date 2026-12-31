# r386-fold-steer-collapse 验收套件

黑盒验收「思考和工具调用」折叠条在两个场景下的展开状态：

1. 流式回复进行中发送并入消息（steer）时：原本折叠的保持折叠、用户点开的保持展开、手动折叠的保持折叠、并入后新出现的组默认折叠（含并入待吸收期间继续输出、吸收后锚点冻结的情况）。
2. 回复完成后：所有折叠条自动折叠（不论流式期间点开、点开又折叠或未操作）；完成后手动点开的状态在切走会话再切回后保持。

## 运行

```bash
bash tests/acceptance/r386-fold-steer-collapse/run.sh                 # Chromium，默认
bash tests/acceptance/r386-fold-steer-collapse/run.sh --filter T02    # 只跑某条
R386_BROWSER=webkit bash tests/acceptance/r386-fold-steer-collapse/run.sh
R386_FORCE_BUILD=1 bash tests/acceptance/r386-fold-steer-collapse/run.sh  # 重建 client/dist
```

端口段 6941–6949（自动探测空闲端口），隔离 HOME 与临时目录，退出按 PID 文件精确回收。

## 夹具

`helpers/` 复用 r361a 套件的隔离后端与假命令行（`fake-claude.mjs` 新增 `fold-multi` 模式）：

- `fold-multi`：第一条 assistant 消息输出两组「思考 + Read」（`FOLD_PRE_READ_1.txt` / `FOLD_PRE_READ_2.txt`，中间隔着正文 `FOLD_PRE_TEXT`），写出 `fold-pre-ready` 标志；收到并入后（可选 `foldPendingBlocks` 在吸收前继续输出待吸收组，`fold-absorb` 闸门放行吸收）写出 `system/status(user_message_uuids)` 并输出并入后的新组（`FOLD_POST_READ_1.txt`，`fold-post-ready` 标志）；放行 `finish` 闸门后流出正文 `FOLD_POST_FINAL_TEXT` 收尾。不发送并入时放行 `finish` 后以正文 `FOLD_NO_STEER_FINAL_TEXT` 收尾。
- 套件只看页面公开状态：`[data-work-group]` 的 `data-work-group-state`、`[data-work-group-head]` 的 `aria-expanded` 与头行文案。

## 用例

| 用例 | 行为 | 覆盖 |
|---|---|---|
| T01 | 行为 1（回归） | 无人点开时并入：原本折叠的保持折叠，并入后新组默认折叠 |
| T02 | 行为 2、3 | 并入前手动点开第一组、点开再折叠第二组：并入后第一组保持展开、第二组保持折叠、并入后新组默认折叠 |
| T04 | 行为 1、2、3 | 并入待吸收期间继续输出一组、随后吸收（锚点冻结后块归入前段）：用户点开的保持展开，待吸收期间的新组与吸收后的新组均折叠 |
| T03 | 行为 5 | 经过并入的回合完成后，之前点开过的组与并入后的新组全部自动折叠 |
| T05 | 行为 5 | 流式中点开一组，回复完成后自动折叠 |
| T06 | 行为 5 | 流式中点开又折叠、未操作的组，完成后全部折叠 |
| T07 | 行为 6 | 完成后手动点开 → 切走会话再切回仍展开；再点折叠 → 切回仍折叠 |
| T08 | 行为 7 | 中途点「停止」保留的半截回复收尾后全部折叠，之后手动点开有效 |
| T09 | 行为 8 | 已完成的旧会话（历史回合）默认折叠，手动点开有效 |
