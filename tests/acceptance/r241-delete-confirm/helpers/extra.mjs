// r241 通用小工具:只走界面 / HTTP / 文件,不 import 产品代码。
import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { rememberOptions, waitCardWith, currentCard, cardText, awaitResults, cardKind, denyCurrent, sleep, MOCK_BASE } from './kit.mjs';
import { mockDir } from './fixtures.mjs';

export const bash = (command) => ({ name: 'Bash', input: { command, description: 'r241' } });
export const TITLE_OUTSIDE = 'Claude 想访问工作目录之外的路径';
export const mockPort = () => new URL(MOCK_BASE()).port;

/** 卡上的「记住」下拉选项 + 整张卡文字里都不应有「始终允许」。 */
export async function expectNoAlways(loc, what) {
  const opts = await rememberOptions(loc);
  expect(opts.some((o) => o.includes('始终允许')), `${what}:「记住」下拉里不应有「始终允许」,实际选项:${JSON.stringify(opts)}`).toBe(false);
  const text = await loc.innerText();
  expect(text.includes('始终允许'), `${what}:卡上不应出现「始终允许」`).toBe(false);
}
/** 等一张显示了 frag 的卡,返回 { kind, loc }。 */
export async function nextCardWith(page, frag, what, ms = 60_000) {
  const ok = await waitCardWith(page, frag, ms);
  expect(ok, `${what}:应弹出显示「${frag}」的卡,实际当前卡文字:${JSON.stringify((await cardText(page)).slice(0, 200))}`).toBe(true);
  return currentCard(page);
}
/**
 * 第 i 个(从 0 数)调用:返回弹出的卡种类('normal'|'outside'|'ask'),没弹卡(调用直接执行了)返回 'none'。弹了卡就点拒绝并等该调用的结果回到模型。
 */
export async function denyIfCard(page, t0, i) {
  await awaitResults(page, t0, i + 1, { stopOnCard: true });
  const k = await cardKind(page);
  if (k) { await denyCurrent(page); await awaitResults(page, t0, i + 1); await sleep(800); }
  return k || 'none';
}
export function gitRepo(cwd) {
  for (const a of [['init', '-q'], ['config', 'user.name', 'r241'], ['config', 'user.email', 'r241@example.invalid'], ['config', 'commit.gpgsign', 'false']]) execFileSync('git', a, { cwd });
}
export function gitStage(cwd, rel, content = 'x') {
  fs.writeFileSync(path.join(cwd, rel), content);
  execFileSync('git', ['add', rel], { cwd });
}
export function commitCount(cwd) {
  try { return Number(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()); } catch { return 0; }
}
/** 多行提交说明写法。quoted=true 为标准写法(结束词带引号);tail 接在最后一行 `)"` 之后。 */
export function commitCmd({ msg = 'feat: r241', body = 'details', quoted = true, tail = '' } = {}) {
  const q = quoted ? "'" : '';
  return `git commit -m "$(cat <<${q}EOF${q}\n${msg}\n\n${body}\nEOF\n)"${tail}`;
}
/** 改假模型接口的审核模型应答:'allow' → 审核放行;否则拦下。 */
export function setClassifier(v) {
  const f = path.join(mockDir(), 'ctl.json');
  let ctl = {}; try { ctl = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { ctl = {}; }
  if (v) ctl.classifier = v; else delete ctl.classifier;
  fs.writeFileSync(f, JSON.stringify(ctl));
}
