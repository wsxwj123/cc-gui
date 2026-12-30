// 内置 MCP 服务器模板库客户端入口：单一事实源驻 server/utils/builtin-mcp-servers.js。
// dev 下跨根 import 走 /@fs/，已由 client/vite.config.js 的 fs.allow 放行 ../server/utils。
export {
  BUILTIN_MCP_SERVERS,
  findBuiltinMcp,
  classifyMcpRuntime,
  isAbsoluteFsPath,
  isZoteroLocalEnabled,
  resolveBuiltinMcpMode,
  applyBuiltinMcpEnvCleanup,
  extractBuiltinArgDirectories,
  isSecretEnvKey,
  validateBuiltinMcpInput,
} from '../../../server/utils/builtin-mcp-servers.js';
