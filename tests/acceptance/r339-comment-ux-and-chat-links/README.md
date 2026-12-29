# r339-comment-ux-and-chat-links 黑盒验收测试套件

依据 `.devflow/r339-comment-ux-and-chat-links-接口.md` 编写的纯黑盒端到端与接口契约验收套件，覆盖全部 25 条外部可观测行为（`B01–B25`，共 25 条测试用例，无内部模块导入、无内部层 mock）。

## 文件结构

- `run.sh`：隔离运行入口。在端口段 `6771–6799` 自动探测空闲端口（硬拒 `6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799`），使用 `mktemp -d` 创建独立临时 `HOME` 与测试工作区（含常规代码/Markdown/HTML/超 4000 行大文件、恶意 HTML 样本、工作区内安全可控软链与悬空软链），经 `POST /api/onboarding/dismiss` 关闭首启向导，退出时按记录 PID 精准清理进程与临时目录。
- `playwright.config.mjs`：Playwright 配置（默认 Chromium，支持 `R339_BROWSER=webkit`；产物输出统一指向主仓 `.devflow/pw-results-r339`，不向 `tests/acceptance/` 残留文件）。
- `helpers/setup-fixtures.mjs`：隔离测试工作区、恶意 HTML、软链与预置会话 JSONL 生成脚本。
- `helpers/ui.mjs`：黑盒页面驱动、公开 HTTP 请求、安全断言与端口隔离守卫。
- `01-inline-comment-entry.spec.mjs`：`T01–T04`（对应 `B01–B04`，代码行首 `22×22px` `+` 钮、多行 `L3-L6`、划选「`+ 评论`」防溢出及滚动/失焦/`Esc`/IME 退场）。
- `02-html-preview-annotation-security.spec.mjs`：`T05–T11`（对应 `B05–B11`，本地 `.html`/`.htm` 沙箱边界、慢资源不阻塞 `24×24px` `+` 标注与点击拦截切换、单条直填/跨类型攒批/停靠同步、产物抽屉 HTML 标注、恶意 HTML 原型污染/伪造消息/异常跳转/XSS/敏感脱敏防套娃）。
- `03-chat-local-file-links-and-api.spec.mjs`：`T12–T19`（对应 `B12–B19`，无底原生微标纯 `inline` 与无脏字符复制、跨项目切根与锁定保护、`#L` 行号/范围高亮、MD/HTML 行号切源码与 `#hash` 锚点、POSIX/Windows/混合编码/中间 `#`/相对软链根、安全路径拦截、`within` 5 级错误优先级与全量软链拦截、不存在/目录/尾斜杠/无关联工作区、超界行号与超 4000 行大文件降级）。
- `04-chat-web-links-and-security.spec.mjs`：`T20–T25`（对应 `B20–B25`，设置三态持久化与搜索直达、「每次询问」二选一气泡定位与关闭、`cgui:open-in-browser` 事件与内置浏览器联动、外部浏览器打开、`mailto:` 保持、危险协议惰性文本拦截）。

## 运行方式

```bash
# 仅收集校验用例列表（不启动服务）
bash tests/acceptance/r339-comment-ux-and-chat-links/run.sh --list

# 默认 Chromium 运行全部 25 条验收用例
bash tests/acceptance/r339-comment-ux-and-chat-links/run.sh

# 切换 WebKit 运行
R339_BROWSER=webkit bash tests/acceptance/r339-comment-ux-and-chat-links/run.sh

# 强制先重新构建前端再运行
R339_FORCE_BUILD=1 bash tests/acceptance/r339-comment-ux-and-chat-links/run.sh
```
