// 行为 12 / 13:插件内容。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, RES, lines, http, getPlugin, mkBareHome, startBackend, stopBackend, uniq, sleep } from './helpers/lib.mjs';
import { boot, openToolsTab } from './helpers/ui.mjs';

test('T12a 夹具插件的内容:skills 含技能与命令、agents 含子代理、commands 为空数组、常驻上下文是数字;页面「查看内容」显示「技能与命令」与「常驻上下文」', async ({ page }) => {
  const r = await getPlugin('r229plug');
  expect.soft(r.status, `应 200(正文 ${r.text.slice(0, 200)})`).toBe(200);
  const b = r.body || {};
  const has = (arr, sub) => (arr || []).some((x) => JSON.stringify(x).includes(sub));
  expect.soft(has(b.skills, 'pl-skill'), 'skills 里应有插件的技能 pl-skill').toBe(true);
  expect.soft(has(b.skills, 'pl-cmd'), 'skills 里应有插件的命令 pl-cmd').toBe(true);
  expect.soft(has(b.agents, 'pl-agent'), 'agents 里应有插件的子代理 pl-agent').toBe(true);
  expect.soft(b.commands, 'commands 恒为空数组').toEqual([]);
  expect.soft(typeof (b.tokens && b.tokens.alwaysOn), 'tokens.alwaysOn 应是数字').toBe('number');
  expect.soft(b.parsed).toBe(true);
  expect.soft(typeof b.raw === 'string' && b.raw.length > 0, 'raw 应是命令行输出原文(非空)').toBe(true);
  await boot(page);
  await openToolsTab(page, '插件');
  const card = page.locator('[data-testid="plugin-card"][data-plugin-name="r229plug@r229mkt"]');
  await expect(card, '插件页签应有夹具插件卡片').toBeVisible({ timeout: 20_000 });
  await card.getByRole('button', { name: '查看内容' }).click();
  await expect(card.getByText('技能与命令').first(), '展开后应有「技能与命令」一栏').toBeVisible({ timeout: 15_000 });
  await expect(card.getByText('常驻上下文').first(), '展开后应有「常驻上下文」').toBeVisible();
  expect.soft((await card.innerText()), '「常驻上下文」后应跟数字').toMatch(/常驻上下文[^\d]{0,20}\d+/);
  await expect(card.getByRole('button', { name: '收起' }), '展开后按钮应变「收起」').toBeVisible();
});

test('T12c 请求不存在的插件名:404、code=PLUGIN_NOT_FOUND', async () => {
  const r = await getPlugin('no-such-plugin-r229');
  expect(r.status, `正文 ${r.text.slice(0, 200)}`).toBe(404);
  expect(r.body && r.body.code).toBe('PLUGIN_NOT_FOUND');
  expect(typeof (r.body && r.body.error)).toBe('string');
});

test('T13 不合规的插件名一律 400 INVALID_INPUT,且不交给命令行(转发包装的日志里没有新增 details 调用)', async () => {
  const wrapLog = path.join(RES, `wrap-${uniq()}.log`);
  const bin = path.join(ROOT, `claude-wrap-${uniq()}.sh`);
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${wrapLog}"\nexec "${process.env.R229_CLAUDE_REAL}" "$@"\n`, { mode: 0o755 });
  const b = await startBackend(mkBareHome('t13', bin));
  try {
    await sleep(1500);
    const base = lines(wrapLog).length;
    const bad = ['a"b', 'a&b', 'a|b', 'a%b', 'a^b', 'a b', 'a\nb', '--help', '-x'];
    for (const n of bad) {
      const r = await http('GET', `/api/plugins/${encodeURIComponent(n)}/contents`, undefined, { base: b.base });
      expect.soft(r.status, `名字 ${JSON.stringify(n)} 应 400(正文 ${r.text.slice(0, 120)})`).toBe(400);
      expect.soft(r.body && r.body.code, `名字 ${JSON.stringify(n)} 的错误码`).toBe('INVALID_INPUT');
    }
    await sleep(1000);
    const newLines = lines(wrapLog).slice(base);
    expect.soft(newLines.filter((l) => l.includes('details')), '不合规的名字不应交给命令行(日志里不应有 details 调用)').toEqual([]);
    // 对照:合规但不存在的名字应交给命令行(证明包装与日志确实在工作)
    const ok = await http('GET', `/api/plugins/${encodeURIComponent('valid-name-r229')}/contents`, undefined, { base: b.base });
    expect.soft(ok.status, '合规但不存在的名字应 404').toBe(404);
    expect.soft(lines(wrapLog).slice(base).some((l) => l.includes('details')), '对照:合规名字应被交给命令行(日志里有 details)').toBe(true);
  } finally { stopBackend(b); }
});
