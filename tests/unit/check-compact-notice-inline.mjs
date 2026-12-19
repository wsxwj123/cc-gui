// check-compact-notice-inline:压缩完成提示并入压缩分隔线,不再作为本地助手消息追加到消息列表末尾。
// 背景:用户报告 /compact 之后「✅ 上下文已压缩，可继续对话。」总显示在消息列表最下方,挡住最新消息。
// 根因:空结果分支往 chatMessages 末尾追加了一条 localNotice:'done' 的助手样式条目;本地条目没有历史孪生,
// 渲染时总排在历史之后(allMessages = 历史 + 本地),压缩后继续对话时它仍钉在最新消息下面。
// 修法:提示改为压缩分隔线本身(CompactDivider,位于压缩发生处;历史与直播分隔线共用同一组件);/clear 的提示照旧。
// 兼容约束:r196 按「整段文字恰好是 上下文已压缩 的最内层元素」数分隔线条数(= 1);
//           r178c/r246 需要整句「✅ 上下文已压缩，可继续对话。」在消息区可见(innerText 连续)。
// node tests/unit/check-compact-notice-inline.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
const LIST = readFileSync(new URL('../../client/src/components/MessageList.jsx', import.meta.url), 'utf8');
let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };

// ── 1. CompactDivider:整句由三个相邻行内 span 组成 ──
const start = LIST.indexOf('export function CompactDivider()');
const end = LIST.indexOf('\n}\n', start);
ok(start > 0 && end > start, '找到 CompactDivider 组件');
const body = LIST.slice(start, end);
const EXACT = '<span>✅ </span><span>上下文已压缩</span><span>，可继续对话。</span>';
ok(body.includes(EXACT), '三段相邻行内 span 拼出整句「✅ 上下文已压缩，可继续对话。」(中间无空白/其它文本)');
ok((body.match(/✅/g) || []).length === 1, '只有一处 ✅');
ok(!/aria-hidden/.test(body), '✅ 不在 aria-hidden 里');
ok(body.includes('data-cgui="compact-divider"'), '分隔线带 data-cgui="compact-divider"');
// 最内层「上下文已压缩」是独立元素:文字恰为它,没有更内层子元素(与 r196 的 divs 判据同构)
const inner = [...body.matchAll(/<span>([^<]*)<\/span>/g)].map((m) => m[1]);
assert.deepEqual(inner.slice(0, 3), ['✅ ', '上下文已压缩', '，可继续对话。'], '三个最内层 span 文本');
checks += 1;
ok(inner.filter((t) => t.trim() === '上下文已压缩').length === 1, '最内层恰为「上下文已压缩」的元素只有一个(分隔线计数 = 1)');
// 外层文字容器里除这三段外没有别的文本节点
const wrap = body.match(/whitespace-nowrap">([\s\S]*?)<\/span>\s*\n\s*<div/);
ok(!!wrap && wrap[1] === EXACT, '文字容器内只有这三段(换行/缩进不进入文本)');

// ── 2. App.jsx:空结果分支只在 /clear 时追加本地提示;/compact 不再生成本地助手条目 ──
ok(!APP.includes("'✅ 上下文已压缩，可继续对话。'"), 'App.jsx 不再有压缩完成提示的本地助手文案');
const okLine = "const okText = isClear ? '✅ 会话已清空，请发送新的消息。' : '';";
ok(APP.includes(okLine), '空结果分支只为 /clear 生成提示文本');
const i = APP.indexOf(okLine);
const seg = APP.slice(i, i + 900);
ok(/if \(okText\) \{\s*setChatMessages\(\(prev\) => \[\.\.\.prev, \{\s*uuid: 'chat-cleared-' \+ Date\.now\(\),/.test(seg), 'chat-cleared- 本地提示只在 okText 非空(/clear)时追加');
ok(/producedReply = true;\s*setLiveContextUsage\(null\);\s*const okText = isClear/.test(APP.slice(i - 200, i + 40)), 'producedReply 与清实时用量仍对 /compact 照常执行(不误报空回复)');
ok((APP.match(/uuid: 'chat-cleared-' \+ Date\.now\(\)/g) || []).length === 1, 'chat-cleared- 打标点仍恰好一处');
// 压缩分隔线仍由直播 compact_boundary 追加(提示的展示位置);历史那条由 session-reader 读成 type:'compact' 同一组件渲染
ok(APP.includes("{ type: 'compact', uuid: 'live-compact', _live: true, ownerKey: streamSid || sessionQueueKey, roundStartTs: liveCompactRoundStartTs }"), '收到 compact_boundary 仍追加直播分隔线');
ok((LIST.match(/msg\.type === 'compact'/g) || []).length === 1 && (APP.match(/msg\.type === 'compact'/g) || []).length === 1, 'MessageList 与 App.jsx 的渲染点都用 CompactDivider');

console.log(`✓ check-compact-notice-inline:${checks} 项断言全部通过`);
