#!/usr/bin/env node
// r264 (R241-3 + R230-1) 锁定测试:
// 1. R241-3 (PermissionPrompt.jsx BoundaryCard):
//    删除类强制确认越界卡(req.forcedConfirm === true || isDangerousCommand(req.toolName, req.toolInput))
//    按 Enter 默认走「仅本次允许」(onResolve(req, 'allow'))而非 onAuthorizeDir,
//    且主按钮样式与 ↵ 提示切到「仅本次允许」;普通越界卡仍保持 Enter 触发 onAuthorizeDir(当 !dirRefused)。
// 2. R230-1 (MCPPanel.jsx):
//    - 卡片名称悬停 title 在无 label 时用 srv.name 而非 srv.source(防止 user 范围显示 "config");
//    - 顶行支持换行且名字区有保底最小宽度(min-w-[...]),传输协议/免确认徽章不挤占顶行名称区;
//    - 「⋯」下拉菜单相对按钮定位(不硬编码 top-9 导致换行错位)。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// ── 1. R241-3: BoundaryCard 强制确认删除越界卡回车改默认「仅本次允许」 ────────
{
  const src = readFileSync(join(REPO, 'client/src/components/PermissionPrompt.jsx'), 'utf8');
  const start = src.indexOf('function BoundaryCard(');
  const end = src.indexOf('function ElicitationCard(', start);
  assert.ok(start > 0 && end > start, '能定位 BoundaryCard 函数体');
  const body = src.slice(start, end);

  assert.match(
    body,
    /const\s+isForced\s*=\s*req\.forcedConfirm\s*===\s*true\s*\|\|\s*isDangerousCommand\(/,
    'R241-3: BoundaryCard 须按 req.forcedConfirm === true || isDangerousCommand(...) 计算 isForced',
  );
  // Enter 处理分支:isForced 时走 onResolve(req, 'allow'),否则走 !dirRefused && onAuthorizeDir
  const keyStart = body.indexOf("if (e.key === 'Enter')");
  const keyEnd = body.indexOf("else if (e.key === 'Escape')", keyStart);
  assert.ok(keyStart > 0 && keyEnd > keyStart, '能定位 Enter 键盘处理块');
  const enterBlock = body.slice(keyStart, keyEnd);
  assert.match(enterBlock, /isForced[\s\S]*onResolve\(\s*req\s*,\s*['"]allow['"]\s*\)/, 'R241-3: isForced 时 Enter 须调用 onResolve(req, "allow")');
  assert.match(enterBlock, /!dirRefused[\s\S]*onAuthorizeDir\(/, 'R241-3: 非强制越界卡仍保持 !dirRefused 时 Enter 调 onAuthorizeDir');

  // 按钮文案与主样式随 isForced 切换:isForced 时「仅本次允许 ↵」,普通时「授权此目录 ↵」
  assert.match(body, /仅本次允许[\s\S]{0,60}isForced[\s\S]{0,30}↵|isForced\s*\?\s*['"]仅本次允许 ↵['"]/, 'R241-3: isForced 时「仅本次允许」显示 ↵');
  assert.match(body, /!isForced[\s\S]{0,30}↵|isForced\s*\?[\s\S]{0,60}授权此目录/, 'R241-3: isForced 时「授权此目录」不带 ↵');
}

// ── 2. R230-1: MCPPanel 卡片名称悬停、保底宽度与菜单锚定 ──────────────────────
{
  const src = readFileSync(join(REPO, 'client/src/components/MCPPanel.jsx'), 'utf8');
  assert.ok(
    !src.includes('title={srv.label ? `ID: ${srv.name}` : (srv.source || srv.name)}'),
    'R230-1: MCP 卡片名称悬停不得把 srv.source("config") 盖过 srv.name',
  );
  assert.ok(
    src.includes('title={srv.label ? `ID: ${srv.name}` : srv.name}'),
    'R230-1: MCP 卡片名称悬停在无 label 时应显示 srv.name',
  );
  // 定位卡片渲染段(从 Plug 图标到 wsErrorLine)
  const cardStart = src.indexOf('aria-label="服务器图标"');
  const cardEnd = src.indexOf('wsErrorLine(srv.name)', cardStart);
  assert.ok(cardStart > 0 && cardEnd > cardStart, '能定位 MCP 卡片渲染区');
  const card = src.slice(cardStart - 400, cardEnd);

  // 顶行允许换行且名字区有保底最小宽度(min-w-[...])
  assert.match(card, /flex-wrap/, 'R230-1: 卡片头行须允许换行以防窄面板下挤压名称');
  assert.match(card, /min-w-\[\d+px\]/, 'R230-1: 名称区须设保底最小宽度(如 min-w-[96px])');
  // ⋯ 菜单相对按钮定位(不再写死 top-9)
  assert.ok(!card.includes('right-2 top-9'), 'R230-1: 「⋯」菜单不得硬编码 right-2 top-9,应相对按钮锚定');
  assert.match(card, /top-full/, 'R230-1: 「⋯」菜单应相对按钮使用 top-full 锚定');
}

console.log('check-r264-perm-card-mcp-ui: PASS');
