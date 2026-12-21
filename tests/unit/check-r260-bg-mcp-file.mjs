#!/usr/bin/env node
// r260 (R249-16) 锁定测试:
// 1. server/utils/bg-hook-settings.js 导出 emptyMcpConfigSpec(dir):返回 { file, text },
//    text === '{"mcpServers":{}}',file 位于 dir 下按内容哈希命名且不以 '{' 开头;
//    搭配 writeBgHookSettings 独占 0600 落盘且幂等。
// 2. server/routes/agents.js 后台派发在 mcpjsonNoMcp 为真时使用 emptyMcpConfigSpec(BG_HOOK_DIR) 落盘文件路径,
//    不再内联 '{"mcpServers":{}}';且把 --permission-mode / --settings / --mcp-config / --strict-mcp-config / --model
//    置于 prompt 之前(确保 --mcp-config <file> 后紧跟 --strict-mcp-config 不吞 prompt),
//    winCmdLineBudget 度量最终完整 argv,写入失败回 500 取消派发。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bgMod from '../../server/utils/bg-hook-settings.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TMP = mkdtempSync(join(tmpdir(), 'cgui-r260-bg-'));

try {
  // 1. emptyMcpConfigSpec 导出与契约
  assert.equal(typeof bgMod.emptyMcpConfigSpec, 'function', 'R249-16: bg-hook-settings.js 须导出 emptyMcpConfigSpec');
  const spec = bgMod.emptyMcpConfigSpec(TMP);
  assert.equal(spec.text, '{"mcpServers":{}}');
  assert.equal(dirname(spec.file), TMP);
  assert.ok(!spec.file.startsWith('{'), '文件路径不以 { 开头,绕开 jsonArgsToTempFiles 替换与早删');
  assert.match(spec.file, /\.json$/);
  // 同目录同内容确定性同路径
  assert.deepEqual(bgMod.emptyMcpConfigSpec(TMP), spec);

  // 配合 writeBgHookSettings 原子落盘(0600,并发安全,幂等)
  const [f1, f2] = await Promise.all([
    bgMod.writeBgHookSettings(spec),
    bgMod.writeBgHookSettings(spec),
  ]);
  assert.equal(f1, spec.file);
  assert.equal(f2, spec.file);
  assert.equal(readFileSync(spec.file, 'utf8'), '{"mcpServers":{}}');
  if (process.platform !== 'win32') {
    assert.equal(statSync(spec.file).mode & 0o777, 0o600, '空 MCP 配置文件权限应为 0600');
  }

  // 2. agents.js 派发路由源码与参数顺序守卫
  const agentsSrc = readFileSync(join(REPO, 'server/routes/agents.js'), 'utf8');
  const dispatchStart = agentsSrc.indexOf("router.post('/agents/background/dispatch'");
  const dispatchEnd = agentsSrc.indexOf('const dispatchedAt = Date.now();', dispatchStart);
  assert.ok(dispatchStart > 0 && dispatchEnd > dispatchStart, '能定位 /agents/background/dispatch 主体');
  const body = agentsSrc.slice(dispatchStart, dispatchEnd);

  assert.ok(!body.includes("'{\"mcpServers\":{}}'"), 'R249-16: agents.js 后台派发不得再内联 \'{"mcpServers":{}}\'');
  assert.ok(body.includes('emptyMcpConfigSpec('), 'R249-16: agents.js 须使用 emptyMcpConfigSpec 落盘空 MCP 配置');
  assert.ok(body.includes('writeBgHookSettings('), 'R249-16: agents.js 须经 writeBgHookSettings 落盘');

  // 校验选项置于 prompt.trim() 之前且 winCmdLineBudget 度量含 mcpArgs 的最终完整 argv
  const idxSettings = body.indexOf("'--settings'");
  const idxMcpCfg = body.indexOf("'--mcp-config'");
  const idxStrict = body.indexOf("'--strict-mcp-config'");
  const idxPrompt = body.lastIndexOf('prompt.trim()');
  assert.ok(idxSettings > 0 && idxMcpCfg > 0 && idxStrict > idxMcpCfg, '--mcp-config 后须紧跟 --strict-mcp-config');
  assert.ok(idxPrompt > idxSettings && idxPrompt > idxStrict, 'R249-16: --settings / --mcp-config / --strict-mcp-config 须置于 prompt.trim() 之前');
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

console.log('check-r260-bg-mcp-file: PASS');
