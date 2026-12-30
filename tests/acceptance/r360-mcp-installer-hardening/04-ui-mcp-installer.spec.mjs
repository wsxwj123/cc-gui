// r360-mcp-installer-hardening 纯黑盒 UI 与双层闭环验收（T06–T13, T25，共 9 条）
// 覆盖行为 6–13 及行为 25（内置模板、前后端校验、密钥掩码、占位保存、OAuth 引导与公网受限 9 接口分级隔离）
import fs from 'node:fs';
import path from 'node:path';
import {
  HOST_TARGET,
  IS_WIN,
  cloneNodeBinary,
  httpRaw,
  makeTempDir,
  rmDirSafe,
  sha256Hex,
  startIsolatedServer,
  startLocalHttpStub,
  startTunnelEdgeProxy,
  writeJson,
} from './helpers/r360-harness.mjs';
import {
  allowExpectedConsoleError,
  bootApp,
  expect,
  openAddMcpModal,
  openMcpSettingsTab,
  selectBuiltinTemplate,
  test,
  urlMatchesPath,
} from './helpers/ui-helpers.mjs';

let srv;
let oauthStub;
const T25_SECRET_ENV = 'R360_T25_SECRET_ENV_998877';
const T25_SECRET_HDR = 'Bearer R360_T25_SECRET_HDR_665544';

test.beforeAll(async () => {
  oauthStub = await startLocalHttpStub((req, res) => {
    if (req.url === '/oauth-required') {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer realm="mcp", resource_metadata="${oauthStub.base}/.well-known/oauth-protected-resource"`,
      });
      res.end(JSON.stringify({ error: 'authentication_required' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  srv = await startIsolatedServer({
    tag: 'ui-main',
    enableFakeCloudflared: true,
    isolateNetwork: true,
    sandboxAllowPorts: [oauthStub.port],
    mockEmptyScutil: true,
    initialMcpServers: {
      'r360-oauth-demo': {
        type: 'http',
        url: `${oauthStub.base}/oauth-required`,
      },
      'r360-sec-http': {
        type: 'http',
        url: `${oauthStub.base}/ok`,
        headers: { Authorization: T25_SECRET_HDR },
      },
      'r360-sec-stdio': {
        type: 'stdio',
        command: 'node',
        args: ['-e', 'console.log(1)'],
        env: { SECRET_KEY: T25_SECRET_ENV },
      },
    },
  });
});

test.afterAll(async () => {
  if (srv) {
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
    await srv.stop();
  }
  if (oauthStub) await oauthStub.close();
});

async function submitAddFormButton(container) {
  const btn = container.getByRole('button', { name: /^添加$|^确认添加$|^保存$|^添加服务器$/ }).first()
    .or(container.locator('button[type="submit"]').first());
  await expect(btn, '表单须展示提交「添加」按钮').toBeVisible({ timeout: 6_000 });
  return btn;
}

test('T06 [行为6·内置Zotero模板干净上游与本地免密钥模式] 命令为uvx zotero-mcp、链接指向kujenga且默认ZOTERO_LOCAL=true', async ({ page }) => {
  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openMcpSettingsTab(page);
  const modal = await openAddMcpModal(page, panel);

  await selectBuiltinTemplate(modal, /Zotero/i);

  // 1) 项目来源链接指向干净上游 https://github.com/kujenga/zotero-mcp
  const repoLink = modal.locator('a[href*="github.com/kujenga/zotero-mcp"]').first();
  await expect(repoLink, 'Zotero 模板来源链接必须指向 https://github.com/kujenga/zotero-mcp').toBeVisible({ timeout: 6_000 });
  const href = await repoLink.getAttribute('href');
  expect(href).toContain('https://github.com/kujenga/zotero-mcp');

  // 2) 命令包含 uvx zotero-mcp（核对表单文本或命令输入框）
  const formSnapshot = await modal.evaluate((el) => {
    const vals = [...el.querySelectorAll('input, textarea')].map((i) => `${i.name || ''}:${i.value || ''}`).join('\n');
    return `${el.innerText || ''}\n${vals}`;
  });
  expect(formSnapshot, 'Zotero 模板命令必须为 uvx zotero-mcp').toMatch(/uvx\s+zotero-mcp|zotero-mcp/);

  // 3) 默认本地桌面端模式：不提示缺少 ZOTERO_API_KEY 或 ZOTERO_LIBRARY_ID
  expect(formSnapshot, '默认本地桌面端模式不应提示缺少 ZOTERO_API_KEY').not.toMatch(/缺少.*ZOTERO_API_KEY|必填.*ZOTERO_API_KEY/);
  expect(formSnapshot, '默认本地桌面端模式不应提示缺少 ZOTERO_LIBRARY_ID').not.toMatch(/缺少.*ZOTERO_LIBRARY_ID|必填.*ZOTERO_LIBRARY_ID/);

  // 4) 直接点击添加应成功落盘且预置 ZOTERO_LOCAL=true（随后清理该条目供 T07 独立验证）
  const postPromise = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/mcp'), { timeout: 10_000 });
  const submitBtn = await submitAddFormButton(modal);
  await submitBtn.click();
  const postRes = await postPromise;
  expect(postRes.status(), 'Zotero 本地免密钥模式直接添加应返 200').toBe(200);

  const saved = srv.readClaudeJson().mcpServers?.zotero;
  expect(saved, '应写入 ~/.claude.json 的 zotero 条目').toBeTruthy();
  expect(saved.command).toBe('uvx');
  expect(saved.args).toContain('zotero-mcp');
  expect(saved.env?.ZOTERO_LOCAL).toBe('true');

  // 清理以不影响 T07
  await srv.api('DELETE', '/api/mcp/zotero');
});

test('T07 [行为7·Zotero切换Web API强校验与切回本地清残留凭据] Web模式缺项前后端双阻断，切回本地提交仅留ZOTERO_LOCAL=true', async ({ page }) => {
  try {
    // 1) 后端直接校验：templateId="zotero" 非本地模式缺少 ZOTERO_API_KEY / ZOTERO_LIBRARY_ID 须返 400
    const badApi = await srv.api('POST', '/api/mcp', {
      name: 'zotero',
      templateId: 'zotero',
      scope: 'user',
      transport: 'stdio',
      command: 'uvx',
      args: ['zotero-mcp'],
      env: { ZOTERO_LOCAL: 'false' },
    });
    expect(badApi.status, `后端 Zotero Web 模式缺必填项须返 400，实际 ${badApi.status}: ${badApi.text}`).toBe(400);

    // 2) 前端交互：切到 Web API 模式 -> 留空点击添加被阻断
    await bootApp(page, srv.base, { cleanStorage: true });
    const panel = await openMcpSettingsTab(page);
    const modal = await openAddMcpModal(page, panel);
    await selectBuiltinTemplate(modal, /Zotero/i);

    const webModeBtn = modal.getByRole('button', { name: /Web\s*API/i }).first()
      .or(modal.getByRole('radio', { name: /Web\s*API/i }).first())
      .or(modal.getByText(/Web\s*API/i).first());
    await expect(webModeBtn, 'Zotero 模板须提供 Web API 模式切换').toBeVisible({ timeout: 6_000 });
    await webModeBtn.click();
    await page.waitForTimeout(150);

    let postCount = 0;
    const onReq = (req) => {
      if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/mcp')) postCount += 1;
    };
    page.on('request', onReq);

    const submitBtn = await submitAddFormButton(modal);
    await submitBtn.click();
    await page.waitForTimeout(300);
    expect(postCount, 'Zotero Web 模式留空 API Key / Library ID 时前端必须阻断提交').toBe(0);

    // 3) 在 Web 模式填入凭据后再切回本地桌面端模式并点击添加 -> 彻底清除残留 Web 凭据
    const keyInput = modal.locator('input[name*="ZOTERO_API_KEY" i], input[placeholder*="API" i], input[type="password"]').first();
    await expect(keyInput, 'Web API 模式须显示 ZOTERO_API_KEY 输入框').toBeVisible({ timeout: 6_000 });
    await keyInput.fill('zot-stale-api-key-9999');

    const libIdInput = modal.locator('input[name*="ZOTERO_LIBRARY_ID" i], input[placeholder*="Library" i], input[placeholder*="ID" i]').first();
    await expect(libIdInput, 'Web API 模式须显示 ZOTERO_LIBRARY_ID 输入框').toBeVisible({ timeout: 6_000 });
    await libIdInput.fill('1234567');

    const localModeBtn = modal.getByRole('button', { name: /本地|桌面/i }).first()
      .or(modal.getByRole('radio', { name: /本地|桌面/i }).first())
      .or(modal.getByText(/本地桌面/).first());
    await expect(localModeBtn, '须可切换回本地桌面端模式').toBeVisible({ timeout: 6_000 });
    await localModeBtn.click();
    await page.waitForTimeout(150);

    const postPromise = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/mcp'), { timeout: 10_000 });
    await submitBtn.click();
    const postRes = await postPromise;
    page.off('request', onReq);
    expect(postRes.status(), '切回本地模式提交须返 200').toBe(200);

    const savedEnv = srv.readClaudeJson().mcpServers?.zotero?.env || {};
    expect(savedEnv.ZOTERO_LOCAL, '切回本地模式落盘须保留 ZOTERO_LOCAL=true').toBe('true');
    expect(savedEnv.ZOTERO_API_KEY, '切回本地模式必须清除残留 ZOTERO_API_KEY').toBeUndefined();
    expect(savedEnv.ZOTERO_LIBRARY_ID, '切回本地模式必须清除残留 ZOTERO_LIBRARY_ID').toBeUndefined();
    expect(savedEnv.ZOTERO_LIBRARY_TYPE, '切回本地模式必须清除残留 ZOTERO_LIBRARY_TYPE').toBeUndefined();
  } finally {
    await srv.api('DELETE', '/api/mcp/zotero').catch(() => {});
  }
});

test('T08 [行为8·随包uv可用时不误报缺uv且保留Paper Search约束] Fetch/Paper Search/Zotero无缺uv横幅，Paper Search含--with mcp<2', async ({ page }) => {
  // 构造仅随包提供 uv/uvx、系统 PATH 不含 uv 的桌面随包隔离后端
  const tmp = makeTempDir('t08-uv');
  let bundledSrv;
  try {
    const rtRoot = path.join(tmp, 'rt');
    const rtBin = path.join(rtRoot, 'bin');
    fs.mkdirSync(rtBin, { recursive: true });
    const rtNode = cloneNodeBinary(path.join(rtBin, IS_WIN ? 'node.exe' : 'node'));
    if (!IS_WIN) {
      for (const [n, ver] of [['uv', 'uv 0.6.10'], ['uvx', 'uvx 0.6.10'], ['npm', '10.9.2'], ['npx', '10.9.2'], ['rg', 'rg 14.1.1'], ['cloudflared', '2026.2.1']]) {
        fs.writeFileSync(path.join(rtBin, n), `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
      }
      const files = ['node', 'npm', 'npx', 'uv', 'uvx', 'rg', 'cloudflared'].map((n) => {
        const b = fs.readFileSync(path.join(rtBin, n));
        return { path: `bin/${n}`, size: b.length, sha256: sha256Hex(b), executable: true };
      });
      writeJson(path.join(rtRoot, 'manifest.json'), {
        schemaVersion: 1,
        target: HOST_TARGET,
        generatedAt: new Date().toISOString(),
        signatureMode: 'none',
        tools: {
          node: { version: '22.14.0', license: 'MIT', emulated: false, entry: 'bin/node' },
          uv: { version: '0.6.10', license: 'MIT', emulated: false, entry: 'bin/uv' },
          rg: { version: '14.1.1', license: 'MIT', emulated: false, entry: 'bin/rg' },
          cloudflared: { version: '2026.2.1', license: 'Apache-2.0', emulated: false, entry: 'bin/cloudflared' },
        },
        files,
      });
    }

    bundledSrv = await startIsolatedServer({
      tag: 't08-ui',
      nodeExecPath: rtNode,
      includeSystemPath: false,
      isolateNetwork: true,
      mockEmptyScutil: true,
    });

    await bootApp(page, bundledSrv.base, { cleanStorage: true });
    const panel = await openMcpSettingsTab(page);
    const modal = await openAddMcpModal(page, panel);

    for (const [labelRe, name] of [[/\bFetch\b/i, 'Fetch'], [/Paper\s*Search/i, 'Paper Search'], [/Zotero/i, 'Zotero']]) {
      await selectBuiltinTemplate(modal, labelRe);
      const snap = await modal.evaluate((el) => {
        const vals = [...el.querySelectorAll('input, textarea')].map((i) => i.value || '').join('\n');
        return `${el.innerText || ''}\n${vals}`;
      });
      expect(snap, `随包 uv 可用时「${name}」严禁弹出「未检测到 uv」横幅`).not.toMatch(/未检测到\s*uv|未安装\s*uv|uv\s*未安装/i);
      expect(snap, `随包 uv 可用时「${name}」说明不再提示需手动安装 uv`).not.toMatch(/需要\s*uv|需先安装\s*uv|需手动安装\s*uv|手动安装\s*uv|请先安装\s*uv|安装\s*uv\b|brew\s+install\s+uv/i);

      if (name === 'Paper Search') {
        expect(snap, 'Paper Search 模板必须保留 --with mcp<2 版本约束').toContain('--with');
        expect(snap, 'Paper Search 模板必须保留 mcp<2').toContain('mcp<2');
        expect(snap, 'Paper Search 模板必须保留 paper_search_mcp.server').toContain('paper_search_mcp.server');
      }
    }
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    if (bundledSrv) await bundledSrv.stop();
    rmDirSafe(tmp);
  }
});

test('T09 [行为9·Filesystem缺目录与非法路径前后端双层拦截] 前端阻断空目录，后端400拦截缺目录与相对/~/路径且零落盘', async ({ page }) => {
  try {
    // 1) 后端直接校验：缺允许目录、含 ~/、含相对路径均返 400 且不写入配置
    const badPayloads = [
      ['缺允许目录', { name: 'filesystem', templateId: 'filesystem', scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] }],
      ['含 ~/ 路径', { name: 'filesystem', templateId: 'filesystem', scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/ok', '~/bad'] }],
      ['含相对路径', { name: 'filesystem', templateId: 'filesystem', scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', './rel-bad'] }],
    ];
    for (const [label, body] of badPayloads) {
      const r = await srv.api('POST', '/api/mcp', body);
      expect(r.status, `Filesystem ${label} 后端必须返回 400，实际 ${r.status}: ${r.text}`).toBe(400);
      expect(typeof r.json?.error).toBe('string');
    }
    expect(srv.readClaudeJson().mcpServers?.filesystem, '400 拦截后绝不得写入 filesystem 条目').toBeUndefined();

    // 2) 前端选择 Filesystem 模板不选目录直接点击添加 -> 前端阻断并提示有效绝对路径
    await bootApp(page, srv.base, { cleanStorage: true });
    const panel = await openMcpSettingsTab(page);
    const modal = await openAddMcpModal(page, panel);
    await selectBuiltinTemplate(modal, /Filesystem/i);

    let postCount = 0;
    const onReq = (req) => {
      if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/mcp')) postCount += 1;
    };
    page.on('request', onReq);

    const submitBtn = await submitAddFormButton(modal);
    await submitBtn.click();
    await page.waitForTimeout(300);
    page.off('request', onReq);

    expect(postCount, 'Filesystem 未选择目录时前端必须阻断提交').toBe(0);
    await expect(modal, '前端须明确提示须提供有效绝对路径目录').toContainText(/绝对路径|选择.*目录|允许目录/);
  } finally {
    await srv.api('DELETE', '/api/mcp/filesystem').catch(() => {});
  }
});

test('T10 [行为10·Filesystem含空格目录完整落盘不拆分] 选择目录加入/tmp/My Project Dir后args作为单个完整数组元素保存', async ({ page }) => {
  const spaceDir = '/tmp/My Project Dir';
  await bootApp(page, srv.base, { cleanStorage: true });

  // 在无头浏览器中代为应答原生系统目录对话框端点（真实 POST /api/mcp 写盘完全不拦截）
  await page.route((url) => urlMatchesPath(url.toString(), '/api/pick-directory'), (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ path: spaceDir, canceled: false }),
  }));

  const panel = await openMcpSettingsTab(page);
  const modal = await openAddMcpModal(page, panel);
  await selectBuiltinTemplate(modal, /Filesystem/i);

  const pickBtn = modal.getByRole('button', { name: /选择目录/ }).first();
  await expect(pickBtn, 'Filesystem 模板须展示「选择目录」按钮').toBeVisible({ timeout: 6_000 });
  await pickBtn.click();
  await expect(modal, '选中含空格目录后须在目录列表展示').toContainText(spaceDir, { timeout: 6_000 });

  const postPromise = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/mcp'), { timeout: 10_000 });
  const submitBtn = await submitAddFormButton(modal);
  await submitBtn.click();
  const postRes = await postPromise;
  expect(postRes.status(), 'Filesystem 添加含空格目录须返 200').toBe(200);

  const saved = srv.readClaudeJson().mcpServers?.filesystem;
  expect(saved, '应写入 ~/.claude.json 的 filesystem 条目').toBeTruthy();
  expect(saved.args, `含空格目录 "${spaceDir}" 须作为单个完整数组元素保存`).toContain(spaceDir);
  expect(saved.args, '含空格目录严禁被按空格拆分').not.toContain('/tmp/My');
  expect(saved.args, '含空格目录严禁被按空格拆分').not.toContain('Project');

  await srv.api('DELETE', '/api/mcp/filesystem');
});

test('T11 [行为11·必填API Key模板阻断与掩码切换] Tavily密钥默认password可切显隐，留空前后端双阻断返400', async ({ page }) => {
  try {
    // 1) 后端直接调用带 templateId="tavily" 空密钥返 400
    const badApi = await srv.api('POST', '/api/mcp', {
      name: 'tavily',
      templateId: 'tavily',
      scope: 'user',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'tavily-mcp@latest'],
      env: { TAVILY_API_KEY: '' },
    });
    expect(badApi.status, `后端 Tavily 空密钥须返 400，实际 ${badApi.status}: ${badApi.text}`).toBe(400);
    expect(srv.readClaudeJson().mcpServers?.tavily, '400 拦截后不得落盘 tavily').toBeUndefined();

    // 2) 前端 Tavily 密钥框默认 type="password" 且可切换显隐，留空提交被阻断
    await bootApp(page, srv.base, { cleanStorage: true });
    const panel = await openMcpSettingsTab(page);
    const modal = await openAddMcpModal(page, panel);
    await selectBuiltinTemplate(modal, /Tavily/i);

    const secretInput = modal.locator('input[type="password"]').first();
    await expect(secretInput, 'Tavily API Key 输入框默认必须为 type="password" 掩码状态').toBeVisible({ timeout: 6_000 });
    await secretInput.fill('tvly-test-mask-1234');
    expect(await secretInput.getAttribute('type')).toBe('password');

    // 查找紧邻密钥框的显隐切换按钮
    const toggleBtn = secretInput.locator('xpath=following-sibling::button[1]')
      .or(modal.getByRole('button', { name: /显示|隐藏|显隐|查看密钥/i }).first());
    await expect(toggleBtn, '密钥输入框须提供切换显隐按钮').toBeVisible({ timeout: 6_000 });
    await toggleBtn.click();
    const revealed = await modal.evaluate((el) => [...el.querySelectorAll('input')].some((i) => i.type === 'text' && i.value === 'tvly-test-mask-1234'));
    expect(revealed, '点击显示密钥后输入框应切换为 type="text"').toBe(true);

    await toggleBtn.click();
    const maskedAgain = await modal.evaluate((el) => [...el.querySelectorAll('input')].some((i) => i.type === 'password' && i.value === 'tvly-test-mask-1234'));
    expect(maskedAgain, '再次点击应恢复 type="password" 掩码状态').toBe(true);

    // 清空密钥尝试提交 -> 前端阻断
    const pwInputAgain = modal.locator('input[type="password"]').first();
    await pwInputAgain.fill('');

    let postCount = 0;
    const onReq = (req) => {
      if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/mcp')) postCount += 1;
    };
    page.on('request', onReq);

    const submitBtn = await submitAddFormButton(modal);
    await submitBtn.click();
    await page.waitForTimeout(300);
    page.off('request', onReq);

    expect(postCount, 'Tavily 密钥留空时前端必须阻断提交').toBe(0);
    await expect(modal, '留空提交时须提示并高亮缺失必填项').toContainText(/TAVILY_API_KEY|必填|API\s*Key/i);
  } finally {
    await srv.api('DELETE', '/api/mcp/tavily').catch(() => {});
  }
});

test('T12 [行为12·勾选占位保存放行落盘且跳过自动探测] allowIncomplete=true成功保存、零自动ping并展示补填轻提示', async ({ page }) => {
  try {
    await bootApp(page, srv.base, { cleanStorage: true });
    const panel = await openMcpSettingsTab(page);
    const modal = await openAddMcpModal(page, panel);
    await selectBuiltinTemplate(modal, /Tavily/i);

    const checkbox = modal.getByLabel(/仍要先保存/).first()
      .or(modal.locator('label').filter({ hasText: /仍要先保存/ }).locator('input[type="checkbox"]').first());
    await expect(checkbox, '须提供「仍要先保存（稍后补填）」勾选框').toBeVisible({ timeout: 6_000 });
    await checkbox.check();

    let postBody = null;
    let autoPingCount = 0;
    const onReq = (req) => {
      if (req.method() === 'POST' && urlMatchesPath(req.url(), '/api/mcp')) {
        try { postBody = req.postDataJSON(); } catch { postBody = null; }
      }
      if (req.method() === 'GET' && /\/api\/mcp\/tavily\/ping(?:\?|$)/.test(req.url())) {
        autoPingCount += 1;
      }
    };
    page.on('request', onReq);

    const postPromise = page.waitForResponse((r) => r.request().method() === 'POST' && urlMatchesPath(r.url(), '/api/mcp'), { timeout: 10_000 });
    const submitBtn = await submitAddFormButton(modal);
    await submitBtn.click();
    const postRes = await postPromise;

    expect(postRes.status(), '勾选占位保存提交须返 200').toBe(200);
    expect(postBody?.allowIncomplete, '请求体须显式携带 allowIncomplete: true').toBe(true);
    expect(srv.readClaudeJson().mcpServers?.tavily, '占位保存须成功落盘 ~/.claude.json').toBeTruthy();

    // 等待观察期：确认未自动发起 ping 且展示补齐必填项轻提示
    await page.waitForTimeout(1200);
    page.off('request', onReq);
    expect(autoPingCount, '占位保存后严禁自动发起连通探测 /ping').toBe(0);
    await expect(panel, '占位保存后须展示补齐必填项再测试的轻量提示').toContainText(/补齐|补填|稍后|配置.*后再测试|尚未填写/, { timeout: 6_000 });
  } finally {
    await srv.api('DELETE', '/api/mcp/tavily').catch(() => {});
  }
});

test('T13 [行为13·OAuth远程MCP返回needs-auth并直达一键登录] ping返回needs-auth/needsAuth=true，点击「立即去登录」触发POST /login', async ({ page }) => {
  // 1) 先核验对外 HTTP 接口契约
  const pingApi = await srv.api('GET', '/api/mcp/r360-oauth-demo/ping');
  expect(pingApi.status, `OAuth 远程 MCP ping 须返 200: ${pingApi.text}`).toBe(200);
  expect(pingApi.json?.status, `须返回 status: "needs-auth"，实际: ${pingApi.text}`).toBe('needs-auth');
  expect(pingApi.json?.needsAuth, `须返回 needsAuth: true，实际: ${pingApi.text}`).toBe(true);
  expect(pingApi.json?.viaMirror).toBe(false);

  // 2) 页面打开扩展 -> MCP，对 r360-oauth-demo 执行探测，验证待授权引导卡与「立即去登录」按钮
  await bootApp(page, srv.base, { cleanStorage: true });
  const panel = await openMcpSettingsTab(page);

  const card = panel.locator('[data-testid*="mcp"], li, article, section, div')
    .filter({ hasText: 'r360-oauth-demo' })
    .filter({ has: page.getByRole('button', { name: /测试|探测|连接|刷新/ }) })
    .last();
  await expect(card, 'MCP 列表须展示 r360-oauth-demo 卡片').toBeVisible({ timeout: 10_000 });

  const testBtn = card.getByRole('button', { name: /测试|探测|检查/ }).first();
  await expect(testBtn, '卡片须提供测试连通按钮').toBeVisible({ timeout: 6_000 });
  const pingResp = page.waitForResponse((r) => r.request().method() === 'GET' && /\/api\/mcp\/r360-oauth-demo\/ping/.test(r.url()), { timeout: 15_000 });
  await testBtn.click();
  await pingResp;

  const loginBtn = panel.getByRole('button', { name: /立即去登录/ }).first();
  await expect(loginBtn, 'needs-auth 状态下界面必须展示待授权引导卡与「立即去登录」按钮').toBeVisible({ timeout: 8_000 });

  const loginReqPromise = page.waitForRequest((req) => req.method() === 'POST' && /\/api\/mcp\/r360-oauth-demo\/login(?:\?|$)/.test(req.url()), { timeout: 8_000 });
  await loginBtn.click();
  const loginReq = await loginReqPromise;
  expect(loginReq.method()).toBe('POST');
});

test('T25 [行为25·公网受限访问9项接口分级隔离与前端禁用] 无参mcp/config脱敏200，其余7项写/探测/登录/选目录全返403且UI禁用', async ({ page }) => {
  allowExpectedConsoleError(page, /403|LOCAL_ONLY|TUNNEL_SCOPE_RESTRICTED/i);

  const tun = await srv.startTunnelAndLogin('standard', 'r360-t25-std', 'R360!RemoteGate#2026', '203.0.113.60');
  const edge = await startTunnelEdgeProxy(srv.port, tun.hostname, { cfIp: tun.cfIp, cookie: tun.cookie });
  try {
    // 1) 无参 GET /api/mcp -> 200 脱敏只读快照且 syncing: false
    const rList = await httpRaw(srv.port, { method: 'GET', path: '/api/mcp', headers: tun.headers() });
    expect(rList.status, `无参 GET /api/mcp 须返 200: ${rList.text}`).toBe(200);
    expect(rList.json?.syncing, `受限态无参 GET /api/mcp 的 syncing 须为 false: ${rList.text}`).toBe(false);
    expect(rList.text.includes(T25_SECRET_ENV), '无参 GET /api/mcp 严禁泄露明文 env 密钥').toBe(false);
    expect(rList.text.includes(T25_SECRET_HDR), '无参 GET /api/mcp 严禁泄露明文 header 密钥').toBe(false);

    // 2) GET /api/mcp/:name/config -> 200 脱敏配置且带 Cache-Control: no-store
    const rCfgStdio = await httpRaw(srv.port, { method: 'GET', path: '/api/mcp/r360-sec-stdio/config', headers: tun.headers() });
    expect(rCfgStdio.status, `受限态 GET config(stdio) 须返 200: ${rCfgStdio.text}`).toBe(200);
    expect(String(rCfgStdio.headers['cache-control'] || '')).toMatch(/no-store/i);
    expect(rCfgStdio.text.includes(T25_SECRET_ENV), '受限态 GET config 严禁泄露敏感 env 值').toBe(false);

    const rCfgHttp = await httpRaw(srv.port, { method: 'GET', path: '/api/mcp/r360-sec-http/config', headers: tun.headers() });
    expect(rCfgHttp.status, `受限态 GET config(http) 须返 200: ${rCfgHttp.text}`).toBe(200);
    expect(String(rCfgHttp.headers['cache-control'] || '')).toMatch(/no-store/i);
    expect(rCfgHttp.text.includes(T25_SECRET_HDR), '受限态 GET config 严禁泄露敏感 header 值').toBe(false);

    // 3) 其余 7 项全部返回 403
    const blockedCalls = [
      ['GET /api/mcp?fresh=1', { method: 'GET', path: '/api/mcp?fresh=1' }],
      ['GET /api/mcp/:name/ping', { method: 'GET', path: '/api/mcp/r360-sec-stdio/ping' }],
      ['POST /api/mcp', { method: 'POST', path: '/api/mcp', body: { name: 'r360-remote-add', scope: 'user', transport: 'stdio', command: 'node', args: ['-v'] } }],
      ['PUT /api/mcp/:name/config', { method: 'PUT', path: '/api/mcp/r360-sec-stdio/config', body: { name: 'r360-sec-stdio', scope: 'user', transport: 'stdio', command: 'node', args: ['-v'] } }],
      ['POST /api/mcp/preview-tools', { method: 'POST', path: '/api/mcp/preview-tools', body: { command: 'node', args: ['-v'] } }],
      ['POST /api/mcp/:name/login', { method: 'POST', path: '/api/mcp/r360-oauth-demo/login' }],
      ['POST /api/pick-directory', { method: 'POST', path: '/api/pick-directory' }],
    ];
    for (const [label, opts] of blockedCalls) {
      const r = await httpRaw(srv.port, { ...opts, headers: tun.headers() });
      expect(r.status, `公网受限态 ${label} 必须返回 403，实际 ${r.status}: ${r.text}`).toBe(403);
      expect(['LOCAL_ONLY', 'TUNNEL_SCOPE_RESTRICTED']).toContain(r.json?.code);
    }

    // 4) 浏览器经公网受限隧道进入设置 -> 扩展 -> MCP：添加/探测/写操作按钮须隐藏或禁用
    await bootApp(page, edge.base, { cleanStorage: true, skipDismissApi: true });
    const panel = await openMcpSettingsTab(page);
    const restrictedButtons = panel.getByRole('button', { name: /^添加$|添加\s*MCP|添加服务器|测试连接|测试|探测|立即去登录/ });
    const btnCount = await restrictedButtons.count();
    for (let i = 0; i < btnCount; i += 1) {
      const b = restrictedButtons.nth(i);
      if (await b.isVisible().catch(() => false)) {
        expect(await b.isDisabled(), `公网受限态可见写/探测按钮 [${await b.innerText()}] 必须禁用`).toBe(true);
      }
    }
  } finally {
    await page.goto('about:blank', { timeout: 5_000 }).catch(() => {});
    await edge.close();
    await srv.api('POST', '/api/tunnel/stop').catch(() => {});
  }
});
