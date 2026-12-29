# r353-weather-quotas-and-fast-pages 纯黑盒验收测试套件

面向 `r353`（首页自动天气、70 家内置 Provider 额度补齐、全站页面提速与常用生图官方预设）的独立纯黑盒验收测试套件，严格依据 `.devflow/BRIEF-r353.md` 与 `.devflow/INTERFACE-r353.md` 编写，零内部模块导入、零内部层 Mock。

## 套件结构（共 29 条用例：API 20 条 + UI 9 条）

- **后端 API 黑盒验收（`node:test`，20 条）**：`01-api.test.mjs`
  - `T01–T04`：M1 首页实时天气默认开启、合法/非法参数 `400 INVALID_INPUT`、关闭态零外联、本机自动/手填响应白名单与公网受限态隔离
  - `T05–T09`：M2 70 家内置 Provider 分类与 `/api/custom-providers` 元数据、`?providerId=` 与错误表、SSRF 内网阻断、`?force=1` 失败不防抖与并发/失效、公网受限态 `403 LOCAL_ONLY` 与无参 `local-only`
  - `T10–T14`：M3 `GET /api/sessions/archived` 单请求聚合与失效、公网受限态全量与任意非空查询参数 `403 LOCAL_ONLY`、无参受限态 `mcp`/`about` 脱敏分域、本机 `GET /api/mcp` 冷快路径与 WS `mcp-synced`、全站短缓存与磁盘权限守卫
  - `T15–T20`：M4 公网受限态 `/api/image*` 全前缀 `403 LOCAL_ONLY`、`imagen` 协议 `POST/PUT` 校验、`savePath` 必填与 5 步安全守卫、`imagen` 出图参数优先级与省略 `mimeType` 按魔数落盘、全协议 base64 魔数拒收伪造 SVG 及 `images[]`/16 张截断、`fetch-models` 支持 `imagen`
- **前端双内核 UI 黑盒验收（`@playwright/test`，Chromium + WebKit，9 条）**：`02-ui.spec.mjs`
  - `U01–U09`：首页默认自动定位提示与三态、用量页刷新/防抖/折叠点查/官方控制台外链、归档单请求、延迟 `/api/settings` 非阻塞打开、二次切页瞬显与零持久存储、扩展市场零延迟/技能并发 ≤3/快速切页取消无报错、生图 9 项预设回填与保留密钥目录、`imagen` 实时 `:predict` 预览与比例重置、公网受限态前端只读

## 运行命令

```bash
# 仅收集用例清单
R353_BROWSER=chromium bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --list
R353_BROWSER=webkit   bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --list

# 运行全部 29 条
bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh

# 仅跑 API / 仅跑 UI / 过滤单条 / 强制重编前端
bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --api-only
R353_BROWSER=chromium bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --ui-only
R353_BROWSER=webkit   bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --ui-only
bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --filter T01
R353_FORCE_BUILD=1 bash tests/acceptance/r353-weather-quotas-and-fast-pages/run.sh --ui-only
```

## 隔离与清理约定

- 独占端口段：`6741–6769`，硬拒 `:6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799` 及槽位 1 端口 `6711–6739`。
- 使用隔离临时 `HOME`，退出时按 `R353_PIDFILE` 精准回收自身启动的子进程，不按端口或进程名批量杀进程。
- Playwright 输出产物统一落盘至主仓 `.devflow/pw-results-r353/test-output`，严禁在 `tests/acceptance/` 内留存临时截图或日志。
