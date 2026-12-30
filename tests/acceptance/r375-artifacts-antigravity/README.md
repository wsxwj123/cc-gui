# r375-artifacts-antigravity 黑盒验收测试套件

面向 `r375-artifacts-antigravity` 的纯黑盒验收测试套件，仅依据 `.devflow/r375-artifacts-antigravity-接口.md`（R4 封板定稿版）编写。零内部模块导入、零内部层 Mock，完整覆盖 4 类产物定义、11 个公开 HTTP 接口、6 档状态码 / 9 个错误码、全部 9 个公开 `data-testid` 锚点及 `A01–A08` 黑盒行为。

## 套件结构（共 20 条：API 14 条 + UI 6 条）

- `helpers/harness.mjs`：独占端口段 `6790–6799`、受保护端口硬拦截、`--import tests/unit/q8-helpers/cu-preload.mjs` + `CU_TEST_HOME` 隔离启停、种子会话（同步写入 `prefs.json.customTitles[sid]` 与 `.jsonl` `custom-title`）、离线二进制媒体夹具、透明边缘隧道代理与统一错误契约断言。
- `01-api-artifacts.test.mjs`：`T01–T14`（`node:test`，覆盖 §1/§2/`A01–A02`/`A05–A08`）。
- `02-ui-artifacts.spec.mjs`：`T15–T20`（`@playwright/test`，支持 `chromium` / `webkit` / `both`，覆盖 §3/`A01–A05`/`A07`）。
- `playwright.config.mjs`：双引擎 Playwright 配置，产物目录落系统临时目录。
- `run.sh`：统一入口脚本，支持 `--list`、`--api-only`、`--ui-only`、`--filter` 与 `PLAYWRIGHT_PROJECT`。

## 用例清单与行为映射

| 编号 | 契约映射 | 层 | 场景与核心断言 |
|---|---|---|---|
| T01 | §1 / §2 / A01 | API | 4 类产物分类与排除规则（`plan_doc`/`code_diff`/`media`/`interactive_preview`）、`artifactKind`/`artifactSubtype`/`reviewState`/`pendingCommentCount`、`file-changes` 按需读取与 `HEAD` 支持、普通源码文件不收录 |
| T02 | §2 / A02 | API | `PUT .../review` 全 5 态切换、列表回显、不存在返 `404 ARTIFACT_NOT_FOUND`、重启后持久化恢复 |
| T03 | §2 / A02 | API | `GET/HEAD/PUT .../comments` 首次 `expectedRevision: 0` 保存 2 条、重启恢复、双并发同旧版本冲突 `409 ARTIFACT_COMMENTS_CONFLICT`（附最新 `revision`）、传 `[]` 清空草稿 |
| T04 | §2 / A06a | API | 评论参数与配额校验：缺失/非法 `projectHash`、`expectedRevision`、未知字段、重复 `id`、空白评论、Unicode 码点边界（2000/2001、`selectedText` 4000/4001、`id` 64/65）、`lineEnd < lineStart`、`selector` 超长、>100 条、实际落盘 JSON >1 MiB 返 `413 ARTIFACT_COMMENTS_TOO_LARGE`、零路径泄露 |
| T05 | §2 / A06a | API | 媒体上传合法 8 后缀（`.png/.jpg/.jpeg/.webp/.gif/.avif/.mp4/.webm`）、`mediaUrl` 自带编码 `projectHash`、大写转小写、同名覆写更小文件配额不出现负值 |
| T06 | §2 / A06a | API | 媒体上传拒绝矩阵：前导点/尾点/尾空格/超 120 字符/非法字符/非白名单后缀（`.mp3/.svg/.html`）、保留设备名（`403 ARTIFACT_FORBIDDEN`）、编码穿越路径、空或 `data:` 前缀或非法对齐 Base64、后缀-MIME-魔数不符、伪造网页/SVG/XML/JS；磁盘零非法落地文件 |
| T07 | §2 / A06b | API | 磁盘预置后缀与内容不符异常文件（`.png`/`.mp4`），带 `Range` 发起 `GET`/`HEAD`：忽略 `Range` 返 `200`、`application/octet-stream`、`nosniff`、`CSP: default-src 'none'; sandbox`、`Content-Disposition: attachment` |
| T08 | §2 / A08 | API | 正常 `.mp4`/`.webm` 媒体 `Range` 分片返 `206 Partial Content` 与正确切片、越界返 `416`、恒带 `nosniff`、不存在返 `404 ARTIFACT_NOT_FOUND` |
| T09 | §2 / A07 | API | 单文件媒体 >16 MiB 与单会话 >100 文件均返 `413 ARTIFACT_QUOTA_EXCEEDED` 且不影响审阅/评论；`DELETE .../storage` 返回 `{ ok, deletedFiles, freedBytes }`、清媒体保留评论与审阅状态、不影响工作区原文件、二次清理幂等 |
| T10 | §2 | API | 并发大体积媒体上传压力边界：验证并发响应仅允许成功（`200/201`）或限流 `429 ARTIFACT_UPLOAD_BUSY`（必附 `Retry-After: 1`），无 `500` 与路径泄露 |
| T11 | §2 / A08 | API | 版本历史与差异：多版本文件正常 `200`、仅 v1 分类请求 v2 及不支持差异分类返 `404 ARTIFACT_NOT_FOUND`；`POST /api/artifacts/export` 带查询参数拒收、受保护目录返 `403`、>1 MiB 返 `413` |
| T12 | §1 / A08 | API | 归档会话产物/媒体/评论/审阅完整保留（含 `Range 206` 与 >30 天过期免清理），`DELETE /api/sessions/:sid` 永久删除后联动清理返回 `404` |
| T13 | §2 / A05 | API | 动态托管隧道（`standard` / `readonly-approve`）：白名单单值 `GET/HEAD` 放行；空段/裸键/额外键/重复键/编码变体/嵌套键及全部写/清理/导出操作均返 `403` |
| T14 | §2 / A05 | API | 静态外置隧道（`tunnelHostname`）：白名单只读放行、非白名单查询参数与全部写/清理/导出操作均返 `403` |
| T15 | §3 / A01 | UI | 5 个筛选锚点（`artifacts-filter-all/document/changes/media/preview`）精确筛选、切「代码变更」按需请求 `file-changes` 展示差异、无失效磁盘操作按钮、普通源码文件不进面板 |
| T16 | §3 / A02 | UI | `artifact-review-bar` 状态切换与刷新持久化、`artifact-review-status-select`、无评论禁用 `artifact-review-submit-comments`、2 条未提交评论时准确展示计数与按钮文案 |
| T17 | §3 / A03 | UI | 普通态点击「继续执行并提交 2 条评论」回填主输入框并聚焦、不擅自发送、不立即删草稿、主会话不阻塞 |
| T18 | §3 / A04 | UI | 计划审查卡挂起时点击 `plan-review-open-artifacts-btn`，带 1 条评论点击「带回计划审查卡（1 条评论）」直填原审查卡修改意见框并聚焦，审查卡保持挂起可操作 |
| T19 | §3 / A07 | UI | 清理缓存媒体后保留评论并标记「缓存已清理」，支持手动删除该评论 |
| T20 | §3 / A05 | UI | 受限公网模式（`standard` 透明边缘代理）下只读浏览全部筛选（含「代码变更」），`artifact-review-status-select` 与 `artifact-review-submit-comments` 全部禁用，无 `pageerror` |

## 运行命令

```bash
bash tests/acceptance/r375-artifacts-antigravity/run.sh --list
bash tests/acceptance/r375-artifacts-antigravity/run.sh --api-only
PLAYWRIGHT_PROJECT=chromium bash tests/acceptance/r375-artifacts-antigravity/run.sh --ui-only
PLAYWRIGHT_PROJECT=webkit   bash tests/acceptance/r375-artifacts-antigravity/run.sh --ui-only
PLAYWRIGHT_PROJECT=both     bash tests/acceptance/r375-artifacts-antigravity/run.sh
```
