# r360-mcp-installer-hardening 黑盒验收测试套件

本套件仅依据 `.devflow/r360-mcp-installer-hardening-接口.md` 编写，覆盖内置 MCP 一键安装全链路（随包运行时准备与验核 CLI、内置模板与前置校验、密钥遮罩、OAuth `needs-auth` 引导、代理探测/清理/脱敏、无代理国内镜像回退、企业私服保护、Windows 原生执行与安全防注入、公网受限分级隔离），共 **25 条**纯黑盒用例（`T01–T25`，与接口契约 25 条行为一一对应）。

- **零内部导入**：仅通过对外 CLI、隔离后端 HTTP 接口、外部环境变量、配置文件与真实浏览器界面驱动测试，不导入 `server/` / `client/` / `scripts/` 内部模块，不 mock 内部层。
- **端口与网络硬隔离**：动态探测 `6861–6899` 空闲端口，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；macOS 下利用 `sandbox-exec` 收紧隔离后端进程出站，屏蔽公网与宿主机代理端口干扰，全套件离线可控。
- **临时产物隔离**：临时 `HOME`、日志与 PID 文件统一写入 `/private/var/tmp/cgui-r360-*`（非 macOS 回落 `os.tmpdir()`）；Playwright 产物输出到主仓 `.devflow/pw-results-r360/test-output`，退出时按 PID 文件精确清理，`tests/acceptance/` 下零残留。

## 运行命令

```bash
# 查看全部 25 条用例清单
bash tests/acceptance/r360-mcp-installer-hardening/run.sh --list

# 全量运行（CLI + API + UI）
bash tests/acceptance/r360-mcp-installer-hardening/run.sh

# 仅跑 CLI + API 用例（node:test）
bash tests/acceptance/r360-mcp-installer-hardening/run.sh --api-only

# 仅跑 UI 用例（Playwright）
bash tests/acceptance/r360-mcp-installer-hardening/run.sh --ui-only

# 按编号或关键字筛选（支持 --filter / --test-name-pattern / -g 及参数透传）
bash tests/acceptance/r360-mcp-installer-hardening/run.sh --filter T18
bash tests/acceptance/r360-mcp-installer-hardening/run.sh --api-only --test-name-pattern=T03
```

## 文件与用例分布

| 文件 | 用例编号 | 覆盖行为 |
| :--- | :--- | :--- |
| `01-cli-bundled-runtime.test.mjs` | `T01–T04` | 行为 1–4：macOS 普通拷贝 + ESM 极简 PATH 可执行、`--verify-only` 正向与零 `corepack`、拒绝符号链/解引用残骸/篡改 `npx-cli.js`、`--verify-only --smoke` 正负向烟测 |
| `02-api-mcp-runtime-proxy-mirror.test.mjs` | `T05, T16–T20` | 行为 5, 16–20：损坏旧随包不遮蔽系统 `npx` 且保留随包 `uvx` 兜底、代理清理与凭据脱敏、拒认非 HTTP/普通 Web 端口并强制注入回环 `NO_PROXY`、无代理自动国内镜像重试零配置污染、企业私服绝不被覆盖、终局错误零重试 |
| `03-api-mcp-crud-oauth-security.test.mjs` | `T14–T15, T21–T24` | 行为 14–15, 21–24：静态 `Authorization` 与非 OAuth `401` 不误判 `needs-auth`、含空格/单引号/空串/尾部反斜杠参数无损往返、Windows 原生 `node.exe`/`uvx.exe`/失效旧路径自愈/`cmd.exe` 元字符拦截（非 `win32` 显式 `Windows-only` skip）、全链路 400/404/409 与 500 `[REDACTED]` 脱敏 |
| `04-ui-mcp-installer.spec.mjs` | `T06–T13, T25` | 行为 6–13, 25：Zotero 干净上游与本地/Web 切换清凭据、随包 `uv` 无缺 `uv` 横幅且保留 `mcp<2`、Filesystem 空/非法路径双层拦截与含空格目录落盘、Tavily 密钥掩码/阻断与 `allowIncomplete` 占位保存跳过自动探测、OAuth `needs-auth` 卡片与「立即去登录」触发 `POST /login`、公网受限 9 项接口分级隔离与前端按钮禁用 |
