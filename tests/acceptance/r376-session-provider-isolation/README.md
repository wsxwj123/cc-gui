# r376-session-provider-isolation 黑盒验收测试套件

依据 `.devflow/r376-session-provider-isolation-接口.md`（Part B：会话级服务商隔离接口与行为契约）编写的纯黑盒验收测试套件，共 **28 条**（API **14 条** `T01–T14` + 运行时并发隔离与安全 **7 条** `T15–T21` + Playwright 双引擎 UI **7 条** `T22–T28`）。零内部源码导入、零内部层 mock、零私有文件名猜测。

## 端口与隔离

- 独占端口段：`6810–6819`
- 硬拒受保护端口：`6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`
- 隔离后端启用 `--import tests/unit/q8-helpers/cu-preload.mjs` + `CU_TEST_HOME=<tmpHome>`，绝不触碰宿主 `~/.claude-gui/`
- 临时 `HOME`、日志与 PID 写入系统临时目录（`R376_RUN_ROOT`）；Playwright `--output` 指向主仓 `.devflow/pw-results-r376`，绝不在 `tests/acceptance/` 残留临时文件
- 退出按 `R376_PIDFILE` 精确回收子进程

## 运行方式

```bash
# 列出全部用例
bash tests/acceptance/r376-session-provider-isolation/run.sh --list

# 运行全部 API + Runtime + UI（默认 chromium）
bash tests/acceptance/r376-session-provider-isolation/run.sh

# 仅运行 API 与运行时套件
bash tests/acceptance/r376-session-provider-isolation/run.sh --api-only

# 仅运行 UI（支持 PLAYWRIGHT_PROJECT: chromium | webkit | both）
PLAYWRIGHT_PROJECT=both bash tests/acceptance/r376-session-provider-isolation/run.sh --ui-only

# 强制重新构建前端产物后运行 UI
R376_FORCE_BUILD=1 bash tests/acceptance/r376-session-provider-isolation/run.sh --ui-only

# 按模式筛选
bash tests/acceptance/r376-session-provider-isolation/run.sh --filter T16
```

## 契约覆盖矩阵（28 条）

### API 与边界（`01-api-session-provider-bindings.test.mjs`，14 条）

| 编号 | 契约映射 | 验收要点 |
|---|---|---|
| T01 | §2.1 | 默认未绑定态结构与 `providerFp` 跨重启稳定（零明文） |
| T02 | §2.1 | 多密钥顺序与重复项无关，实际增删密钥必变且零明文 |
| T03 | §2.2 / §5.1 | 绑定第三方、模型默认/回退、恢复全局与 `settings.json` 零污染 |
| T04 | §2.2 / §5.8 | 参数组合与边界校验全返 `400 INVALID_PROVIDER_BINDING`；无模型第三方返 `409` |
| T05 | §2.2 | `PROVIDER_NOT_FOUND(404)` 与官方绑定顺序（先支持性后登录态 `409`） |
| T06 | §2.2 / §5.8 | 配置不完整/含凭据 URL/云元数据地址返 `409 SESSION_PROVIDER_UNAVAILABLE` 且零泄露 |
| T07 | §2.2 / §5.3 | `rebuildsProcess` 状态机（冷/草稿/同值 `false`；空闲改绑/失效重绑/恢复全局 `true`） |
| T08 | §2.4 / §5.8 | 草稿 `draft=true` 读写、`draftId` 继承/冲突优先、失败保留与非法 `draftId` 拒绝 |
| T09 | §2.4 / §5.4 | 跨重启保持绑定与失效态、归档保留、删除会话自动清除绑定 |
| T10 | §2.3 / §5.6 | 绑定存储损坏与重置判定顺序（`400 → 409 NOT_CORRUPT → 损坏态 409 & 0 全局请求 → 200`） |
| T11 | §2.1 / §2.2 / §5.6 | 摘要密钥损坏优先级高于存储损坏，不引导重置绑定表 |
| T12 | §2 / §5.7 | 动态托管全部模式（`standard`/`readonly-approve`/`lan-parity`）全方法与变形路径 `403 LOCAL_ONLY` |
| T13 | §2 / §5.7 | 静态外置隧道（HTTP/HTTPS）、LAN 直连 `403 LOCAL_ONLY` 与畸形路径 `400 INVALID_REQUEST_PATH` |
| T14 | §2 / §5.7 | 会话列表、详情与归档接口零服务商绑定字段侧漏 |

### 运行时并发隔离与安全（`02-api-runtime-isolation-and-security.test.mjs`，7 条）

| 编号 | 契约映射 | 验收要点 |
|---|---|---|
| T15 | §3.1 / §5.1 / §5.2 | 双上游真并发分流（A→X、B→Y、C→G），鉴权头精确匹配且零串台 |
| T16 | §3.1 / §5.2 | 上游返回 301/302/303/307/308 重定向一律拒跟返 `502`，目标 0 请求且不泄 `Location` |
| T17 | §3.4 / §5.5 | 绑定服务商被删除即失效闭合返 `409 SESSION_PROVIDER_UNAVAILABLE`，全局 0 请求 |
| T18 | §3.4 / §5.5 | 绑定服务商改密即失效闭合（全局 0 请求），同 ID 重授恢复生效并更新指纹 |
| T19 | §3.4 / §5.5 | 多步回合进行中删改服务商触发主动中止与固定中文提示（无重试风暴） |
| T20 | §3.4 / §5.4 | 全局切换第三方不影响已独立绑定会话；官方绑定严格按 409 错误码闭合 |
| T21 | §3.6 / §5.9 | 全链路凭据零暴露（API、SSE、日志、请求追踪、CLI 参数、会话历史） |

### Playwright 双引擎 UI（`03-ui-session-provider.spec.mjs`，7 条）

| 编号 | 契约映射 | 验收要点 |
|---|---|---|
| T22 | §4 | 会话顶栏/模型区显示「跟随全局」与切换入口，零原生 `<select>` |
| T23 | §4 | 单会话切换指定服务商并持久化，无全局切换副作用 |
| T24 | §4 | 分屏双窗格独立绑定互不影响 |
| T25 | §3.5 / §4 | 全局切换时已独立绑定会话不弹跨环境提醒条，未绑定会话操作固定为「新建会话 / 忽略」 |
| T26 | §4 | 绑定存储损坏顶部醒目告警并引导显式确认重置（无原生弹窗） |
| T27 | §4 | 摘要密钥损坏提示排查修复且不展示重置绑定表按钮 |
| T28 | §4 | 非本机公网受限态下切换控件隐藏或置为不可用且零越权 `PUT` |

## 黑盒边界说明

1. **存储与密钥文件定位**：契约未定义内部文件名，T10/T11/T26/T27 通过公开 API 调用前后对隔离 `HOME/.claude-gui/` 的目录差分识别新建/变更文件并制造损坏，不读取源码、不猜私有文件名。
2. **模拟 CLI 桩**：`helpers/fake-claude-upstream.mjs` 仅读取标准 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` 环境变量并向本机代理发起真实 `/v1/messages` 请求，用于验证真实代理分流、禁重定向、删改失效与主动中止。
3. **局域网直连**：T13 仅在本机存在私有 IPv4 网卡地址时执行 LAN 直连断言。
4. **UI 定位**：UI 用例基于契约中文文案与 ARIA 角色定位，合入实现后若文言有微调，应以最终契约对齐。
