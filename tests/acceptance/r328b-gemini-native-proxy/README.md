# r328b-gemini-native-proxy 黑盒验收测试套件

本套件依据 `r328b-gemini-native-proxy` 纯黑盒接口契约（R4）编写，共 **29 条**纯黑盒验收用例（`T01–T29`），零内部模块导入、零内部 mock，全部通过真实隔离 `server/index.js` 子进程、公开 HTTP API、隔离本机原生 Gemini 代理端口与 `127.0.0.1` 外部 mock 上游 HTTP/HTTPS 服务验证。

- **严格端口隔离**：所有隔离后端、隔离原生 Gemini 代理、隔离 OpenAI/Anthropic 代理与外部 mock 上游端口均在 `6741–6769` 区间动态探测分配，硬拒受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`；macOS 上对隔离 `server/index.js` 子进程额外叠加 `sandbox-exec` 出站屏蔽。
- **独立临时目录与 PID 清理**：临时 `HOME` / `USERPROFILE` / `TMPDIR`、日志与 PID 文件统一置于系统临时目录 `/private/var/tmp/cgui-r328b-*`（非 macOS 回退 `os.tmpdir()`），退出时按记录的 PID 彻底回收子进程并清理目录，不在 `tests/acceptance/` 内留存任何产物。
- **零外网依赖**：官方域 `googleapis.com` 鉴权锁死场景通过本机临时自签 CA 与 `127.0.0.1` HTTP `CONNECT` + TLS mock 隧道在离线环境完成验证。

## 运行命令

```bash
# 列出全部 29 条用例清单（不启动服务进程）
bash tests/acceptance/r328b-gemini-native-proxy/run.sh --list

# 全量运行（29 条）
bash tests/acceptance/r328b-gemini-native-proxy/run.sh

# 按用例名筛选运行（支持 --filter 或透传 --test-name-pattern）
bash tests/acceptance/r328b-gemini-native-proxy/run.sh --filter T15
bash tests/acceptance/r328b-gemini-native-proxy/run.sh --test-name-pattern=T20

# 单独运行某个测试文件
bash tests/acceptance/r328b-gemini-native-proxy/run.sh tests/acceptance/r328b-gemini-native-proxy/01-lifecycle-ports-and-crud.test.mjs
```

## 文件说明

| 文件 | 用例 | 覆盖内容 |
| :--- | :--- | :--- |
| `01-lifecycle-ports-and-crud.test.mjs` | `T01–T06` | 代理生命周期、动态端口与环境变量兼容、受保护端口拦截回落、存量回归守卫、`gemini-native` 预设与 CRUD、安全边界（禁 query/hash、`bareModel`、SSRF、禁重定向、`32/16/24 MiB` 限流、请求头白名单） |
| `02-protocol-and-schema.test.mjs` | `T07–T13` | 双向协议主路径、多模态图片/PDF 与非白名单/URL 降级、工具 Schema 18 字段白名单投影、多轮 `functionCall`/`functionResponse` 配对与重排补桩降级、SSE 鲁棒解析与 `usageMetadata` 累计覆盖、惰性写头门槛与 `invalid_tool_args`、思考配置映射 |
| `03-thought-signature-and-thinking.test.mjs` | `T14–T18` | `thinking` 块形态与非阻塞流、`thoughtSignature` 跨轮与空文本尾 part 保真、跨重启 `0600` 持久化索引与并发防碰撞、跨 Provider 省略裸思考与 `skip_thought_signature_validator` 注入、切回第三方 Anthropic 透传代理自愈 400 |
| `04-auth-failover-and-degrade.test.mjs` | `T19–T24` | 官方域恒锁 `x-goog-api-key` 禁回退、非官方中转 `401/403` 回退 `Bearer` 与缓存/重探/不双记账、5 维 400 降级与复合总往返上限 6、错误分类（`ErrorInfo`/`RetryInfo`/日配额/数组与 SSE 错误体）、多 Key 轮换池与全池脱敏、响应头超时 `headers_timeout` |
| `05-models-test-count-and-prefs.test.mjs` | `T25–T29` | `/models` 翻页去重过滤落盘与 `/api/provider/fetch-models`、基址版本段补 `/v1beta` 与 `/openai` 保留、`/api/custom-providers/test` 最小探测、`:countTokens` 原生探测与 10m 熔断回落估算、禁用响应压缩偏好 |
