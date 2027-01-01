# r394-bugs-and-tunnel-accel 验收测试

黑盒契约验收 `B01` ~ `B10`（依据盲审修订定稿 `.devflow/r394-bugs-and-tunnel-accel-接口.md`）：

- `T01` ~ `T03`（`B01`）：`scripts/public-build.cjs` `withStashedLocalFiles` 正常清理、部分恢复失败抛 `LOCAL_RESTORE_FAILED` 且保留 `stashRoot`、`moveFileWithExdevFallback` `EXDEV` 回退。
- `T04`（`B02`）：`saveSessionArtifactMedia` + `resolveSessionArtifactDir` + `runLazyExpiredMediaCleanup({ nowMs, force, fsOps })` 部分删除失败时仅从 `manifest.json` 移除已删条目。
- `T05` ~ `T07`（`B03`）：`atomicWriteJsonSync` / `atomicWriteTextSync` 自动建目录、`win32` 短暂 `EPERM` 重试、持久失败保旧文件清 `.tmp`；`activateStagedRuntime` 升级回滚 `backupDir` 与首次安装清理半成品 `currentDir`。
- `T08` ~ `T09`（`B04`）：`win-reserved.js` 与 6 个既有前后端校验入口统一拦截上标数字保留设备名、空格/ADS 绕过变体（`CON .txt`、`COM¹ :stream`）及 ASCII 保留前缀，并放行合法名。
- `T10` ~ `T11`（`B05`）：`compareVersions` SemVer 降序排列、`+build` 元数据等价与多位数预发布数值比较；`generate` 对 LF/CRLF 产出相同 `_source-hash.json` 的 `hash` 字段且二次运行 `skipped: true`。
- `T12` ~ `T13`（`B06`）：`prepare-bundled-runtime.mjs --verify-only` 按 `schemaVersion: 1` 清单跨宿主验签合法 `darwin-arm64` 包及篡改/目标不匹配/不支持目标非 `0` 退出。
- `T14` ~ `T15`（`B07`）：`createHttpCompressionMiddleware` 大 JSON Brotli/Gzip 协商压缩并移除原 `Content-Length`；SSE 流/小包/`font/woff2`/`identity`/`Set-Cookie`/`br;q=0, gzip;q=0` 不压缩且 SSE 首块直出。
- `T16` ~ `T17`（`B08`）：`buildCloudflaredTunnelArgs` 双模式强制 `--protocol http2` 且 `named` 模式不含密钥；`applyStaticAssetCacheHeaders` 兼容 POSIX `/` 与 Windows `\` 路径。
- `T18`（`B09`）：`resolveSessionFetchLimit` 移动首屏 `40`、已加载不回退、默认与 `historyFetchLimit` 一致。
- `T19` ~ `T20`（`B10`）：`gui-session-writes.js` 托管写入判定与跨平台路径提取；`shouldShowSessionConflictNotice` 多端纯查看零弹窗与既有 `isExternalSessionWrite` 回归。
- `T21` ~ `T22`（相邻回归）：既有异步 `atomicWriteJson`、`historyFetchLimit`、`detectProviderMismatch` 与 `isExternalSessionWrite` 行为无回归。

## 运行命令

```bash
node --test tests/acceptance/r394-bugs-and-tunnel-accel/01-r394-contracts.test.mjs
```
