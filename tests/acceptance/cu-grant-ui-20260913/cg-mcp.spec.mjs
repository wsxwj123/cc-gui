// CG-10 / CG-11：旧引擎 MCP 侧（同一实例 window_list/type 与 CU_APP_NOT_ALLOWED）的即时生效断言。
// r250 起电脑操控由 cua-driver 承担，旧的 mcp-server.js 进程内授权读取与 CU_APP_NOT_ALLOWED 错误码已删除；
// 新接口下授权变化通过重启会话运行时、更新策略/清单生效（由 tests/acceptance/r250-cu-embed/ 覆盖）。
// 两条旧用例在新接口下无对应物，已删除；保留本文件与注释。
