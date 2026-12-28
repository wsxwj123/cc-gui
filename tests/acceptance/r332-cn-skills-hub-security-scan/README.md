# r332-cn-skills-hub-security-scan 黑盒验收测试套件

本套件仅依据 `.devflow/r332-cn-skills-hub-security-scan-接口.md`（R4 定案封板版）编写，覆盖国内精选中文技能市场、开放生态目录 `~/.agents/skills/` 兼容、安装前 5 维 36 条静态安全体检引擎、两阶段隔离暂存票据状态机、既有接口安全强化与前端完整交互，共 **26 条**纯黑盒用例（`T01–T21` 后端 API / 安全 / 边界 / 回归 + `T22–T26` Playwright Chromium UI 交互与无障碍核查）。

- **零内部导入**：仅通过公开 HTTP 接口、文件系统外部边界与真实浏览器页面驱动隔离 `server/index.js` 与 `client/dist`，不导入或 mock 任何内部模块。
- **端口与网络硬隔离**：全部隔离后端与可控本地 HTTPS 桩严格限制在 `6771–6799`，硬拒受保护端口 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；macOS 叠加 `sandbox-exec` 阻断真实公网出站（`deny` 受保护端口规则严格置于 `allow` 测试端口规则之前）。
- **零宿主机污染**：所有临时 `HOME` / `USERPROFILE` / `TMPDIR` / 证书 / PID / 日志 / Playwright 产物统一置于 `/private/var/tmp/cgui-r332-*`（非 macOS 回落 `os.tmpdir()`），`EXIT/INT/TERM` trap 彻底清理，绝不触碰宿主机 `~/.claude/skills/`、`~/.agents/skills/`、`~/.claude-gui/`，也不在 `tests/acceptance/` 下残留产物。

## 运行命令

```bash
# 查看全部 26 条用例清单
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --list

# 运行全量套件（后端 API + 浏览器 UI）
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh

# 仅运行后端 API / 安全 / 边界用例（T01–T21）
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --api-only

# 仅运行浏览器 UI 交互核查（T22–T26）
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --ui-only

# 按用例编号或关键词筛选
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --filter T14
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --api-only --filter T19
bash tests/acceptance/r332-cn-skills-hub-security-scan/run.sh --ui-only --filter T24
```

## 文件与用例分布

| 文件 | 用例 | 覆盖范围 |
| :--- | :--- | :--- |
| `01-api-curated-and-agents.test.mjs` | `T01–T06` | 国内精选离线清单与 4 类结构、预览与一键安装（归档不阻断 + 活跃冲突保护）、多源 `GET /api/skills` 与工作区门禁、`~/.agents/skills/` 体检桥接与状态翻转/另存共存、顶层/深层软链逃逸与 `agents/delete` 安全解链、`inline_md` 与暂存取消幂等清理 |
| `02-api-security-scanner-rules.test.mjs` | `T07–T13` | 5 维 36 条静态安全体检规则（危险命令反混淆禁降级、数据外带、凭据访问与摘录脱敏、提示词注入与未闭合 HTML 注释防 ReDoS）、ZIP 归档 400/413/422 拒载全矩阵、6 类原生二进制硬阻断 vs `"MZ"` 纯文本零误杀与编码/长行/媒体边界、超 200 条告警截断与已装技能单条/批量复检 |
| `03-api-commit-state-machine-and-security-gates.test.mjs` | `T14–T21` | `hardBlocked` 不可绕过 vs 内容类 `critical` 二次知情勾选解锁、`selectedIds` 独立子集与防重放、票据/重命名边界与并发竞态、Git URL SSRF/凭据/选项注入/DNS 回绑/302 跳转内网、GitHub/Gitee 远端暂存与重命名后 `update` 映射、既有 `import`/`update` 422 拦截强化、401/跨站 403/本机专属 LAN 403、非对象/非法 ID/16 会话配额/`Cache-Control: no-store`、零执行与零信息泄漏 |
| `04-ui-skills-hub-and-scan.spec.mjs` | `T22–T26` | Playwright Chromium 核查国内精选离线 4 类筛选/预览/安装、开放生态只读展示/取消清理/同步/过时/冲突另存、上传中文 `.zip` 与内容极高危二次解锁 vs 结构硬阻断、已装复检实时更新与 XSS 纯文本防护、无障碍焦点闭环/还焦/IME 组字保护/深浅主题/375px 窄屏 |
