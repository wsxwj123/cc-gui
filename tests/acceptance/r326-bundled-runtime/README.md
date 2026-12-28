# r326-bundled-runtime 黑盒验收测试套件

本套件仅依据 `.devflow/r326-bundled-runtime-toolchain-接口.md` 编写，覆盖内置核心运行环境的准备/校验 CLI（`scripts/prepare-bundled-runtime.mjs`）、归档解压与下载安全、离线无网启动回退，以及 `GET /api/env-check` 与 `GET /api/diagnostics/local` 的对外契约，共 **24 条**黑盒用例（`T01–T16` CLI/锁文件/归档安全 + `T17–T24` HTTP 接口/隔离/跨平台）。

- **零内部导入**：仅通过子进程调用 CLI 与 HTTP 请求调用隔离后端，不导入 `server/` 等内部模块。
- **端口隔离**：隔离后端动态探测空闲端口严格限制在 `6741–6769`，严禁触碰 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`；本地 HTTPS 夹具服务使用内核分配端口 `0`。
- **临时产物隔离**：全部临时目录、TLS 证书、缓存、恶意归档与日志落在 `/private/var/tmp/cgui-r326-*`，不向 `tests/acceptance/` 写入任何临时文件。

## 运行命令

```bash
bash tests/acceptance/r326-bundled-runtime/run.sh
```

透传参数给 `node --test`（兼容 `gate.sh`）：

```bash
bash tests/acceptance/r326-bundled-runtime/run.sh --test-name-pattern=T17
```

输出 junit 报告（写到套件目录外）：

```bash
R326_JUNIT=/private/var/tmp/cgui-r326-junit.xml bash tests/acceptance/r326-bundled-runtime/run.sh
```

## 前置条件与夹具说明

- 宿主机需具备 `node` 与 `openssl`（用于生成测试期临时自签名 CA 与本地 HTTPS 证书，通过标准环境变量 `NODE_EXTRA_CA_CERTS` 授信，不关闭 TLS 校验）。
- 测试夹具通过 `--lock-file` / `--cache-dir` / `--out-dir` 注入临时锁文件与归档；`prepare-cli.test.mjs` 中的 `makeLockFile()` / `makeManifest()` 集中定义测试期望的锁文件与清单结构（对应接口文档 1.1 / 1.2 节语义）。
- 涉及真实 NTFS Junction/重解析点、Windows `.zip` 扩展属性、`CLAUDE_CODE_GIT_BASH_PATH` 优先级及 NSIS 安装器行为的实机用例（`T23`），在非 `win32` 平台通过 `t.skip('Windows-only')` 显式跳过。
