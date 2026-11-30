# r217-native-rollback 验收套件

验的是:回退改走命令行原生的「从某条消息处另起分支」(不再由 CC-GUI 改写会话记录)、历史只显示当前分支、待生效回退点、撤回刚发出的消息。依据 `.devflow/BRIEF-r217-native-rollback.md` 与 `.devflow/INTERFACE-r217-native-rollback.md`,黑盒,不读实现。

## 怎么跑

```sh
bash tests/acceptance/r217-native-rollback/run.sh                                  # 全量
bash tests/acceptance/r217-native-rollback/run.sh -g 'A5'                          # 只跑某几条
PLAYWRIGHT_JSON_OUTPUT_NAME=/path/out.json bash tests/acceptance/r217-native-rollback/run.sh --reporter=line,json
R217_HOLD=1 bash tests/acceptance/r217-native-rollback/run.sh                       # 只起实例不跑用例
R217_WRITE_BASELINE=1 bash tests/acceptance/r217-native-rollback/run.sh -g 'A1 普通会话'  # 重写 A1 基准(只在改动前的代码上做)
```

run.sh 自己起隔离后端(6927)与 Vite 源码直出(6928),HOME 指到 `.artifacts/runtime-data/home`,后端套禁外网沙箱,PATH 最前面挂假命令行,收尾只杀自己记录的 pid。不要和别的验收套件同时跑,也不要同时跑两份。

## 文件

- `p-page.spec.mjs`:P1–P14,开页面(WebKit)。
- `a-api.spec.mjs`:A1、A4、A4b、A5、A5b、A8a、A8b、A9、A10、A11、A12a、A12b,走隔离后端的接口。
- `a-pure.spec.mjs`:A2、A3、A6、A7,直接导入接口 3.7 列出的导出函数,开发包 `getSessionMessages` 求期望的当前分支。
- `helpers/fake-claude.mjs`:假命令行(取样来源与场景开关见文件头)。`helpers/fixtures.mjs`、`runtime.mjs`、`common.mjs`、`pure.mjs`:夹具与共用函数。
- `baseline/a1-messages.json`:A1 的基准,在改动前的代码上取得,与代码一起提交。

## 约定

- 会话记录目录名按真实命令行的算法(非字母数字全部换成 `-`),开发包按工作目录找记录时才对得上。
- 接口 3.2「各入口成功之后做什么」:「仅回退消息」「回退消息和文件」成功后自动重发(P1/P3/P5/P7 用 `waitResend()` 严格断言,等不到即失败);「编辑后重发」点菜单只回填(P4);回到检查点成功后不重发、回退点留到下一次发送(P2/P9)。
- 纯函数用例临时切换 `HOME` / `CLAUDE_CONFIG_DIR` 到本套件的隔离目录,绝不读真实 `~/.claude`。
