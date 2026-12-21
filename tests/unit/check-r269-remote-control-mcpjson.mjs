#!/usr/bin/env node
// r269 (R249-17): 远程控制交互式 CLI 透传 .mcp.json 未批准拦截参数 锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mod = await import('../../server/routes/remote-control.js');
const src = fs.readFileSync(new URL('../../server/routes/remote-control.js', import.meta.url), 'utf8');

let passed = 0;

// T1: 纯函数 buildRemoteControlMcpArgs / shellQuotePosix 契约
{
  assert.equal(typeof mod.buildRemoteControlMcpArgs, 'function', 'remote-control 须导出 buildRemoteControlMcpArgs');
  assert.equal(typeof mod.shellQuotePosix, 'function', 'remote-control 须导出 shellQuotePosix');

  // 无未批准、可读：不加任何额外参数
  assert.deepEqual(mod.buildRemoteControlMcpArgs({ noMcp: false, off: [] }), []);

  // noMcp=true（.mcp.json 读不全）：必须 --mcp-config <file> --strict-mcp-config
  assert.deepEqual(
    mod.buildRemoteControlMcpArgs({ noMcp: true, off: ['a'], emptyMcpFile: '/tmp/empty mcp.json' }),
    ['--mcp-config', '/tmp/empty mcp.json', '--strict-mcp-config'],
  );

  // noMcp=false 且有未批准/已拒绝名单：必须 --settings <file>
  assert.deepEqual(
    mod.buildRemoteControlMcpArgs({ noMcp: false, off: ['srvA', 'srvB'], settingsFile: '/tmp/rc settings.json' }),
    ['--settings', '/tmp/rc settings.json'],
  );

  // POSIX 单引号转义：含空格、单引号、$()、分号等均安全转义
  assert.equal(mod.shellQuotePosix('/tmp/plain.json'), "'/tmp/plain.json'");
  assert.equal(mod.shellQuotePosix("/tmp/a'b $(rm -rf /).json"), "'/tmp/a'\\''b $(rm -rf /).json'");
  passed += 1;
}

// T2: remote-control.js 源码接线检查（调用 mcpjsonLaunch、emptyMcpConfigSpec、双平台透传参数、退出清理临时 settings）
{
  assert.match(src, /mcpjsonLaunch/, 'remote-control.js 必须调用 mcpjsonLaunch(dir)');
  assert.match(src, /emptyMcpConfigSpec/, 'noMcp 分支须复用 emptyMcpConfigSpec');
  assert.match(src, /disabledMcpjsonServers/, 'off 非空分支须写入 disabledMcpjsonServers 临时 settings 文件');
  assert.match(src, /buildRemoteControlMcpArgs/, '启动前须经 buildRemoteControlMcpArgs 组装参数');

  // 确认 Windows 与 POSIX 两条 pty.spawn 分支都接入了 mcpArgs
  const winIdx = src.indexOf("process.platform === 'win32'");
  assert.ok(winIdx > 0);
  const spawnSlice = src.slice(winIdx, winIdx + 2200);
  assert.match(spawnSlice, /claudeCommand\(\[[\s\S]*?\.\.\.mcpArgs/, 'Windows 分支须把 mcpArgs 传给 claudeCommand');
  assert.match(spawnSlice, /shellQuotePosix/, 'POSIX 分支须经 shellQuotePosix 安全拼接 mcpArgs');

  // 确认退出或异常路径会清理临时 settings 文件
  assert.match(src, /unlink|rm\(/, '退出或失败时须清理临时 settings 文件');
  passed += 1;
}

// T3: 临时 settings 写入辅助函数（若导出）或写盘文件内容核实
{
  if (typeof mod.writeRcDisabledMcpSettings === 'function') {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r269-rc-'));
    try {
      const f = await mod.writeRcDisabledMcpSettings(['srv1', 'srv2'], tmp);
      assert.ok(fs.existsSync(f), '临时 settings 文件应已创建');
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.deepEqual(parsed, { disabledMcpjsonServers: ['srv1', 'srv2'] });
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        assert.equal(fs.statSync(f).mode & 0o777, 0o600, '临时 settings 文件权限应为 0600');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  passed += 1;
}

console.log(`check-r269-remote-control-mcpjson: PASS (${passed} groups)`);
