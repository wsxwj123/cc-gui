# r363-sdk-thin-shell-sandbox-import 纯黑盒验收测试套件

本套件依据 `r363-sdk-thin-shell-sandbox-import-接口.md` 编写，零内部模块导入、零内部层 Mock，仅通过公开 HTTP/WebSocket 接口、外部假 CLI/隧道桩及真实浏览器页面验证全部契约（§1.1、§1.2、§2 与行为清单 `B01–B11`）。

## 隔离约定
- **独占端口段**：`6821–6859`，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`。
- **临时运行环境**：基于 `os.tmpdir()` / `mktemp -d` 创建独立 `HOME` 与运行目录，收尾仅按记录的 PID 精准回收子进程。
- **Playwright 产物**：输出至主仓 `.devflow/pw-results-r363/test-output`，不在 `tests/acceptance/` 留存临时文件。

## 用例清单（共 15 条：T01–T15）

### 第一段：API / WebSocket 契约测试（`node --test`，T01–T06）
- `01-api-batch-sessions-and-security.test.mjs`
  - **T01 [B05]**：`POST /api/sessions/batch-archive` 跨工作区批量归档与取消归档、缓存刷新及单次 `sessions-batch-changed` 聚合广播
  - **T02 [B07]**：批量归档/删除混入非法元素（`INVALID_SESSION_ITEM` 空标识不 500）、大小写去重（`deduped`）与 `total === succeeded + failed`
  - **T03 [B08]**：归档 >100 / 删除 >50 / 空数组 / 非布尔 `archived` 返 `400 INVALID_BATCH_INPUT`；静态外置隧道与动态托管受限双档统一返 `403 LOCAL_ONLY`
  - **T04 [B06]**：`POST /api/sessions/batch-delete` 归属预检防误杀活进程、并行停进程 + `SESSION_BUSY` 与共享软预算 `BATCH_TIMEOUT`
- `02-api-session-state-and-active.test.mjs`
  - **T05 [B09/B11]**：`GET /api/agents/active` 透出 `sdkSessionState` 与 `/ws` `session-state` 全生命周期推送（`running` → `requires_action` → `idle`）
  - **T06 [B11]**：会话进程强停与异常崩溃退出自动补发 `session-state: idle` 且清理活跃条目

### 第二段：Playwright 双引擎 UI 测试（Chromium & WebKit，T07–T15）
- `03-ui-tab-prediction.spec.mjs`
  - **T07 [B01]**：空输入框单按 `Tab` 接纳预测建议（含 `Tab` 轻提示、不自动发送、长按不重复）与 `Esc` 忽略（恢复常规 `Tab` 焦点切换）
  - **T08 [B02]**：非空（含空格）、`Shift+Tab`、斜杠命令菜单、`@` 引用面板及中文 IME 组字态下 `Tab` 零冲突
- `04-ui-thinking-summary-subagent.spec.mjs`
  - **T09 [B03]**：双分屏实时思考估算量展示、悬停提示、节流防乱序与非法值忽略、切会话不误清、新思考块/正文/回合结束归零及多窗格隔离
  - **T10 [B04]**：工具自然语言摘要（定稿过渡期不闪退且刷新后历史持久还原）与子任务进度/用量（含无 `tool_use_id` 仅带 `task_id` 及 XSS 纯文本转义）
- `05-ui-sidebar-batch-and-remote.spec.mjs`
  - **T11 [B05]**：侧栏跨工作区多选批量归档、切至已归档视图批量取消归档与全选/取消全选
  - **T12 [B06/B07]**：侧栏批量删除二次确认（取消零请求、确认停进程删盘并重置打开窗格）及部分失败保留合法选中态与明细回显
  - **T13 [B08]**：公网受限隧道下 `/api/auth-status` 受限确认与侧栏多选批量按钮禁用
- `06-ui-pending-triage-and-reconcile.spec.mjs`
  - **T14 [B09/B10]**：顶部「待处理」收拢条按需浮现、未展开工作区纯实时推送兜底、优先级排序（待审批 > 运行中 > 未读）与一键直达及清零自动隐藏
  - **T15 [B11]**：进程异常崩溃自动清除「待处理」幽灵项与 WebSocket 重连单调序号防倒灌/防 `idle` 复活

## 运行方式
```bash
# 查看用例清单（支持 chromium / webkit / both）
bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --list
BROWSER_PROJECT=both bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --list

# 分段或全量执行
bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --api-only
bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --ui-only
BROWSER_PROJECT=both bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --ui-only
bash tests/acceptance/r363-sdk-thin-shell-sandbox-import/run.sh --filter T01
```
