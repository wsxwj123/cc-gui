# r347-visual-canvas-annotations 纯黑盒验收测试套件

面向「可视化画布标注、全站结构化上下文芯片、本地 HTML 零外连预览与行内/块级评论升级」的纯黑盒验收测试套件，严格依据 `.devflow/r347-visual-canvas-annotations-接口.md`（v5）编写，精确覆盖全部 **29 条行为（T01–T29 一一对应 B01–B29）**、全部公开 `data-testid` 锚点及 HTTP / WebSocket / 安全边界契约。

## 隔离与安全纪律

- **纯黑盒**：严禁导入任何 `server/` 或 `client/src/` 内部模块，不 mock 内部层；全部通过真实启动的 `node server/index.js`、受控假 Claude CLI（遵循 Claude Code 2.1.358 stream-json 线协议）、离线假 `cloudflared`、本地离线可控测试站点与外连陷阱服务器，以及 Playwright（Chromium / WebKit）真实浏览器完成验收。
- **独占槽位 2 端口段**：所有测试启动的后端服务、代理、可控站点、跨源子帧、外连陷阱与隧道边缘代理端口均严格限制在 **`6741–6769`**，双层硬拒受保护端口 `6677` / `6689` / `6710` / `8788` / `8789` / `8798` / `8799` 及其他槽位，绝不触碰装机版 `6677`。
- **临时环境与零残留**：临时 `HOME` / `USERPROFILE` / 工作区 / 日志 / PID 文件均位于 `mktemp -d` 独立目录，退出与中断时仅按自身记录 PID 精准回收进程树并删除临时目录；Playwright 产物统一输出至主仓 `.devflow/pw-results-r347`，绝不污染 `tests/acceptance/`。

## 套件文件与 29 条用例映射（2 API + 27 UI）

### 后端 HTTP 与本地 HTML 隔离预览契约（`node --test`，2 条）
- `01-api-local-html-preview.test.mjs`：
  - `T15`（B15）：本地 HTML 打开、同文件双会话独立 `sessionId`、带 `?query` 相对资源渲染、4 会话池 LRU 淘汰强关与显式 `DELETE`（缺参 `400`、精准关闭、幂等 `closed: false`）
  - `T17`（B17）：本地 HTML 控制接口全错误码（`400`/`403`/`404`/`413`/`415`）、静态端口 24 项扩展名白名单与存在性侧信道消除、编码/敏感目录/凭据/Windows 保留名拦截、伪造 `Host`、软链逃逸、变长/错令牌、`405`、`16 MiB` `413`、并发 `>32` `429` 及全套安全响应头

### 端到端 Playwright UI 与全链路契约（Chromium / WebKit，27 条）
- `02-ui-toolbar-selection-and-chips.spec.mjs`（6 条）：
  - `T01`（B01）：浏览器与图片预览未激活工具态零打扰纯浏览穿透
  - `T02`（B02）：工具条极简初始态（无标注时隐藏清空与发送，图片预览隐藏选元素键）
  - `T03`（B03）：5 级单层 `Esc` 退场、关闭 `×` 隐藏圆标保留芯片再开恢复与 IME 组字守卫
  - `T04`（B04）：多选稳定递增编号不重排与全局 20 芯片配额联动
  - `T05`（B05）：左侧芯片与右侧画布实时双向同步、关闭画布后左侧删项无残影重绘与不污染文本框
  - `T06`（B06）：芯片预览浮层抬头、缩略图、批注编辑与二级详情（等宽 `Selector` + 样式色块）
- `03-ui-hosts-drawing-and-send-flow.spec.mjs`（6 条）：
  - `T07`（B07）：4 类预览宿主自由绘制能力边界、撤销、漂移锁绘提示与一键切画布/内存 HTML 禁用外开
  - `T08`（B08）：文件浏览器位图预览统一标注（`.png`/`.jpg`/`.webp`/`.avif`）与静态 `.svg` 平滑降级
  - `T09`（B09）：`Send` 防空发拦截聚焦补字与纯画布 `T` 文字放行发送
  - `T10`（B10）：底部 `Send` 与左侧手动发送联动、跨滚动独立局部裁图、切 Tab 保留预合成大图与隔离预览多选
  - `T11`（B11）：消息流折叠卡两级展开、卡组头部整页合成图灯箱入口与普通附件区严格去重
  - `T12`（B12）：多画布组 20 张满载极端芯片（超长中文路径/Emoji/`<>"`）严守 `≤ 32 KiB` 元数据与刷新无损还原
- `04-ui-edit-roundtrip-all-entries-and-reload.spec.mjs`（5 条）：
  - `T13`（B13）：撤回/连续 3 次重新编辑三态往返（原样复用零重传零翻倍、删部分丢失配合成图、删光清空）及无芯片特殊/零宽文本守卫
  - `T14`（B14）：全站 7 类入口统一折叠芯片化（`element`/`canvas`/`code-comment`/`doc-comment`/`file-ref`/`terminal`/`preview-error`）与历史老消息兼容
  - `T18`（B18）：本地 HTML、同目录 `.css`/`.js` 与图片文件变更热刷新（无标注自动刷新，有未发标注弹 `visual-anno-refresh-notice` 点击刷新清空失配标注）
  - `T21`（B21）：助手仿冒上下文卡片纯文本隔离与用户越界附件索引/陌生磁盘路径拦截
  - `T29`（B29）：与消息流助手内联媒体（图片/音视频画廊与灯箱缩放下载）及文档 Markdown 块评论共存无串扰
- `05-ui-security-isolation-and-masking.spec.mjs`（5 条）：
  - `T16`（B16）：本地 HTML 独立隔离上下文纯粹零外连牢笼（Worker/SVG WS、WebRTC、SW、手势 `_blank noopener`、跨源表单、卸载发包全阻断，外网标签不受阻）与抗 `beforeunload` 两段式原子切离恢复
  - `T19`（B19）：5,000 节点大 DOM + `scrollY > 500` + `scale = 2` 视觉缩放 + `DPR = 2` 同帧原子截帧协议与真实上传图/合成图像素级 100% 不透明实心纯色敏感遮罩校验（含主帧/同源带边框子帧/闭合与开放 Shadow/跨源 iframe 及敏感元素自身收敛）
  - `T20`（B20）：超 30,000 节点预检、超 2,000 敏感候选预算、超 1500ms 超时与非正视口/位图尺寸全路径 Fail-Closed 零无遮罩图上传与纯文本降级提示
  - `T26`（B26）：内嵌 HTML 严格无 `allow-same-origin` 沙箱、二次跳转熔断与 SVG 全量净化（剥离 `<?xml-stylesheet?>`/`foreignObject`/`script`/6 类 SMIL/外链图片/嵌套 SVG/`@import`/`url()`/互指环与大扇出 `<use>`，`>512 KiB` 退回图标芯片）
  - `T28`（B28）：离线假 `cloudflared` 公网托管隧道 `readonly-approve`（拦截上传发送并提示只读）与 `standard`（允许图片标注发送，本地浏览器/本地 HTML 端点恒返 `403`）分级联动
- `06-ui-code-diff-markdown-and-responsive.spec.mjs`（5 条）：
  - `T22`（B22）：代码文件（`.js`/`.py`，含超长行横向滚动）独立装订区实心圆 `+` 不遮挡右侧行号与单/多行夹紧评论框
  - `T23`（B23）：HTML 源码视图与 Git Diff 变更审查独立实心圆 `+` 与右对齐行号及 `code-comment` 芯片化
  - `T24`（B24）：Markdown 块级右侧实心 `+` / `C` 键单按钮防嵌套、特殊图表块跳过、列表项/表格评论卡 DOM 合法性及输入框/弹窗态防误触
  - `T25`（B25）：Markdown 块级评论与文本划选浮动「`+ 评论`」并存互不冲突与轻柔高亮保留
  - `T27`（B27）：跨平台 Windows 路径（反斜杠/大小写盘符/中文空格）、`280px` 窄分屏工具条不溢出与 `375px` 触屏绘制不误滚及轻点段落显隐评论按钮

## 运行命令

```bash
# 列出并校验全部 29 条验收用例（Chromium / WebKit）
bash tests/acceptance/r347-visual-canvas-annotations/run.sh --list
R347_BROWSER=webkit bash tests/acceptance/r347-visual-canvas-annotations/run.sh --list

# 运行全套（2 API + 27 Playwright Chromium UI）
bash tests/acceptance/r347-visual-canvas-annotations/run.sh

# 仅运行后端 API / 本地 HTML 安全契约（2 条）
bash tests/acceptance/r347-visual-canvas-annotations/run.sh --api-only

# 仅运行 Playwright UI（27 条，支持跳过前端重新构建与切换 WebKit）
R347_SKIP_BUILD=1 bash tests/acceptance/r347-visual-canvas-annotations/run.sh --ui-only
R347_SKIP_BUILD=1 R347_BROWSER=webkit bash tests/acceptance/r347-visual-canvas-annotations/run.sh --ui-only

# 按编号或关键词过滤（如 T16、B19）
bash tests/acceptance/r347-visual-canvas-annotations/run.sh --filter T19
```
