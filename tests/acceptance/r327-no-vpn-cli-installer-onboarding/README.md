# r327-no-vpn-cli-installer-onboarding 黑盒验收测试套件

本套件仅依据 `.devflow/r327-no-vpn-cli-installer-onboarding-接口.md` 编写，覆盖免 VPN 3 家国内大厂镜像（阿里云 npmmirror、腾讯云、华为云）一键安装 Claude Code CLI 与首启开箱向导，共 **28 条**纯黑盒用例（`T01–T23` 后端 API / 安全 / 回归 + `T24–T28` 浏览器 UI 交互核查）。

- **零内部导入**：仅通过对外 HTTP/SSE 接口、命令行与真实浏览器页面驱动隔离 `server/index.js` 与 `client/dist`，不导入项目内部业务模块。
- **端口硬隔离**：所有隔离后端、本地 HTTPS/HTTP 源桩与 CONNECT 代理桩严格限制在 `6771–6799`，硬拒 `{6677, 6689, 6710, 8788, 8789, 8790, 8798, 8799}`；macOS 额外叠加 `sandbox-exec` 屏蔽公网出站。
- **临时产物隔离**：所有临时 `HOME`、`USERPROFILE`、`TMPDIR`、TLS 证书、桩二进制、日志、PID 文件与 Playwright 输出均放在 `/private/var/tmp/cgui-r327-*`（非 macOS 回落 `os.tmpdir()`），退出时按记录 PID 清理并在 `tests/acceptance/` 下零残留。
- **纯离线可控源桩**：`helpers/offline-net-preload.mjs` + `helpers/r327-harness.mjs` + `helpers/tls-ca.mjs` 在进程外部边界仿真 DNS 与 TCP 443/80 路由（使用 `NODE_EXTRA_CA_CERTS` 授信临时根 CA，保持真实 TLS 校验），零真实公网请求。

## 运行命令

```bash
# 查看全部 28 条用例清单
bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --list

# 全量运行（API + UI）
bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh

# 按用例编号或关键词筛选（支持 --filter / --test-name-pattern / -g 透传）
bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --filter T02
bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --api-only --test-name-pattern=T08
bash tests/acceptance/r327-no-vpn-cli-installer-onboarding/run.sh --ui-only -g T25
```

## 文件与用例分布

| 文件 | 用例 | 覆盖内容 |
| :--- | :--- | :--- |
| `01-api-installer-main.test.mjs` | `T01–T07` | 状态快照与测速单飞缓存、自动择优与 SSE 6 阶段进度流、自动切备源与国内全败官方提醒、无 `Content-Length`/断开续跑/保留 2 版本、取消锁定与重启清理暂存、手动覆盖诚实反馈与 `activate` 切换、三态幂等卸载与防越权 |
| `02-api-installer-security.test.mjs` | `T08–T16` | 回环/`Host`/`Origin`/`Sec-Fetch-Site`/`Content-Type`/未鉴权 `401` 门禁、非法源/URL/版本/模式拦截、渠道严格隔离、重定向越权与混合 DNS 阻断、强摘要缺失与篡改、PAX/GNU 长文件名流式低内存与 13 类恶意归档、假二进制/异架构/自检回滚、磁盘 `507`/双向互斥/SSE `16` 上限、凭据脱敏与 `30s` 流停滞超时 |
| `03-api-onboarding-and-regression.test.mjs` | `T17–T23` | 首启向导状态判定、老用户零打扰与零明文泄露、跳过/完成/重置跨重启持久化、官方登录前置 `409` 与启动脚本环境变量清洗/自清理、既有 `/api/claude-installs`/`/api/env-check`/`/api/cli-check`/`/api/claude-version-check`/`PUT /api/claude-active`/`POST /api/claude-install`/`POST /api/env-check/install` 兼容与回归 |
| `04-ui-onboarding.spec.mjs` | `T24–T28` | Playwright 核查首启自动定位/跳过重开不变式/单层互斥、镜像择优/全败提示/进度条 a11y 与取消锁定、手动覆盖诚实提示与装完自动刷新解锁官方登录、国内平台卡片/未装 CLI 置灰官方登录/非阻断「仍保存此配置」、设置管理/应用内确认卸载/窄窗响应式/IME 组字保护/远程降级 |
