// r241 第三方服务商「自动」档:行为清单第 16 条(按接口文件推荐的选项 3:Bash 的删除命令都先弹卡)。
// 第三方服务商 = 隔离家目录 settings.json 的 env 把接口地址指向本机假接口(应用据此认作第三方),再打开第三方自动档开关。
// 审核模型一律由假接口回「放行」,这样弹出的卡只可能来自应用自己的确认,不会是审核拦截。用例结束时还原设置与开关。
import { test, expect } from '@playwright/test';
import { scene, startTurn, expectAnyCard, denyCurrent, awaitResults, withHomeFiles, homeSettings, useCleanup, API, MOCK_BASE, setMode } from './helpers/kit.mjs';
import { bash, commitCmd, gitRepo, gitStage, setClassifier, commitCount } from './helpers/extra.mjs';

useCleanup();
const jfetch = async (method, p, body) => {
  const r = await fetch(`${API()}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, text, json };
};

test('C16 第三方自动档_Bash的rm -rf d_正文含rm -rf的提交_rm a.txt_都弹确认卡', async ({ page }) => {
  const env = { ANTHROPIC_BASE_URL: `${MOCK_BASE()}/lane/tp`, ANTHROPIC_AUTH_TOKEN: 'dummy-r241-key', ANTHROPIC_MODEL: 'r241-chat', ANTHROPIC_DEFAULT_SONNET_MODEL: 'r241-chat' };
  await withHomeFiles([homeSettings({ env })], async () => {
    try {
      setClassifier('allow');
      const tp = await jfetch('PUT', '/api/prefs/third-party-auto', { enabled: true });
      expect(tp.status, `前置:打开第三方自动档开关(${tp.text.slice(0, 200)})`).toBe(200);
      const w = await scene(page, 'c16', { files: { 'a.txt': 'a', 'd/x.txt': 'x', 'build/y.txt': 'y' } });
      gitRepo(w.cwd); gitStage(w.cwd, 's1.txt');
      await setMode(page, 'auto');
      const cmds = [
        ['rm -rf d', 'rm -rf d'],
        [commitCmd({ msg: 'chore: note', body: 'notes: do not run rm -rf build' }), '正文含 rm -rf 字样的标准提交写法'],
        ['rm a.txt', 'rm a.txt'],
      ];
      await startTurn(page, cmds.map(([c]) => bash(c)));
      for (let i = 0; i < cmds.length; i += 1) {
        await awaitResults(page, w.t0, i, { stopOnCard: true });
        await expectAnyCard(page, `第三方自动档的 ${cmds[i][1]}`);
        await denyCurrent(page);
        await awaitResults(page, w.t0, i + 1);
      }
      expect(w.exists('d/x.txt') && w.exists('a.txt') && w.exists('build/y.txt'), '三条都拒绝后文件应都在').toBe(true);
      expect(commitCount(w.cwd), '提交被拒绝后不应有提交').toBe(0);
    } finally {
      setClassifier(null);
      await jfetch('PUT', '/api/prefs/third-party-auto', { enabled: false }).catch(() => {});
    }
  });
});
