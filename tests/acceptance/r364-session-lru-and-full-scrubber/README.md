# r364-session-lru-and-full-scrubber 验收测试套件

本套件为 `r364-session-lru-and-full-scrubber` 的纯黑盒验收测试，严格依据 `.devflow/r364-session-lru-and-full-scrubber-接口.md` 编写，零内部模块导入、零内部层 Mock、零内部状态断言。

共 **23 条验收用例**（API 9 条 `A01–A09` + Playwright UI 14 条 `U01–U14`），完整覆盖 25 条端到端黑盒行为清单（`B01–B25`）与全部 HTTP / 错误契约，兼容 Chromium 与 WebKit 双引擎。

## 套件文件

- `01-api-history-contract.test.mjs`：`A01–A04`（全回合索引与截断/省略、ETag/304 与前置顺序、`untilUuid`/`anchorUuid` 边界上限、历史/搜索参数 400 与远程 403）
- `02-api-search-contract.test.mjs`：`A05–A09`（跨会话搜索排序/去重/配额/大图行、字面量特殊字符、隐藏工作区与 500 脱敏、全新/最小精简运行环境、并发读取单端取消与高并发有界队列降级）
- `03-ui-scrubber-and-lru.spec.mjs`：`U01–U05`（长会话首屏全回合刻度与窄分屏浮卡、LRU 瞬时切回与 304 零抖动、外部变更合并/重写/404 清除、快速连切与分屏双窗格独立滚位、15+ 会话 LRU 淘汰与零持久存储）
- `04-ui-auth-invalidation-and-live.spec.mjs`：`U06–U08`（冷启权限确认与本机↔远程受限态域切清缓存、删除/归档/回滚缓存精准失效、已缓存会话发消息切走切回保前缀）
- `05-ui-jump-anchor-and-search.spec.mjs`：`U09–U14`（`untilUuid` 单次补齐与跳转抢占取消、超大会话 `anchorUuid` 锚点窗口与回归常规态、锚点窗口全套交互、锚点窗口发消息先退尾页及失败保草稿、发新提问实时追加合并与常规翻页 `includeTurnIndex=0`/缩短自愈、全局搜索排序/字面量/连打取消）

## 隔离与运行规范

- **独占端口段**：`6861–6899`（硬拒绝受保护端口 `6677 / 6689 / 6710 / 8788 / 8789 / 8790 / 8798 / 8799`）。
- **进程与目录隔离**：使用 `os.tmpdir()` 下独立临时 `HOME`；收尾仅按记录的 PID 清理子进程，严禁按端口或进程名批杀。
- **零产物污染**：Playwright 产物输出至主仓 `.devflow/pw-results-r364/test-output`，不在 `tests/acceptance/` 下生成任何运行时文件。

## 运行命令

```bash
# 列出全部可收集用例
bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --list

# 全量运行（默认 Chromium）
bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh

# 仅跑 API 或仅跑 UI
bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --api-only
bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only

# 切换浏览器引擎（chromium | webkit | both）
BROWSER_PROJECT=webkit bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only
BROWSER_PROJECT=both bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --ui-only

# 按用例名筛选
bash tests/acceptance/r364-session-lru-and-full-scrubber/run.sh --filter "A01|U02"
```
