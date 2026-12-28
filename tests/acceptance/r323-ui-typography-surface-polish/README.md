# r323-ui-typography-surface-polish 验收测试

纯黑盒 Playwright 验收套件，依据 `.devflow/r323-ui-typography-surface-polish-接口.md` 验证字体加载与默认无衬线栈、边框与浅色三层明度台阶、深浅主题一致性与语义状态色、全视口与桌面端原生交互边界，以及零外链/存储注入防护/离线降级等错误契约。

## 目录结构

- `run.sh`：一键启动脚本（端口限定 `6711–6739`，硬拒 `6677/6689/6710/8788/8789/8798/8799`；自动复用或构建当前工作树 `client/dist`，隔离临时 `HOME`、日志与测试产物均写入 `/private/var/tmp`，结束按记录 PID 清理子进程）。
- `playwright.config.mjs`：Playwright 配置（默认 Chromium，可通过 `R323_BROWSER=webkit` 切换 WebKit；输出目录指向 `.devflow/pw-results-r323` 或 `R323_OUTPUT_DIR`）。
- `r323-ui-typography-surface-polish.spec.mjs`：22 条黑盒端到端测试用例（`T01–T22`）。

## 运行方式

```bash
# 默认 Chromium 全量执行
bash tests/acceptance/r323-ui-typography-surface-polish/run.sh

# 切换 WebKit 引擎执行全量或指定用例
R323_BROWSER=webkit bash tests/acceptance/r323-ui-typography-surface-polish/run.sh
R323_BROWSER=webkit bash tests/acceptance/r323-ui-typography-surface-polish/run.sh -g "T05|T14|T16|T17"

# 强制重新构建 client/dist 后执行
R323_FORCE_BUILD=1 bash tests/acceptance/r323-ui-typography-surface-polish/run.sh

# 仅列出全部用例
bash tests/acceptance/r323-ui-typography-surface-polish/run.sh --list
```
