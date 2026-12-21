#!/usr/bin/env node
// r263 (R248-2): watchdog 专属重启退出码 75 + <30s code 0 仍退避 锁定测试
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../../', import.meta.url);
const shutdownMod = await import('../../server/utils/shutdown.js');

async function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitReady(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

let passed = 0;

// T1: shutdown.js 导出 RESTART_EXIT_CODE = 75，且 SIGTERM/SIGINT 保持 exit(0)
{
  assert.equal(shutdownMod.RESTART_EXIT_CODE, 75, 'RESTART_EXIT_CODE 须为 75');
  const shutdownSrc = fs.readFileSync(new URL('server/utils/shutdown.js', ROOT), 'utf8');
  assert.match(shutdownSrc, /process\.exit\(0\)/, 'SIGTERM/SIGINT 须保持退出码 0');
  const indexSrc = fs.readFileSync(new URL('server/index.js', ROOT), 'utf8');
  const m = indexSrc.match(/app\.post\('\/api\/restart'[\s\S]*?\n\}\);/);
  assert.ok(m, '找到 POST /api/restart 路由');
  assert.match(m[0], /process\.exit\(RESTART_EXIT_CODE\)/, 'POST /api/restart 在 watchdog 模式下须以 RESTART_EXIT_CODE 退出');
  assert.doesNotMatch(m[0], /process\.exit\(0\)/, 'POST /api/restart 不应再以 0 退出');
  passed += 1;
}

// T2: gui.command 与 gui.bat 退避判定仅豁免退出码 75 或运行 >= 30s
{
  const cmdSrc = fs.readFileSync(new URL('gui.command', ROOT), 'utf8');
  assert.match(cmdSrc, /"\$code"\s+-ne\s+75/, 'gui.command 须判断 $code -ne 75');
  assert.doesNotMatch(cmdSrc, /"\$code"\s+-ne\s+0/, 'gui.command 不应再把 code 0 当作免退避重启动作');

  const batSrc = fs.readFileSync(new URL('gui.bat', ROOT), 'utf8');
  assert.match(batSrc, /if not "%CGUI_CODE%"=="75"/, 'gui.bat 须判断 %CGUI_CODE%=="75"');
  assert.doesNotMatch(batSrc, /if not "%CGUI_CODE%"=="0"/, 'gui.bat 不应再把 code 0 当作免退避重启动作');
  assert.ok(batSrc.includes('\r\n'), 'gui.bat 须保留 CRLF 行尾');

  // 在 POSIX 下用 bash 真实校验 gui.command 抽取的分支逻辑
  if (process.platform !== 'win32') {
    const branchMatch = cmdSrc.match(/if \[ "\$code"[\s\S]*?fi\n[\s\S]*?if \[ "\$quick" = 1 \][\s\S]*?fi/);
    assert.ok(branchMatch, 'gui.command 退避块可抽取');
    const evalDelay = (code, ran, delay) => {
      const script = `code=${code}; ran=${ran}; delay=${delay};\n${branchMatch[0].replace(/sleep "\$delay"/g, ':')}\necho "$quick:$delay"`;
      return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim().split('\n').pop();
    };
    assert.equal(evalDelay(0, 2, 1), '1:2', 'code=0 且 ran<30s 必须退避翻倍');
    assert.equal(evalDelay(0, 5, 16), '1:30', '退避封顶 30s');
    assert.equal(evalDelay(1, 2, 4), '1:8', '非零且 ran<30s 退避翻倍');
    assert.equal(evalDelay(75, 2, 16), '0:1', 'code=75 即使 ran<30s 也立刻复位 delay=1');
    assert.equal(evalDelay(0, 30, 16), '0:1', 'ran>=30s 复位 delay=1');
    assert.equal(evalDelay(1, 45, 16), '0:1', '非零但 ran>=30s 复位 delay=1');
  }
  passed += 1;
}

// T3: 真实隔离后端子进程实测 POST /api/restart => exit 75，SIGTERM => exit 0
{
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'r263-srv-'));
  const srvFile = fileURLToPath(new URL('server/index.js', ROOT));
  const runServer = async (trigger) => {
    const port = await pickFreePort();
    const child = spawn(process.execPath, [srvFile], {
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        PORT: String(port),
        CGUI_WATCHDOG: '1',
        CGUI_OPEN_BROWSER: '0',
        CGUI_DISABLE_FILE_WATCHER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exitP = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
    try {
      const ready = await waitReady(port);
      assert.equal(ready, true, `隔离后端应在端口 ${port} 就绪`);
      await trigger(port, child);
      const res = await Promise.race([
        exitP,
        new Promise((_, rej) => setTimeout(() => rej(new Error('等待进程退出超时')), 6000)),
      ]);
      return res;
    } finally {
      try { child.kill('SIGKILL'); } catch {}
    }
  };

  try {
    const rRestart = await runServer(async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/restart`, { method: 'POST' });
      assert.equal(r.status, 200);
      const d = await r.json();
      assert.deepEqual(d, { ok: true, restarting: true });
    });
    assert.equal(rRestart.code, 75, `POST /api/restart 退出码应为 75，实际 ${rRestart.code}`);

    const rTerm = await runServer(async (_port, child) => {
      child.kill('SIGTERM');
    });
    assert.equal(rTerm.code, 0, `SIGTERM 退出码应为 0，实际 ${rTerm.code}`);
    passed += 1;
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

console.log(`check-r263-watchdog-exit-code: PASS (${passed} groups)`);
