# r180-npm12-allow-scripts 验收用例

验证「npm 安装 / 更新 Claude Code 的命令」会放行 `@anthropic-ai/claude-code` 的安装后脚本,装完自检,失败时给出补救命令。

## 一条命令跑全套

在仓库根目录执行(退出码 0 = 全过,非 0 = 有失败;逐条打印用例名与 ✔ / ✖):

```sh
node --test --test-force-exit --test-reporter=spec tests/acceptance/r180-npm12-allow-scripts/r180.acceptance.mjs
```

## 说明

- 只调用 `server/routes/version-check.js` 导出的 `installCmdFor` / `updateCmdFor`。
- 其他平台(darwin)的命令用 `bash -c` 真执行,`PATH` 最前面是假 npm(`fake-npm.sh`,三种模式 `strict` / `legacy` / `broken`,由环境变量 `FAKE_NPM_MODE` 切换,参数记到 `FAKE_NPM_LOG`)。
- Windows 的命令只核对返回的字符串,不执行。
- 每条用例自建临时目录并在结束时删除;导入模块前 `HOME` 与 `USERPROFILE` 已指向临时目录。
- 不联网、不启动应用、不运行真实 npm。
