# r372-input-ai-predict 黑盒验收测试套件

依据 `.devflow/r372-input-ai-predict-接口.md` 编写的纯黑盒验收测试套件，共 **18 条**（API + WS **11 条** `T01–T11`，Playwright 双引擎 UI **7 条** `T12–T18`）。零内部源码导入、零内部层 mock，仅通过隔离 `server/index.js` 对外 HTTP/WS/SSE 接口、本地假上游 HTTP 服务、假 `claude` CLI 桩与 Playwright 浏览器交互验证全部契约。

## 端口与隔离

- 独占端口段：`6760–6769`
- 硬拒受保护端口：`6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`
- 所有临时 `HOME`、日志与 Playwright 产物统一写入系统临时目录（`R372_RUN_ROOT` / `R372_OUTPUT_DIR`），不污染 `tests/acceptance/`
- 退出按 `R372_PIDFILE` 记录的 PID 精确回收子进程并清理临时目录

## 运行方式

```bash
# 列出全部用例
bash tests/acceptance/r372-input-ai-predict/run.sh --list

# 运行全部 API + UI（默认 chromium）
bash tests/acceptance/r372-input-ai-predict/run.sh

# 仅运行 API + WS
bash tests/acceptance/r372-input-ai-predict/run.sh --api-only

# 仅运行 UI（支持 PLAYWRIGHT_PROJECT / BROWSER_PROJECT: chromium | webkit | both）
PLAYWRIGHT_PROJECT=both bash tests/acceptance/r372-input-ai-predict/run.sh --ui-only

# 强制重新构建前端产物后运行 UI
R372_FORCE_BUILD=1 bash tests/acceptance/r372-input-ai-predict/run.sh --ui-only

# 按模式筛选用例
bash tests/acceptance/r372-input-ai-predict/run.sh --filter T09
```

## 用例清单（18 条）

### API + WS（`01-api-input-predict.test.mjs`，11 条）

| 编号 | 行为映射 | 验收要点 |
|---|---|---|
| T01 | B16 | `GET /api/prefs/input-predict` 默认值、`Cache-Control: no-store`、公网受限全档位脱敏 |
| T02 | B16 | `PUT` 校验（缺 JSON 头/非 JSON/空对象/未知字段/非法类型枚举格式长度→`400 INPUT_PREDICT_INVALID`；公网受限→`403 TUNNEL_SCOPE_RESTRICTED`） |
| T03 | §1.2/§2.1 | 合法更新（含 1/128 字符边界）、重启持久化与 WS `input-predict-prefs` 广播脱敏 |
| T04 | B04/B05/B06 | 统一开关真值表：主开关关/第三方 `auto`/增强关零请求；开+增强异步推 `prompt-suggestion-bg`（`source: "enhanced"`）且回合即时收尾 |
| T05 | §1.2 | 显式 `model` 在非空列表内透传、列表外自动回退默认轻量模型 |
| T06 | B01/B02/B03 | `natural`/`concise` 风格、复合 Emoji 限额保护（不破坏数字/`#`/`*`）与多语言跟随 |
| T07 | B11/B12 | 外发隐私脱敏、密钥回显整条丢弃、思维链/多行/编号/引号/反问腔清洗 |
| T08 | B13 | 上游 3xx 重定向与超长响应体立即丢弃不重试，不影响主对话与后端健康 |
| T09 | B15 | 连续 3 次上游失败触发熔断（`circuitOpen: true`），第三方熔断不回退原生且改模型复位 |
| T10 | B08 | `PUT` 变更与续发新消息立即中止在途旁路，迟到响应不倒灌且不计入熔断 |
| T11 | B14/B07 | 成功缓存命中零外发、单会话 5 秒冷却防刷与不可用通道静默跳过 |

### Playwright 双引擎 UI（`02-ui-input-predict.spec.mjs`，7 条）

| 编号 | 行为映射 | 验收要点 |
|---|---|---|
| T12 | §1.1/§1.2/B01 | 设置中心「输入预测增强」默认态、切换开关/风格（`<UiSelect>`）/模型保存及刷新持久化 |
| T13 | §2.1 | 双窗口经 WS `input-predict-prefs` 实时同步增强配置 |
| T14 | B16 | 公网受限模式（`standard`/`readonly-approve`）Fail-Closed 禁用写操作且不暴露模型明细 |
| T15 | B16 | 鉴权未解析态（挂起 `/api/auth-status`）Fail-Closed 禁用写操作且不暴露模型明细 |
| T16 | B01/B10/§2.3 | 增强建议胶囊展示（含适度 Emoji）、空框 `Tab` 接纳填入末尾不自动发送、`Esc` 忽略关闭 |
| T17 | §2.3 | 小胶囊既有点击操作兼容：点击编辑填入不发送、点击胶囊直接发送、点击关闭忽略 |
| T18 | B09/§2.3 | 多窗格会话隔离与非空草稿保护（迟到建议与 `Tab` 均不覆盖已有草稿） |
