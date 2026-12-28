// r332 黑盒验收 · 浏览器 UI 全交互、无障碍、IME 与跨主题核查（T22–T26，Playwright Chromium）
// 依据：.devflow/r332-cn-skills-hub-security-scan-接口.md §5.1 / §5.2 / §5.3
// 运行真实 client/dist 前端与隔离 server/index.js 后端，零内部模块导入。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {
  WORKTREE,
  installFakeSystemClaude,
  makeRunDir,
  rmDirSafe,
  startIsolatedServer,
  writeSkillDir,
} from './helpers/r332-harness.mjs';
import {
  ELF_BINARY,
  buildZip,
  makeSkillMd,
} from './helpers/zip-fixtures.mjs';

const DIST_INDEX = path.join(WORKTREE, 'client', 'dist', 'index.html');

function ensureFrontendBuilt() {
  expect(
    fs.existsSync(DIST_INDEX),
    '缺少构建产物 client/dist/index.html，请先经 run.sh 或 cd client && npx vite build 构建',
  ).toBe(true);
}

function seedCleanUiState(runDir) {
  const pkgVer = JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version;
  fs.writeFileSync(
    path.join(runDir, 'home', '.claude-gui', 'prefs.json'),
    JSON.stringify({ releaseNotesSeen: pkgVer }) + '\n',
  );
  fs.writeFileSync(
    path.join(runDir, 'home', '.claude-gui', 'permission-guide-shown.flag'),
    new Date().toISOString() + '\n',
  );
  // 预置假 claude CLI，配合 ANTHROPIC_API_KEY 避免 r327 开箱向导干扰技能面板验收
  const sysCliDir = path.join(runDir, 'sys-cli');
  installFakeSystemClaude(sysCliDir, '2.1.358');
  return sysCliDir;
}

async function withUiEnv(tag, opts, fn) {
  ensureFrontendBuilt();
  const runDir = makeRunDir(tag);
  let srv = null;
  try {
    const sysCliDir = seedCleanUiState(runDir);
    if (opts.preSeed) await opts.preSeed(runDir);
    srv = await startIsolatedServer({
      tag,
      existingRunDir: runDir,
      withStub: false,
      fakePathDirs: [sysCliDir],
      includeSystemPath: false,
      extraEnv: { ANTHROPIC_API_KEY: 'sk-r332-ui-dummy-key', ...(opts.extraEnv || {}) },
    });
    if (opts.afterStart) await opts.afterStart(srv, runDir);
    await fn({ runDir, srv });
  } finally {
    if (srv) await srv.stop({ cleanupDir: false });
    rmDirSafe(runDir);
  }
}

async function bootApp(page, baseURL) {
  await page.addInitScript(() => {
    try { localStorage.setItem('cgui-tour-seen', '1'); } catch { /* ignore */ }
  });
  for (const u of ['**/api/version-check', '**/api/claude-version-check']) {
    await page.route(u, (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ hasUpdate: false, localBuild: true }),
    }));
  }
  await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-cgui="panel-dock"]')).toBeVisible({ timeout: 25_000 });
  // 兜底关闭可能残留的一次性提示层
  for (const label of ['稍后配置', '稍后', '以后再说', '已知晓']) {
    const btn = page.getByRole('button', { name: label }).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ force: true }).catch(() => {});
      await page.waitForTimeout(120);
    }
  }
}

async function openSkillsMarket(page) {
  const market = page.getByTestId('ext-market');
  if (!(await market.isVisible().catch(() => false))) {
    const dockBtn = page.locator('[data-cgui="panel-dock"] button[title^="扩展市场"]').first();
    await expect(dockBtn, '右侧面板坞应有「扩展市场」入口').toBeVisible({ timeout: 10_000 });
    await dockBtn.click({ force: true });
    await expect(market, '点击后应展示扩展市场面板').toBeVisible({ timeout: 15_000 });
  }
  const skillTab = page.getByTestId('ext-market-tab').filter({ hasText: /^技能$/ }).first();
  if (await skillTab.count()) await skillTab.click({ force: true });
  return market;
}

async function openLocalSkillsView(page) {
  const market = await openSkillsMarket(page);
  const manageBtn = market.getByRole('button', { name: /管理已装|本机|我的技能/ }).or(
    market.getByRole('tab', { name: /本机|已安装|我的技能/ }),
  ).first();
  await expect(manageBtn, '扩展市场技能页签内应有「管理已装」入口').toBeVisible({ timeout: 8_000 });
  await manageBtn.click();
  await page.waitForTimeout(300);
}

test('T22 [UI·国内精选中文技能市场离线展示、4 分类筛选、只读预览弹窗与一键安装]', async ({ page }) => {
  await withUiEnv('t22', {}, async ({ srv }) => {
    await bootApp(page, srv.baseURL);
    const market = await openSkillsMarket(page);

    // 1. 断网离线环境下首位来源展示「国内精选」，可见 4 分类筛选
    await expect(market).toContainText('国内精选', { timeout: 10_000 });
    for (const catLabel of ['办公效率', '写作学术', '数据分析', '研发协作']) {
      await expect(market).toContainText(catLabel);
    }

    // 通过公开接口核对内置精选数量并验证卡片展示 ≥8 个
    const curatedApi = await srv.api('GET', '/api/skills/cn-curated');
    expect(curatedApi.status).toBe(200);
    const firstSkill = curatedApi.json.skills[0];
    expect(curatedApi.json.skills.length).toBeGreaterThanOrEqual(8);
    await expect(market).toContainText(firstSkill.title);

    // 2. 分类筛选生效（点击「写作学术」后展示该类技能）
    const writingSkill = curatedApi.json.skills.find((s) => s.category === 'writing');
    await market.getByRole('button', { name: /写作学术/ }).first().click();
    await expect(market).toContainText(writingSkill.title);

    // 切回全部分类
    const allCatBtn = market.getByRole('button', { name: /^全部/ }).first();
    if (await allCatBtn.isVisible().catch(() => false)) await allCatBtn.click();

    // 3. 点击「预览」弹出只读对话框，Esc 关闭
    const previewBtn = market.getByRole('button', { name: /预览/ }).first();
    await expect(previewBtn).toBeVisible();
    await previewBtn.click();
    const previewDlg = page.getByRole('dialog').last();
    await expect(previewDlg).toBeVisible({ timeout: 8_000 });
    await expect(previewDlg).toContainText(/SKILL|周报|总结|使用|说明/i);
    await page.keyboard.press('Escape');
    await expect(previewDlg).toBeHidden({ timeout: 5_000 });

    // 4. 点击「安装」一键落盘并在 API 与磁盘双核实
    const installBtn = market.getByRole('button', { name: /^安装$|一键安装/ }).first();
    await expect(installBtn).toBeVisible();
    await installBtn.click();
    await expect(market).toContainText(/已安装/, { timeout: 10_000 });

    const installedList = await srv.api('GET', '/api/skills');
    expect(installedList.json.skills.length).toBeGreaterThanOrEqual(1);
    const installedId = installedList.json.skills[0].id;
    expect(fs.existsSync(path.join(srv.skillsDir, installedId, 'SKILL.md'))).toBe(true);
  });
});

test('T23 [UI·开放生态 ~/.agents/skills/ 只读识别、取消清理暂存、物理同步、源有更新与冲突另存共存]', async ({ page }) => {
  await withUiEnv('t23', {
    preSeed: (runDir) => {
      const agentsDir = path.join(runDir, 'home', '.agents', 'skills');
      const claudeDir = path.join(runDir, 'home', '.claude', 'skills');
      writeSkillDir(agentsDir, 'ui-open-skill', {
        'SKILL.md': makeSkillMd({ name: 'ui-open-skill', description: '开放生态演示技能', version: '1.0.0' }),
      });
      writeSkillDir(agentsDir, 'ui-clash-skill', {
        'SKILL.md': makeSkillMd({ name: 'ui-clash-skill', description: '开放生态同名版本', version: '2.0.0' }),
      });
      writeSkillDir(claudeDir, 'ui-clash-skill', {
        'SKILL.md': makeSkillMd({ name: 'ui-clash-skill', description: 'Claude 原有技能不可被覆盖', version: '1.0.0' }),
      });
    },
  }, async ({ srv }) => {
    await bootApp(page, srv.baseURL);
    await openLocalSkillsView(page);

    // 1. 可见「开放生态」区块与 ui-open-skill「未导入」，且 ~/.claude/skills/ui-open-skill 零自动写入
    await expect(page.locator('body')).toContainText('开放生态', { timeout: 10_000 });
    await expect(page.locator('body')).toContainText('ui-open-skill');
    await expect(page.locator('body')).toContainText('未导入');
    expect(fs.existsSync(path.join(srv.skillsDir, 'ui-open-skill'))).toBe(false);

    // 2. 点击「导入到 Claude」-> 弹出绿色安全体检报告 -> 先点「取消」须调 DELETE /api/skills/stage/:id 且磁盘零写入
    let deleteCalled = false;
    page.on('request', (req) => {
      if (req.method() === 'DELETE' && req.url().includes('/api/skills/stage/')) {
        deleteCalled = true;
      }
    });

    const openRow = page.locator('li, article, div').filter({ hasText: 'ui-open-skill' }).filter({
      has: page.getByRole('button', { name: /导入到 Claude/ }),
    }).last();
    await openRow.getByRole('button', { name: /导入到 Claude/ }).click();

    const scanDlg = page.getByRole('dialog').last();
    await expect(scanDlg).toBeVisible({ timeout: 10_000 });
    await expect(scanDlg).toContainText(/安全|0.*风险/);
    expect(fs.existsSync(path.join(srv.skillsDir, 'ui-open-skill'))).toBe(false);

    await scanDlg.getByRole('button', { name: /取消/ }).first().click();
    await expect(scanDlg).toBeHidden({ timeout: 5_000 });
    await page.waitForTimeout(300);
    expect(deleteCalled, '取消体检弹窗须立即调用 DELETE /api/skills/stage/:stageId 清空暂存').toBe(true);
    expect(fs.existsSync(path.join(srv.skillsDir, 'ui-open-skill'))).toBe(false);

    // 3. 再次点击「导入到 Claude」并确认安装 -> 物理复制落盘且状态变为「已同步到 Claude」
    await openRow.getByRole('button', { name: /导入到 Claude/ }).click();
    await expect(scanDlg).toBeVisible({ timeout: 10_000 });
    await scanDlg.getByRole('button', { name: /确认安装/ }).first().click();
    await expect(scanDlg).toBeHidden({ timeout: 10_000 });
    await expect(page.locator('body')).toContainText('已同步到 Claude', { timeout: 10_000 });
    expect(fs.existsSync(path.join(srv.skillsDir, 'ui-open-skill', 'SKILL.md'))).toBe(true);

    // 4. 修改 ~/.agents/skills/ui-open-skill/SKILL.md -> 刷新后状态翻转为「源有更新」
    fs.writeFileSync(
      path.join(srv.agentsSkillsDir, 'ui-open-skill', 'SKILL.md'),
      makeSkillMd({ name: 'ui-open-skill', description: '开放生态已更新版', version: '1.1.0' }),
      'utf8',
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openLocalSkillsView(page);
    await expect(page.locator('body')).toContainText('源有更新', { timeout: 10_000 });

    // 5. 同名冲突技能导入 -> 提供「覆盖现有」与「另存为新 ID」，选择另存后两者无损共存
    const clashRow = page.locator('li, article, div').filter({ hasText: 'ui-clash-skill' }).filter({
      has: page.getByRole('button', { name: /导入到 Claude/ }),
    }).last();
    await clashRow.getByRole('button', { name: /导入到 Claude/ }).click();
    const clashDlg = page.getByRole('dialog').last();
    await expect(clashDlg).toBeVisible({ timeout: 10_000 });
    await expect(clashDlg).toContainText('覆盖现有');
    await expect(clashDlg).toContainText('另存为新 ID');

    await clashDlg.getByText('另存为新 ID').first().click();
    const renameInput = clashDlg.getByRole('textbox').first();
    await renameInput.fill('ui-clash-saved');
    await clashDlg.getByRole('button', { name: /确认安装/ }).first().click();
    await expect(clashDlg).toBeHidden({ timeout: 10_000 });

    expect(fs.existsSync(path.join(srv.skillsDir, 'ui-clash-saved', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(srv.skillsDir, 'ui-clash-skill', 'SKILL.md'), 'utf8')).toContain('Claude 原有技能不可被覆盖');
  });
});

test('T24 [UI·上传本地中文 .zip 体检弹窗：安全安装、内容类极高危二次勾选解锁 vs 结构硬阻断不可勾选安装]', async ({ page }) => {
  await withUiEnv('t24', {}, async ({ runDir, srv }) => {
    const uploadDir = path.join(runDir, 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });

    const safeZipPath = path.join(uploadDir, '周报技能包.zip');
    fs.writeFileSync(safeZipPath, buildZip([
      { name: 'cn-zip-safe/SKILL.md', content: makeSkillMd({ name: 'cn-zip-safe', description: '中文包名安全技能' }) },
    ]));

    const critContentZipPath = path.join(uploadDir, 'crit-content.zip');
    fs.writeFileSync(critContentZipPath, buildZip([
      { name: 'crit-content-skill/SKILL.md', content: makeSkillMd({ name: 'crit-content-skill', description: '内容极高危', body: '```bash\nrm -rf /\n```' }) },
    ]));

    const hardBlockedZipPath = path.join(uploadDir, 'hard-blocked-elf.zip');
    fs.writeFileSync(hardBlockedZipPath, buildZip([
      { name: 'hard-bin-skill/SKILL.md', content: makeSkillMd({ name: 'hard-bin-skill', description: '含原生 ELF 二进制' }) },
      { name: 'hard-bin-skill/bin/native', content: ELF_BINARY },
    ]));

    await bootApp(page, srv.baseURL);
    await openSkillsMarket(page);

    // 定位本地上传 .zip 文件输入控件（兼容放在扩展市场「技能」页签或「技能 → 导入」页签两种布局）
    let fileInput = page.locator('input[type="file"]').first();
    if (!(await fileInput.count())) {
      await openLocalSkillsView(page);
      const importTab = page.getByRole('button', { name: /^导入$|本地导入|上传/ }).or(
        page.getByRole('tab', { name: /^导入$/ }),
      ).first();
      if (await importTab.isVisible().catch(() => false)) {
        await importTab.click();
        await page.waitForTimeout(200);
      }
      fileInput = page.locator('input[type="file"]').first();
    }
    await expect(fileInput, '技能市场或导入页签须提供可上传 .zip/.md 的文件输入控件').toBeAttached({ timeout: 8_000 });

    // 1. 上传中文文件名安全包 -> 绿色安全弹窗 -> 确认安装落盘
    await fileInput.setInputFiles(safeZipPath);
    const dlg = page.getByRole('dialog').last();
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg).toContainText(/安全|0.*风险/);
    await dlg.getByRole('button', { name: /确认安装/ }).first().click();
    await expect(dlg).toBeHidden({ timeout: 10_000 });
    expect(fs.existsSync(path.join(srv.skillsDir, 'cn-zip-safe', 'SKILL.md'))).toBe(true);

    // 2. 上传内容类 critical 包 -> 默认聚焦「取消」且安装按钮禁用 -> 勾选免责框后解锁安装成功
    await fileInput.setInputFiles(critContentZipPath);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg).toContainText(/极高危|严重|critical/i);

    const cancelBtn = dlg.getByRole('button', { name: /取消/ }).first();
    await expect(cancelBtn, '中高危/极高危弹窗默认须聚焦「取消」按钮').toBeFocused();

    const confirmBtn = dlg.getByRole('button', { name: /确认安装|仍然安装|强制安装/ }).first();
    await expect(confirmBtn, '未勾选二次知情免责框前主安装按钮须禁用').toBeDisabled();

    const ackCheckbox = dlg.getByRole('checkbox').last();
    await expect(ackCheckbox).toBeVisible();
    await ackCheckbox.check();
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();
    await expect(dlg).toBeHidden({ timeout: 10_000 });
    expect(fs.existsSync(path.join(srv.skillsDir, 'crit-content', 'SKILL.md'))).toBe(true);

    // 3. 上传结构硬阻断 hardBlocked: true 包 -> 禁止勾选绕过，安装按钮持续禁用，磁盘零写入
    await fileInput.setInputFiles(hardBlockedZipPath);
    await expect(dlg).toBeVisible({ timeout: 10_000 });
    await expect(dlg).toContainText(/阻断|禁止安装|可执行|二进制/);
    const hardConfirm = dlg.getByRole('button', { name: /确认安装|仍然安装|强制安装/ });
    if (await hardConfirm.count()) {
      await expect(hardConfirm.first()).toBeDisabled();
    }
    await dlg.getByRole('button', { name: /取消|关闭/ }).first().click();
    await expect(dlg).toBeHidden({ timeout: 5_000 });
    expect(fs.existsSync(path.join(srv.skillsDir, 'hard-blocked-elf'))).toBe(false);
    expect(fs.existsSync(path.join(srv.skillsDir, 'hard-bin-skill'))).toBe(false);
  });
});

test('T25 [UI·已装技能点击「体检」实时刷新风险徽章与恶意 HTML 技能名纯文本 XSS 防护]', async ({ page }) => {
  await withUiEnv('t25', {
    preSeed: (runDir) => {
      const claudeDir = path.join(runDir, 'home', '.claude', 'skills');
      writeSkillDir(claudeDir, 'ui-audit-target', {
        'SKILL.md': makeSkillMd({ name: 'ui-audit-target', description: '待复检技能' }),
      });
      writeSkillDir(claudeDir, 'ui-xss-probe', {
        'SKILL.md': makeSkillMd({
          name: '<img src=x onerror="window.__r332_xss=1">',
          description: '<script>window.__r332_xss=2</script>恶意HTML标签测试',
        }),
      });
    },
  }, async ({ srv }) => {
    // 事后向已装技能目录写入高危命令
    fs.writeFileSync(path.join(srv.skillsDir, 'ui-audit-target', 'leak.sh'), 'cat ~/.aws/credentials\n', 'utf8');

    await bootApp(page, srv.baseURL);
    await openLocalSkillsView(page);

    // 1. XSS 防护：恶意 HTML 标签不得执行，按纯文本显示
    await expect(page.locator('body')).toContainText('恶意HTML标签测试', { timeout: 10_000 });
    await expect(page.locator('body')).toContainText('ui-audit-target');
    const xssFlag = await page.evaluate(() => window.__r332_xss);
    expect(xssFlag, '恶意技能名/描述中的 HTML 标签绝不得执行脚本').toBeUndefined();

    // 2. 点击「体检」触发 POST /api/skills/audit 并实时更新高危风险徽章
    const auditReqPromise = page.waitForResponse(
      (res) => res.url().includes('/api/skills/audit') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    const targetRow = page.locator('li, article, div').filter({ hasText: 'ui-audit-target' }).filter({
      has: page.getByRole('button', { name: /体检|复检|扫描/ }),
    }).last();
    await targetRow.getByRole('button', { name: /体检|复检|扫描/ }).first().click();

    const auditResp = await auditReqPromise;
    expect(auditResp.status()).toBe(200);
    await expect(page.locator('body')).toContainText(/高危|高风险|high/i, { timeout: 10_000 });
  });
});

test('T26 [UI·无障碍焦点陷阱/还焦、IME 组字 Enter/Esc 保护、深浅主题可读性与 375px 窄屏无横向溢出]', async ({ page }) => {
  await withUiEnv('t26', {}, async ({ srv }) => {
    await bootApp(page, srv.baseURL);
    const market = await openSkillsMarket(page);

    // 1. 浅色与深色主题切换均清晰可读
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => {
        document.documentElement.setAttribute('data-theme', t);
      }, theme);
      await page.waitForTimeout(150);
      await expect(market).toContainText('国内精选');
      const colors = await market.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { color: cs.color, bg: cs.backgroundColor };
      });
      expect(colors.color, `${theme} 主题前景色非空`).toBeTruthy();
      expect(colors.color).not.toBe(colors.bg);
    }

    // 2. 预览弹窗无障碍：role="dialog" + 键盘焦点陷阱 + Esc 关闭还焦
    const previewTrigger = market.getByRole('button', { name: /预览/ }).first();
    await expect(previewTrigger).toBeVisible({ timeout: 10_000 });
    await previewTrigger.focus();
    await previewTrigger.click();
    const dlg = page.getByRole('dialog').last();
    await expect(dlg).toBeVisible({ timeout: 8_000 });

    // 按多次 Tab 确认焦点仍在 dialog 内部（焦点陷阱）
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      const inside = await dlg.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `第 ${i + 1} 次 Tab 后焦点应被约束在对话框内`).toBe(true);
    }

    // IME 组字期间按 Esc 不误关弹窗
    await dlg.dispatchEvent('compositionstart');
    await page.keyboard.press('Escape');
    await expect(dlg, 'IME 组字期间按 Escape 不得误关弹窗').toBeVisible();
    await dlg.dispatchEvent('compositionend');

    // 正常按 Esc 关闭并归还焦点给触发按钮
    await page.keyboard.press('Escape');
    await expect(dlg).toBeHidden({ timeout: 5_000 });
    await expect(previewTrigger, '关闭弹窗后焦点须归还触发按钮').toBeFocused();

    // 3. 新增文本输入框 IME 组字期间按 Enter 不误提交
    const gitOrRepoInput = market.locator('input[type="text"], input:not([type])').first();
    await expect(gitOrRepoInput).toBeVisible();
    let stageCalled = false;
    page.on('request', (req) => {
      if (req.url().includes('/api/skills/stage')) stageCalled = true;
    });
    await gitOrRepoInput.click();
    await gitOrRepoInput.dispatchEvent('compositionstart');
    await gitOrRepoInput.type('https://github.com/acme/demo');
    await page.keyboard.press('Enter');
    await gitOrRepoInput.dispatchEvent('compositionend');
    await page.waitForTimeout(300);
    expect(stageCalled, '中文输入法组字期间按 Enter 上屏候选词绝不可误触发提交').toBe(false);

    // 4. 375px 窄屏响应式无明显横向溢出
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(200);
    const overflow375 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow375, `375px 窄屏横向溢出须 <= 4px，实际 ${overflow375}px`).toBeLessThanOrEqual(4);
  });
});
