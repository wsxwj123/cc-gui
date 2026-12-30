# r377-control-push-updates 黑盒验收测试套件

依据 `.devflow/r377-control-push-updates-接口.md`（Part B：更新推送与分级提醒外部契约 R3 封板版）编写的纯黑盒验收测试套件，共 **22 条**（API **12 条** `T01–T12`，Playwright 双引擎 UI **10 条** `T13–T22`）。零内部源码导入、零内部层 mock，零条件跳过断言。

## 端口与隔离

- 独占端口段：`6800–6809`
- 硬拒受保护端口：`6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`
- 隔离后端启用 `--import tests/unit/q8-helpers/cu-preload.mjs` + `CU_TEST_HOME=<tmpHome>`，绝不触碰宿主 `~/.claude-gui/`
- 预置 `prefs.json`：`onboarding: { dismissed: true, completed: true }` 与当前 `package.json` 版本号 `releaseNotesSeen`
- 所有临时 `HOME`、日志、PID 与 Playwright 输出目录统一写入系统临时目录（`R377_RUN_ROOT` / `R377_OUTPUT_DIR`），不污染 `tests/acceptance/`

## 运行方式

```bash
# 列出全部用例
bash tests/acceptance/r377-control-push-updates/run.sh --list

# 运行全部 API + UI（默认 chromium）
bash tests/acceptance/r377-control-push-updates/run.sh

# 仅运行 API
bash tests/acceptance/r377-control-push-updates/run.sh --api-only

# 仅运行 UI（支持 PLAYWRIGHT_PROJECT / BROWSER_PROJECT: chromium | webkit | both）
PLAYWRIGHT_PROJECT=both bash tests/acceptance/r377-control-push-updates/run.sh --ui-only

# 强制重新构建前端产物后运行 UI
R377_FORCE_BUILD=1 bash tests/acceptance/r377-control-push-updates/run.sh --ui-only

# 按模式筛选用例
bash tests/acceptance/r377-control-push-updates/run.sh --filter T09
```

## 用例清单（22 条）

### API 黑盒测试（`01-api-control-feed.test.mjs`，12 条）

| 编号 | 契约映射 | 验收要点 |
|---|---|---|
| T01 | §1/§3.1/§3.2 | 默认未配置态 `GET /api/control-feed` 与 `GET /api/prefs/control-feed` 精确结构与 `Cache-Control: no-store` |
| T02 | §3 | 全 4 条端点拒绝不支持 HTTP 方法（`405` + `Cache-Control: no-store`） |
| T03 | §3.3 | `PUT /api/prefs/control-feed` 非法请求体（非 JSON/类型错/缺字段 → `400 INVALID_INPUT`） |
| T04 | §2/§3.3 | URL 白名单与脱敏（明文/非 443/查询参数/片段/凭据/空白控制符/超 2048/回环私网/IP 变形 → `400 INVALID_FEED_URL` 不回显原值） |
| T05 | §2/§3.3 | Ed25519 SPKI Base64 公钥校验（拒 PEM/RSA/非法 Base64/超长/截断 → `400 INVALID_PUBLIC_KEY`），省略保留与空串清空 |
| T06 | §2/§3.1/§3.3/§3.4 | 启用配置持久化（`.invalid` 域不触公网）、摘要隐藏源地址明文、冷启动/关闭/清空状态流转 |
| T07 | §3.1/§3.3/§3.4 | `POST /api/control-feed/refresh` 15 秒单飞冷却、封闭 `errorCode` 枚举与换源清缓存 |
| T08 | §3.5 | `POST /api/control-feed/dismiss` 非法格式拦截（缺前缀/未知前缀/空 id/超 80/非法字符/非 `x.y.z` → `400 INVALID_INPUT`） |
| T09 | §3.5 | `dismiss` 记录离快照键、重复移尾、独立上限 FIFO 淘汰（金句 32 / 公告 32 / 发布 16）与重启持久化 |
| T10 | §3.1–§3.5 | 公网受限档（`standard`/`readonly-approve`）只读脱敏、`customUrlMasked: true`、禁查询参数（403）及写端点 `403 LOCAL_ONLY` |
| T11 | §3.2 | 公网受限档下本机未填 `customUrl` 时 `customUrlMasked: false` |
| T12 | §1/§3.1/§3.3 | 未配置态静置无轮询副作用，`PUT` 合法源异步拉取不阻塞请求线程 |

### Playwright 双引擎 UI 测试（`02-ui-control-feed.spec.mjs`，10 条）

| 编号 | 契约映射 | 验收要点 |
|---|---|---|
| T13 | §4.1 | 首页金句栏展示今日远程金句（纯文本），点击正文换句不写已读，刷新仍展示 |
| T14 | §4.1/§3.5 | 点击「隐藏此句」触发真实 `POST /api/control-feed/dismiss` 落盘并回退本地古诗词 |
| T15 | §4.3/§3.5 | 公告条纯文本安全渲染（防 XSS）与关闭写入 `ann:<id>` |
| T16 | §4.2 | 更新分级 `minor` 常规提示与 `major` 非模态亮点卡片（最多 5 条）及 `release:<version>` 忽略去重 |
| T17 | §4.2 | 安全更新（普通 `security` 与 `urgent: true`）均常驻置顶且强化紧急提示 |
| T18 | §4.2 | 既有探测版本更高时保留远程 `security` 警示，`localBuild: true` 隐藏一键覆盖升级按钮 |
| T19 | §4.4/§3.3/§3.4 | 设置中心「通知」页保存总开关/URL/公钥、立即刷新并持久化，全页零原生 `<select>` |
| T20 | §4.4/§3.3 | 设置中心「通知」页提交非法内网 URL 返 `400 INVALID_FEED_URL` 且不回显原地址 |
| T21 | §4.4/§3.1/§3.2 | 公网受限模式（`standard`/`readonly-approve`）禁用编辑与刷新并隐藏地址明文 |
| T22 | §4.4 | 鉴权未解析态（挂起 `/api/auth-status`）Fail-Closed 禁用写操作与刷新并隐藏地址明文 |

## 契约黑盒边界说明

1. **外部公网 HTTPS 源传输/验签/回放/64 KiB 解压限制（§2）**：接口约定未定义非生产环境下放行回环 HTTPS、注入测试 CA 根证书或环境变量覆盖数据源的公开入口。本套件严禁向真实外部公网发请求、严禁向生产源码要求测试后门，因此真实 HTTPS 拉取链路中的 Ed25519 验签/模式不匹配/防回放/3xx 重定向拦截/64 KiB 解压硬限/5s 超时及正文 schema 过滤无法仅凭本机隔离黑盒完整闭环，已通过 URL 硬拒、公钥校验、`.invalid` 域封闭错误码与 UI 路由层快照渲染覆盖可观测契约边界。
2. **作者侧签发校验工具（§5）**：接口约定描述了生成密钥、签发封装与离线校验行为，但未写明可执行脚本路径、npm script 名称或 CLI 参数格式。本套件不猜测未文档化的路径，待契约补明入口后补齐 CLI 黑盒验收。
3. **UI DOM 定位**：UI 用例基于契约文案（「隐藏此句」、「通知」页、安全更新/紧急提示）与 ARIA 角色定位，实际实现合入后若文案或页签结构不同需按最终契约对齐。
