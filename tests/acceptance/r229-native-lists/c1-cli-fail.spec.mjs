// 行为 14:命令行起不来(假命令行 A)与启动后既不输出也不退出(假命令行 B)。每个用例自己起后端。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, RES, http, mkBareHome, startBackend, stopBackend, lines, alive, sleep, uniq, getCommands, getAgents, getTools, getPlugin, mkWorkspace, fakeHistory } from './helpers/lib.mjs';
import { boot, typeInComposer, bodyText, openSessionBySearch } from './helpers/ui.mjs';

const fakeA = () => { const p = path.join(ROOT, `fake-claude-a-${uniq()}.sh`); fs.writeFileSync(p, '#!/bin/sh\nexit 1\n', { mode: 0o755 }); return p; };
const fakeB = () => {
  const p = path.join(ROOT, `fake-claude-b-${uniq()}.mjs`); const log = path.join(RES, `fake-b-${uniq()}.log`);
  // r249c:只有 `--version`(后端判断命令行版本用)与 `workspace-trust --json`(后端查信任记录用)立刻应答,其余调用照旧不出声不退出
  const trustFake = pathToFileURL(path.resolve(process.env.R229_SUITE, '..', 'fake-workspace-trust.mjs')).href;
  fs.writeFileSync(p, `#!${process.execPath}\nimport ${JSON.stringify(trustFake)};\nimport fs from 'node:fs';\nif (process.argv.includes('--version')) { console.log('2.1.341 (Claude Code)'); process.exit(0); }\nfs.appendFileSync(${JSON.stringify(log)}, process.pid + ' ' + process.argv.slice(2).join(' ') + '\\n');\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  return { bin: p, log };
};
const pidsOf = (log) => lines(log).map((l) => Number(l.split(' ')[0])).filter(Boolean);
// 「由这次请求引起的」B 进程:命令列表与工具清单对应参数里带 --input-format 的,插件内容对应参数里带 plugin details 的;
// 后端自己起的其他调用(参数为 mcp list、--version、--help 等)不算。日志行格式:「<进程号> <参数…>」。
const CAUSED = { commands: /--input-format/, tools: /--input-format/, plugin: /plugin details/ };
const entriesOf = (log) => lines(log).map((l) => ({ pid: Number(l.split(' ')[0]), args: l.slice(l.indexOf(' ') + 1) })).filter((e) => e.pid);

test.describe('假命令行 A:一启动就以非零码退出', () => {
  let A; let ws;
  test.beforeAll(async () => { A = await startBackend(mkBareHome('t14a', fakeA())); ws = A.ws; });
  test.afterAll(() => stopBackend(A));

  test('T14a 命令列表只有内置兜底(CLI_UNAVAILABLE);子代理列表只有个人目录的(loaded=null、CLI_UNAVAILABLE)', async () => {
    const c = await getCommands({ cwd: ws }, { base: A.base });
    expect.soft(c.status).toBe(200);
    expect.soft((c.body.commands || []).length > 0, '兜底应有内置命令').toBe(true);
    expect.soft([...new Set((c.body.commands || []).map((x) => x.source))], '只有 builtin').toEqual(['builtin']);
    expect.soft(c.body.native && c.body.native.error && c.body.native.error.code).toBe('CLI_UNAVAILABLE');
    const a = await getAgents({ cwd: ws }, { base: A.base });
    expect.soft(a.status).toBe(200);
    expect.soft((a.body.agents || []).map((x) => `${x.source}:${x.name}`), '只列个人目录的子代理').toEqual(['user:u-agent']);
    expect.soft((a.body.agents || []).map((x) => x.loaded), '命令行没跑起来时 loaded=null').toEqual([null]);
    expect.soft(a.body.native && a.body.native.error && a.body.native.error.code).toBe('CLI_UNAVAILABLE');
  });

  test('T14b 工具清单 503 CLI_UNAVAILABLE;插件内容 502 CLI_FAILED', async () => {
    const t = await getTools('r229-stdio', { cwd: ws }, { base: A.base });
    expect.soft(t.status, `正文 ${t.text.slice(0, 150)}`).toBe(503);
    expect.soft(t.body && t.body.code).toBe('CLI_UNAVAILABLE');
    const p = await getPlugin('r229plug', { base: A.base });
    expect.soft(p.status, `正文 ${p.text.slice(0, 150)}`).toBe(502);
    expect.soft(p.body && p.body.code).toBe('CLI_FAILED');
  });

  test('T14c 页面命令菜单上方显示以「未能从命令行读取命令列表」开头的一行', async ({ page }) => {
    // 页面由主套件的 dev server 提供,/api/slash-commands 转到假命令行 A 的后端取真实应答
    await page.route('**/api/slash-commands**', async (route) => {
      const u = new URL(route.request().url());
      const r = await fetch(`${A.base}${u.pathname}${u.search}`);
      await route.fulfill({ status: r.status, contentType: 'application/json', body: await r.text() });
    });
    const mark = `R229H${uniq('c')}`; fakeHistory(mkWorkspace('t14c'), mark);
    await boot(page);
    await openSessionBySearch(page, mark);
    await typeInComposer(page, '/');
    await expect.poll(async () => /(^|\n)\s*未能从命令行读取命令列表/.test(await bodyText(page)), { message: '菜单上方应有一行以「未能从命令行读取命令列表」开头', timeout: 15_000 }).toBe(true);
  });
});

for (const [name, ms, lo, hi] of [['commands', 8000, 7000, 12000], ['tools', 15000, 14000, 19000], ['plugin', 10000, 9000, 14000]]) {
  test(`T14${name === 'commands' ? 'd' : name === 'tools' ? 'e' : 'f'} 假命令行 B 不出声不退出:${name} 约 ${ms / 1000} 秒后超时返回,B 进程 6 秒内全部退出`, async () => {
    test.setTimeout(120_000);
    const { bin, log } = fakeB();
    const b = await startBackend(mkBareHome(`t14b${name}`, bin));
    try {
      await sleep(1500);
      const known = new Set(pidsOf(log));
      const t0 = Date.now();
      const r = name === 'commands' ? await getCommands({ cwd: b.ws }, { base: b.base })
        : name === 'tools' ? await getTools('r229-stdio', { cwd: b.ws }, { base: b.base })
          : await getPlugin('r229plug', { base: b.base });
      const took = Date.now() - t0;
      const code = name === 'commands' ? 200 : 504;
      expect.soft(r.status, `状态码(正文 ${r.text.slice(0, 150)})`).toBe(code);
      expect.soft(took >= lo && took <= hi, `应约 ${ms / 1000} 秒返回(实际 ${took} 毫秒)`).toBe(true);
      const got = name === 'commands' ? (r.body.native && r.body.native.error && r.body.native.error.code) : (r.body && r.body.code);
      expect.soft(got).toBe('CLI_TIMEOUT');
      if (name === 'commands') expect.soft([...new Set((r.body.commands || []).map((x) => x.source))], '兜底只有内置').toEqual(['builtin']);
      await sleep(6000);
      const fresh = entriesOf(log).filter((e) => !known.has(e.pid));
      const mine = fresh.filter((e) => CAUSED[name].test(e.args));
      expect.soft(mine.length > 0, `这次请求应拉起过带 ${CAUSED[name]} 参数的 B(否则本条验证不成立);日志里新增的参数:${JSON.stringify(fresh.map((e) => e.args.slice(0, 120)))}`).toBe(true);
      expect.soft(mine.filter((e) => alive(e.pid)).map((e) => `${e.pid} ${e.args.slice(0, 120)}`), `响应后 6 秒内由这次请求引起的 B 进程应都已退出`).toEqual([]);
      for (const e of fresh) if (alive(e.pid)) { try { process.kill(e.pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    } finally { stopBackend(b); }
  });
}
void http;
