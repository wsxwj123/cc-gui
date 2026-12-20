import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 在子进程中以隔离 HOME + 空 PATH 启动最小 version-check Express 实例，
// 完整隔离真实机器上的 claude 安装，验证半装期与空闲态的对外 HTTP 行为。
const WORKTREE = fileURLToPath(new URL('../../..', import.meta.url));

async function runProbeScript(mode) {
  const home = join(tmpdir(), `cgui-r252-be-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(home, '.claude-gui'), { recursive: true });
  const deadPath = join(home, 'vanished-claude-bin');
  writeFileSync(join(home, '.claude-gui', 'claude-bin.json'), JSON.stringify({ path: deadPath }), 'utf8');

  const code = `
    import express from 'express';
    const vc = await import(${JSON.stringify(join(WORKTREE, 'server/routes/version-check.js'))});
    if (${JSON.stringify(mode)} === 'running') {
      vc.updateTask.status = 'running';
      vc.updateTask.cmd = 'npm install -g @anthropic-ai/claude-code@latest';
      vc.updateTask.startedAt = Date.now();
    } else {
      vc.updateTask.status = 'idle';
      vc.updateTask.cmd = '';
    }
    const app = express();
    app.use(express.json());
    app.use('/api', vc.default);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    try {
      const ver = await (await fetch(base + '/api/claude-version-check')).json();
      const inst = await (await fetch(base + '/api/claude-installs')).json();
      console.log(JSON.stringify({ ver, inst }));
    } finally {
      await new Promise((r) => server.close(r));
    }
  `;

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: WORKTREE,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          PATH: '/nonexistent-r252-bin',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (c) => {
        if (c !== 0) return reject(new Error(`probe exit ${c}: ${err}`));
        try {
          const line = out.trim().split('\n').pop();
          resolve(JSON.parse(line));
        } catch (e) {
          reject(new Error(`parse failed: ${out}\nstderr: ${err}`));
        }
      });
    });
  } finally {
    try { rmSync(home, { recursive: true, force: true }); } catch {}
  }
}

test.describe('R252 后端半装期路径保护', () => {
  test('T1: CLI 更新进行中半装窗口不误报未安装且不误报覆盖路径失效', async () => {
    const { ver, inst } = await runProbeScript('running');
    expect(ver.updating).toBe(true);
    expect(ver.installed).not.toBe(false);
    expect(String(ver.error || '')).not.toContain('未安装');
    expect(inst.updating).toBe(true);
    expect(inst.overrideDead).toBe(false);
  });

  test('T2: 空闲态手动指定路径确实不存在时仍如实报告 overrideDead（回归）', async () => {
    const { inst } = await runProbeScript('idle');
    expect(inst.overrideDead).toBe(true);
    expect(inst.updating).not.toBe(true);
  });
});
