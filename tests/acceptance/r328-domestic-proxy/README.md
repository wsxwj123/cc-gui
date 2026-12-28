# r328-domestic-proxy 黑盒验收测试套件

本套件覆盖 `r328-domestic-proxy-hardening` 的全部 6 大能力与安全/错误契约，共 **28 条**纯黑盒用例（`T01–T28`），通过公开 HTTP API、隔离本地代理公开入口与真实 HTTP/SSE 协议验证。

- **严格端口隔离**：所有隔离后端、隔离假上游与隔离代理端口均在 `6771–6799` 区间动态探测分配，硬拒受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`；macOS 上为隔离 `server/index.js` 子进程额外叠加 `sandbox-exec` 出站屏蔽。
- **独立临时目录**：`HOME` / `USERPROFILE` / `TMPDIR` 与日志/PID 文件全部置于 `/private/var/tmp/cgui-r328-*`，退出时仅按自身记录的 PID 清理子进程并删除临时目录，不在 `tests/acceptance/` 内留存任何产物。
- **不导入内部模块**：不导入任何内部实现工具，不 mock 内部层，不断言内部状态；仅调用 `server/index.js` HTTP 入口与两路代理的公开启停/配置入口。

## 运行命令

```bash
# 全量运行（28 条）
bash tests/acceptance/r328-domestic-proxy/run.sh

# 透传参数给 node --test（例如按用例名筛选或指定 reporter）
bash tests/acceptance/r328-domestic-proxy/run.sh --test-name-pattern=T06
bash tests/acceptance/r328-domestic-proxy/run.sh --test-reporter=spec

# 单独运行某个测试文件
bash tests/acceptance/r328-domestic-proxy/run.sh tests/acceptance/r328-domestic-proxy/01-tool-schema-sanitize.test.mjs
```

## 文件说明

| 文件 | 用例 | 覆盖内容 |
| :--- | :--- | :--- |
| `01-tool-schema-sanitize.test.mjs` | `T01–T04` | 工具 Schema 净化、`$defs`/RFC 6901/循环与原型键、联合类型/组合词/`array.items`、透传代理不变量 |
| `02-tool-args-and-think.test.mjs` | `T05–T10` | 工具参数 JSON 安全修复与严格失败闭合（未开流/已开块）、`<think>` 跨分片/代码块/空白/双通道 |
| `03-ollama-num-ctx.test.mjs` | `T11–T14` | Ollama 原生 `/api/chat` 与 `options.num_ctx` 注入、优先级、400/422 剥离、404 区分、地址安全与通用端点隔离 |
| `04-error-classification-and-timeout.test.mjs` | `T15–T19` | 上游 14 类错误分类、智谱 `1301`、脱敏截断与禁重定向、`r309` 响应头超时与单 Key 转发回归 |
| `05-key-pool-api-and-runtime.test.mjs` | `T20–T28` | 多 Key 池 CRUD/掩码/校验、Origin 换源 `409`、权限 `0600`/拒读、独立观测/重置端点、轮换/冷却/熔断/脱敏/稳定性 |
