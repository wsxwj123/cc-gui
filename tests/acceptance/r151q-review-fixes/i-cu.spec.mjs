// I. 电脑操控状态（行为 23、24，按 r250 新接口改写）。只读状态接口 GET /api/computer-use/status。
// Q23（nodePath 去 /Cellar/）随 r250 删除 nodePath 字段而失效，无对应物，已删除。
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from '../r151b-xsession-p1/helpers/fixtures.mjs';
import { shared, readText } from '../r151b-xsession-p1/helpers/api.mjs';

test.describe.configure({ timeout: 150_000 });
test.skip(process.platform !== 'darwin', '电脑操控只在 macOS 提供');

const CLAUDE_JSON = () => path.join(homeDir(), '.claude.json');
// 模拟旧版用户级登记（数据，不启动任何旧进程）；r250 起后台会尝试迁移移除它并上报 legacyRegistration。
const registration = (command) => ({ mcpServers: { 'ccgui-computer-use': { type: 'stdio', command, args: [] } } });

test('Q24 ~/.claude.json 里旧 ccgui-computer-use 登记仍在 → legacyRegistration:true；登记不存在时为 false', async () => {
  const prev = readText(CLAUDE_JSON());
  try {
    fs.writeFileSync(CLAUDE_JSON(), JSON.stringify(registration('/nonexistent-r151q/bin/node'), null, 2));
    const withLegacy = await shared.get('/api/computer-use/status');
    expect.soft(withLegacy.status, `状态接口应 200(${String(withLegacy.text).slice(0, 300)})`).toBe(200);
    expect.soft(withLegacy.body && withLegacy.body.legacyRegistration,
      `旧登记存在时 legacyRegistration 应为 true(原文:${String(withLegacy.text).slice(0, 400)})`).toBe(true);

    fs.writeFileSync(CLAUDE_JSON(), JSON.stringify({ mcpServers: {} }, null, 2));
    const withoutLegacy = await shared.get('/api/computer-use/status');
    expect.soft(withoutLegacy.body && withoutLegacy.body.legacyRegistration,
      `登记被移除后 legacyRegistration 应为 false(原文:${String(withoutLegacy.text).slice(0, 400)})`).toBe(false);
  } finally {
    if (prev === null) fs.rmSync(CLAUDE_JSON(), { force: true });
    else fs.writeFileSync(CLAUDE_JSON(), prev);
  }
});
