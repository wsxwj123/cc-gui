# r361a-rollback-queue-steer-think 黑盒验收测试套件

本套件仅依据主仓 `.devflow/r361a-rollback-queue-steer-think-接口.md` 及 Claude Code CLI 2.1.358 外部写盘/SSE 公开契约编写，覆盖全部 **22 条核心行为（`B01–B22`）**，共 **24 条**纯黑盒用例（10 条 `node:test` API 用例 + 14 条 Playwright UI/E2E 用例，≤ 25 条）。

- **零内部导入与零内部 Mock**：不导入 `server/`、`client/`、`scripts/` 等内部模块，不断言内部私有状态；仅通过隔离后端 HTTP API、WebSocket/SSE、离线假 CLI 桩（stream-json + CLI 2.1.358 JSONL 协议）与真实浏览器 UI 验证可观测结果。
- **端口与环境硬隔离**：动态探测独占端口段 `6901–6939`，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；每次运行独立创建临时 `HOME`、工作区与日志目录，屏蔽宿主机环境变量与代理。
- **产物零遗留**：临时数据落在 `/private/var/tmp/cgui-r361a-run-*`（非 macOS 回落 `os.tmpdir()`），Playwright 输出写到主仓 `.devflow/pw-results-r361a/test-output`，退出按 PID 文件精确清理，`tests/acceptance/` 下不留任何运行产物。

## 运行命令

```bash
# 查看全部 24 条用例清单
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh --list

# 全量运行（API + UI）
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh

# 仅跑 API 用例（node:test，10 条）
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh --api-only

# 仅跑 UI 用例（Playwright，14 条）
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh --ui-only

# 按编号或关键字筛选（支持 --filter / --test-name-pattern / -g 及参数透传）
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh --filter B01
bash tests/acceptance/r361a-rollback-queue-steer-think/run.sh --ui-only -g T18
```

## 文件与行为覆盖分布

| 文件 | 用例编号 | 覆盖行为 |
| :--- | :--- | :--- |
| `01-api-rollback-and-steer.test.mjs` | `T01–T04, T05a, T13–T15` | `B01–B04`, `B05/B06(API)`, `B13–B15`：打断丢弃记录回退（末尾/中间/首条/压缩后/压缩前/多编号大小写无关/歧义/连续打断）、`SESSION_MESSAGE_STARTED_UNPERSISTED` 拆码与 `SESSION_CHANGED` 并发冲突、已并入消息紧邻钩子附着/连续并入/未回答工具链安全上溯回退 |
| `02-api-prefs-and-steer-boundaries.test.mjs` | `T07a, T17a` | `B07/B08/B12(API)`, `B17(API)`：`GET/PUT /api/prefs/busy-send-mode` 缺省回落、`Cache-Control`、WS 广播、400 非法值、公网 `standard`/`readonly-approve` 读 200 写 403 `TUNNEL_SCOPE_RESTRICTED`、写盘失败 500 `STORAGE_WRITE_FAILED`；已并入/打断丢弃消息 `compact-segment` 400 与 `rewind-files` 404 |
| `03-ui-rollback-errors-and-steer.spec.mjs` | `T05, T06, T16, T17` | `B05`, `B06`, `B15(UI)`, `B16`, `B17`：前端 6 秒自动重试与精准报错文案、防队列撕裂补撤、真实并发冲突文案、未完成工具链回退界面零残留、实时并入气泡回滚与跨落盘编辑重发、已并入消息文件保护确认框与 3 项禁用操作 |
| `04-ui-busy-send-mode.spec.mjs` | `T07–T11` | `B07–B12(UI)`：设置中心 `#set-busy-send-mode`、搜索直达、跨窗口 WS 同步、并发乱序防覆写、公网 401 登录后水合、运行中（含转后台与附件）排队/并入快捷键与主次按钮、6 类本地命令/编辑重发/未建活跃回合/IME/`Alt+Enter` 边界、公网受限禁用态 |
| `05-ui-thinking-expand-and-responsive.spec.mjs` | `T18–T22` | `B18–B22`：无正文阶段首轮/并入后（增量/整块/空白文本/无编号旧工具）/无快照重接（同名短工具隔离+早到历史刷新+落盘去重）/异常降级重接（>5000 帧 `early_overflow`）实时点击展开、纯连接/纯聊天无空面板与切会话复位、小分屏/移动端双按钮零溢出及键盘无障碍 |
