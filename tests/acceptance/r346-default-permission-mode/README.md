# r346-default-permission-mode 黑盒验收测试套件

面向 `r346-default-permission-mode`（轻档）：在「设置 → 权限」顶部新增「新建会话默认权限模式」设置（覆盖全部 6 档权限模式：逐步确认、接受编辑、规划、自动、不打扰、放任），复用 `/api/prefs/session-sync` 持久化并跨端同步，仅作用于新建会话/首页草稿，不覆盖已有老会话权限模式。

## 用例清单（4 条）
- `T01`：后端 `/api/prefs/session-sync` 对 `defaultPermissionMode` 的默认读取、6 档写入持久化与非法入参 `400` 校验
- `T02`：「设置 → 权限」顶部 6 档单选交互、「放任」风险提示与刷新持久化
- `T03`：新建会话/首页草稿自动继承默认权限模式，且绝不覆盖已有老会话各自记住的权限模式
- `T04`（相邻回归）：草稿底部单次切换权限不破坏默认设置 + 既有会话级 `session-sync` 写入与 `clear` 不受影响

## 运行方式

```bash
bash tests/acceptance/r346-default-permission-mode/run.sh --list
bash tests/acceptance/r346-default-permission-mode/run.sh
R346_BROWSER=webkit bash tests/acceptance/r346-default-permission-mode/run.sh
```

端口隔离：独占 `6711–6739`，硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`。
