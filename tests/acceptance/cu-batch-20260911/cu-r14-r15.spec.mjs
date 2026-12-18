// CU-R14/R15: 旧引擎的定向点击安全（actionId/target/snapshotId/foreground、CU_APP_NOT_ALLOWED、
// CU_STALE_SNAPSHOT 等错误码与截图坐标契约）已随 r250 整体替换为 cua-driver 自带的能力清单与工具面。
// 这些断言在新接口下没有任何对应物，整组旧用例已删除；新引擎的工具名单、授权与禁止项
// 由 tests/acceptance/r250-cu-embed/ 套件按 INTERFACE 覆盖。
// 保留本文件与注释，避免套件入口脚本找不到文件。
