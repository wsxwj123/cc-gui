#!/usr/bin/env node
// r71:市场浏览层的接线审计。两件事:
//   ① 浏览控件真的接在市场组件上(搜索 / 来源分面 / 安装状态 / 排序 / 长列表都有锚)
//   ② 安装链路零改动 —— 这是本轮的安全红线:只做浏览层,不碰装机
//      · 服务端 skills.js 的安装关键行逐条对齐(内容锁)
//      · 改动文件名单锁(git diff 白名单),越界即红
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf-8');
const panel = read('client/src/components/SkillsPanel.jsx');
const market = read('client/src/utils/skillMarket.js');

// ── ① 浏览控件接线锚 ──────────────────────────────────────────────────
for (const tid of ['market-search', 'market-source-facet', 'market-source-chip', 'market-source-count',
  'market-installed-filter', 'market-sort', 'market-list', 'market-row', 'market-empty', 'market-result-count']) {
  assert.ok(panel.includes(`data-testid="${tid}"`), `市场组件缺锚点 ${tid}`);
}
// 控件必须真的驱动列表:渲染的是筛选排序后的 marketView,不是原始 official
assert.ok(/marketView\.map\(/.test(panel), '列表必须渲染 marketView(筛选+排序后的),渲染 official 等于控件是摆设');
assert.ok(/sortMarket\(filterMarket\(official/.test(panel), '先筛后排,输入是 official');
assert.ok(/value=\{mq\}[\s\S]{0,120}onChange=\{\(e\) => setMq\(/.test(panel), '搜索框是受控输入,即输即滤');
// 跨源 id 会撞:列表 key / 展开态 / 忙碌标记必须用 marketKey,不能退回裸 id
assert.ok(/key=\{k\}/.test(panel) && /const k = marketKey\(s\)/.test(panel), '列表 key 必须用 marketKey(source:id)');
assert.ok(!/key=\{s\.id\}[\s\S]{0,400}data-testid="market-row"/.test(panel), '市场行不得用裸 id 当 key');
assert.ok(/busy\.has\(k\)/.test(panel) && !/busy\.has\(s\.id\)/.test(panel), '忙碌标记用 marketKey,否则跨源同名条目一起转圈');
// 长列表性能:用浏览器原生 content-visibility,不引依赖、不改 DOM 结构
assert.ok(/contentVisibility: 'auto'/.test(panel) && /containIntrinsicSize/.test(panel), '长列表须挂 content-visibility 占位');
assert.ok(/style=\{ROW_CV\}/.test(panel), 'ROW_CV 必须挂到行上(模块级常量,避免每次渲染新对象)');
// 浏览层是纯客户端:不新增端点、不发写请求
assert.ok(!/fetch\(/.test(market), 'skillMarket.js 必须是纯函数模块,不许发请求');
assert.ok(!/method: 'POST'|method: 'DELETE'/.test(market), 'skillMarket.js 不许有写操作');

// ── ② 安装链路内容锁（r332 对齐两阶段隔离体检确认：先 /api/skills/stage 体检弹窗再 /api/skills/commit） ──
const server = read('server/routes/skills.js');
const modal = read('client/src/components/SkillSecurityAuditModal.jsx');
for (const line of [
  "router.post('/skills/stage', async (req, res) => {",
  "router.post('/skills/commit', async (req, res) => {",
  "router.post('/skills/import', async (req, res) => {",
  'sourcesPatch[id] = { repo, branch, root: meta.root, host, sha: dirShas[meta.root] || null };',
]) assert.ok(server.includes(line), `安装逻辑被动过:缺 ${line.slice(0, 60)}`);

// 前端第三方导入先走 /api/skills/stage 弹出安全体检报告，确认后再经 /api/skills/commit 原子落盘
assert.ok(panel.includes("await fetch('/api/skills/stage', {"), '第三方导入须先走 /api/skills/stage 隔离体检');
assert.ok(panel.includes('<SkillSecurityAuditModal'), '第三方导入须经 SkillSecurityAuditModal 弹窗确认');
assert.ok(modal.includes("await fetch('/api/skills/commit', {"), '确认后须经 /api/skills/commit 持一次性票据提交');
assert.ok(
  /sourceType: 'repo', repo: activeRepo, branch: activeBranch, host: activeHost, ids/.test(panel)
  && /sourceType: 'official', source: srcOverride \|\| source, ids/.test(panel),
  '自定义仓库与内置源分支均须透传完整来源（合并视图带 srcOverride 防装错源）',
);
assert.ok(/stageAndInstallRemote\(\[s\.id\], false, k, false, s\.source\)/.test(panel), '合并视图逐条导入必须带上该条自己的来源');
assert.ok(/disabled=\{loadingOff \|\| busy\.size > 0 \|\| notInstalled\.length === 0 \|\| ms\.selMode \|\| isAllSources\}/.test(panel),
  '合并视图必须禁用一键导入全部(一次调用只能带一个 source,硬装会装错仓库)');
// 浏览层不许新增任何"点一下就执行"的通道:市场条目与体检弹窗是纯文本渲染
assert.ok(!/dangerouslySetInnerHTML|eval\(|new Function/.test(panel), '市场组件不得引入任何执行通道');
assert.ok(!/dangerouslySetInnerHTML|eval\(|new Function/.test(modal), '体检弹窗不得引入任何执行通道');

// ③(已拆)r71 开发期曾有"改动文件名单锁"(diff 对 merge-base 必须落在 4 文件白名单),
// 属该轮的一次性审查纪律——合并进 master 后它在任何后续分支/带在制品的工作区必红
// (r72 首个撞上)。审查价值已随 r71 判官放行兑现,永久单测只留上面的内容锁。

console.log('r71 市场接线审计通过');
