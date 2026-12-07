# r142-wincu —— Windows computer use 的平台分派验收

**这个套件验什么**:Windows 补齐方案(PLAN-r142)里"按平台分支"的那一层 ——
路由字段、能力表、UI 文案与按钮、运行时目录命名。
**验不了什么**:Windows API 的真实行为(SendInput / UIA / DPI / UIPI)。那部分只能真机,
清单在 `.devflow/TEST-PLAN-r142.md` 的「Windows 真机验证清单」。

## 怎么做到的(重要,别误读)

隔离实例是用 `node --import helpers/win-preload.mjs server/index.js` 起的:
预加载把 `process.platform` / `os.platform()` 改成目标平台,并把家目录指到夹具目录。
**产品代码一行都没改**(方案 §6.1 也把 `CCGUI_CU_PLATFORM` 这个产品钩子去掉了)。
所以本套件的结论只对"分派逻辑"有效,不能读成"Windows 上验过了"。

## 需要的 DOM 锚点(目前产品里没有,属接口要求)

- `data-testid="cu-card-subtitle"` —— 桌面操控卡的第二行副标题(§4.2 按 inputMode 改写的那句)。
- `data-testid="cu-mode-note"` —— 降级提示条(黄/红/灰那一档)。

其余定位一律用公开文案与 role(卡片标题「桌面操控(computer use)」、按钮「准备环境」、
占位「当前平台…不支持」),与既有验收套件同规矩。

## 状态(2026-10-02 实测)

| 跑法 | 结果 |
|---|---|
| `--platform win32 -g 'W-0'` | **6 passed**(W-01..W-06) |
| `--platform win32 --no-venv -g W-06` | **1 passed**(单独验「准备环境」) |
| `--platform darwin -g W-D` | **3 passed**(W-D01..W-D03) |
| `--platform win32 --no-venv --ui -g 'U-0[1-4]'` | **4 passed**(U-01..U-04) |
| `--platform darwin --ui -g U-05` | **1 passed** |
| `--platform linux --ui -g U-06` | **1 passed** |

U 组六条按平台分三遍跑(每条的适用平台写在用例标题里)——这是设计,不是跳过。

## 2026-10-02 修掉的三个夹具缺陷(裁判实测认定)

1. **只造 Windows 布局** ⇒ darwin 那遍 `runtimeReady` 恒 false、W-D03 报 `CU_RUNTIME_UNAVAILABLE`。
   现在 `prepare-home.mjs` 按 `CGUI_TEST_PLATFORM` 造对应布局,目录名/解释器相对路径/戳文件名/依赖戳
   **全部从产品纯函数取**(`venvDirFor/venvPyFor/stampFileFor/pyDepsFor/depsStampFor`),产品改名自动跟随。
2. **`-m venv` 把 `.mjs` 拷成 `Scripts/python.exe`** ⇒ `ERR_UNKNOWN_FILE_EXTENSION`,W-06 走不通。
   现在写 `#!/bin/sh` 壳脚本(按平台决定 `Scripts/python.exe` 还是 `bin/python3`)。
3. **伪 win32 下 PATH 被 `expandClaudePath()` 用 `;` 重拼**,夹具 `bin` 被粘掉、本机 `~/.pyenv/shims/python`
   反被选中(建出 `venv-win/bin/python3.10`)。现在 `run-isolated.sh` 在 PATH 最前放一个 decoy 挡这一刀。

另外补了两处:桩日志(`CU_STUB_LOG`)接进隔离实例(报文可自证)、runner 传 `CGUI_TEST_HOME`
(U-03 改成只写夹具家目录 —— 旧写法会写到操作者真实的 `~/.claude-gui`)。
