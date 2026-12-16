// r242-line-separators 验收:会话记录里的文字含 U+2028 / U+2029 时,整条记录仍被读到。
// 只依据 .devflow/r242-line-separators-接口.md;只通过后端 HTTP、会话文件与真实命令行交互,不读实现。
// 「一行 = 一条记录,行以 \n 结束」:夹具里分隔符以原始字符落在同一行内(写盘后读回自检)。
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LS, PS, CRLF, HALF1, HALF2, makeRoot, newWorkspace, startBackend, buildChain, writeChain, writeLines, readRecords,
  getHistory, getJson, forkOf, sessionItem, tokensOf, historyTokens, median, startFakeUpstream, runCli, UP_PORT,
} from './helpers.mjs';

let ctx; let backend; let seq = 0;
const nextName = (p) => `${p}${++seq}`;

/** 6 条记录对应的读历史标记序列(第 3 条是工具结果,文字 = 前半 + 分隔符 + 后半) */
const expectedTokens = (toolText) => ['user:第一条提问', 'tool:Bash', `result:${toolText}`, 'assistant:第四条答复', 'user:第五条提问', 'assistant:第六条答复'];
const SEP_TEXT = (sep) => `${HALF1}${sep}${HALF2}`;

/** 建一个带分隔符(或不带)的会话并写盘,返回 { sid, W, hash, recs, file } */
function seed(prefix, sep, { opts = {}, bigFill = 0 } = {}) {
  const { W, hash } = newWorkspace(ctx, nextName(prefix));
  const sid = randomUUID();
  const { recs, toolText } = buildChain({ W, sid, sep, bigFill });
  const file = writeChain(ctx.home, hash, sid, recs, opts, sep);
  return { sid, W, hash, recs, file, toolText };
}

describe('r242 行分隔符 / 段分隔符不切断会话记录', () => {
  before(async () => {
    ctx = makeRoot();
    backend = await startBackend(ctx.home, path.join(ctx.root, 'backend.log'));
  });
  after(async () => {
    if (backend) await backend.stop();
    if (ctx?.root && path.basename(ctx.root).startsWith('r242-')) fs.rmSync(ctx.root, { recursive: true, force: true });
  });

  it('1 含 U+2028 的会话读历史:6 个标记齐全,工具结果文字完整、两半之间的字符还在', async () => {
    const s = seed('t1', LS);
    const r = await getHistory(s.sid, s.hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(LS)));
  });

  it('2 含 U+2029 的会话读历史:6 个标记齐全,工具结果文字完整、两半之间的字符还在', async () => {
    const s = seed('t2', PS);
    const r = await getHistory(s.sid, s.hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(PS)));
  });

  it('3 含 U+2028 的会话分页取:每页 2 条,从最后一页一路取更早的,拼起来恰为全部 6 个标记、无重复无缺失', async () => {
    const s = seed('t3', LS);
    const pages = [];
    let before; let hasMore = true;
    for (let i = 0; i < 10 && hasMore; i++) {
      const r = await getHistory(s.sid, s.hash, 2, before);
      assert.equal(r.status, 200, r.text.slice(0, 200));
      pages.unshift(tokensOf(r.body));
      hasMore = r.body.hasMore;
      before = r.body.beforeCursor;
    }
    assert.equal(hasMore, false, '10 页内应翻到头');
    const all = pages.flat();
    assert.equal(new Set(all).size, all.length, '翻页结果有重复');
    assert.deepEqual(all, expectedTokens(SEP_TEXT(LS)));
  });

  it('4 含 U+2028 的会话整份分叉:新文件 6 条消息记录、第 4 条的上一条是第 3 条、新会话历史完整', async () => {
    const s = seed('t4', LS);
    const r = await forkOf({ sessionId: s.sid, projectHash: s.hash });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const nid = r.body.newSessionId;
    const nf = path.join(path.dirname(s.file), `${nid}.jsonl`);
    assert.ok(fs.existsSync(nf), '新文件应在同一会话目录');
    const msgs = readRecords(nf).filter((x) => x.type === 'user' || x.type === 'assistant');
    assert.equal(msgs.length, 6, '新文件里的用户 / 助手记录条数');
    assert.equal(msgs[3].parentUuid, msgs[2].uuid, '第 4 条的上一条应是第 3 条');
    assert.deepEqual(await historyTokens(nid, s.hash), expectedTokens(SEP_TEXT(LS)));
  });

  it('5 含 U+2028 的会话在第 6 条处带锚点分叉:新文件 6 条消息记录、新会话历史完整', async () => {
    const s = seed('t5', LS);
    const r = await forkOf({ sessionId: s.sid, projectHash: s.hash, upToUuid: s.recs[5].uuid });
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const nid = r.body.newSessionId;
    const nf = path.join(path.dirname(s.file), `${nid}.jsonl`);
    const msgs = readRecords(nf).filter((x) => x.type === 'user' || x.type === 'assistant');
    assert.equal(msgs.length, 6, '新文件里的用户 / 助手记录条数');
    assert.deepEqual(await historyTokens(nid, s.hash), expectedTokens(SEP_TEXT(LS)));
  });

  it('6 含 U+2028 的会话已记下「退到第 5 条之前」的回退点:读历史仍有效,只显示前 4 条记录,第 5 条及之后不显示', async () => {
    const s = seed('t6', LS);
    const dir = path.join(ctx.home, '.claude-gui', 'rewind-points');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${s.sid}.json`), JSON.stringify({
      v: 1, sessionId: s.sid, projectHash: s.hash, targetUuid: s.recs[4].uuid, kind: 'turn',
      forkAtUuid: s.recs[3].uuid, dropsTurnUuid: s.recs[4].uuid, leafUuid: s.recs[5].uuid, createdAt: Date.now(),
    }), { mode: 0o600 });
    const r = await getHistory(s.sid, s.hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(LS)).slice(0, 4));
  });

  it('7 含 U+2028 的会话在会话列表里的消息数恰为记录条数 6(不是 7)', async () => {
    const s = seed('t7', LS);
    const item = await sessionItem(s.hash, s.sid);
    assert.ok(item, '会话列表里应有该会话');
    assert.equal(item.messageCount, 6);
  });

  it('8 5MB 单条记录内含 U+2028:按分页读完全部页,拼起来恰为 6 个标记且这条记录完整,读完全部页的冷读总耗时不超过不含该字符的 2 倍', async () => {
    const BIG = 5 * 1024 * 1024;
    // 一页一页读到头(每页上限 200 条,读历史接口按大小分页:大记录会让第一页只含最后一轮);返回按时间顺序拼好的标记与总耗时
    const readAllPages = async (s) => {
      const pages = [];
      let before; let hasMore = true; let n = 0;
      const t0 = performance.now();
      while (hasMore && n < 20) {
        const r = await getHistory(s.sid, s.hash, 200, before);
        assert.equal(r.status, 200, r.text.slice(0, 200));
        pages.unshift(tokensOf(r.body));
        hasMore = r.body.hasMore;
        before = r.body.beforeCursor;
        n++;
      }
      const ms = performance.now() - t0;
      assert.equal(hasMore, false, '20 页内应翻到头');
      return { tokens: pages.flat(), ms };
    };
    const warm = seed('t8w', '', { bigFill: 1000 });
    await readAllPages(warm);
    const tSep = []; const tCtl = [];
    let lastSep; let lastCtl; let lastSepSeed; let lastCtlSeed;
    for (let i = 0; i < 3; i++) {
      const a = seed('t8s', LS, { bigFill: BIG });
      const b = seed('t8c', '', { bigFill: BIG });
      const ra = await readAllPages(a); tSep.push(ra.ms);
      const rb = await readAllPages(b); tCtl.push(rb.ms);
      lastSep = ra.tokens; lastCtl = rb.tokens; lastSepSeed = a; lastCtlSeed = b;
    }
    for (const [name, tokens, sd] of [['含分隔符', lastSep, lastSepSeed], ['不含分隔符', lastCtl, lastCtlSeed]]) {
      assert.equal(tokens.length, 6, `${name}的 5MB 会话各页拼起来的标记数`);
      assert.equal(new Set(tokens).size, tokens.length, `${name}的翻页结果有重复`);
      assert.deepEqual(tokens.map((t) => t.split(':')[0]), ['user', 'tool', 'result', 'assistant', 'user', 'assistant'], `${name}的标记顺序`);
      assert.equal(tokens[2].length, `result:${sd.toolText}`.length, `${name}的 5MB 工具结果文字长度应与夹具相同`);
      assert.equal(tokens[2], `result:${sd.toolText}`, `${name}的 5MB 工具结果文字应与夹具完全一致`);
    }
    assert.ok(lastSep[2].startsWith(`result:${HALF1}${LS}${HALF2}`), '5MB 工具结果文字开头应含两半与其间的分隔符');
    assert.deepEqual(lastSep.map((t) => t.replace(LS, ' ')), lastCtl, '与不含分隔符的同样大小记录读到的内容一致');
    const ms = median(tSep); const mc = median(tCtl);
    console.log(`8 读完全部页冷读中位:含分隔符 ${ms.toFixed(0)}ms [${tSep.map((x) => x.toFixed(0))}] / 不含 ${mc.toFixed(0)}ms [${tCtl.map((x) => x.toFixed(0))}]`);
    assert.ok(ms <= mc * 2 + 30, `含分隔符 ${ms.toFixed(0)}ms 超过不含的 ${mc.toFixed(0)}ms 的 2 倍(+30ms 容差)`);
  });

  it('9a 行尾是 \\r\\n 的合成会话读历史:与行尾是 \\n 的同一会话读出同样的 6 个标记', async () => {
    const s = seed('t9a', '', { opts: { eol: CRLF } });
    assert.ok(fs.readFileSync(s.file, 'utf8').includes(CRLF), '夹具自检:文件应以 CRLF 作行尾');
    const r = await getHistory(s.sid, s.hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(' ')));
  });

  it('9b 最后一行没有换行符的合成会话读历史:仍得到 6 个标记', async () => {
    const s = seed('t9b', '', { opts: { finalEol: false } });
    assert.equal(fs.readFileSync(s.file, 'utf8').endsWith('}'), true, '夹具自检:文件末尾不应有换行');
    const r = await getHistory(s.sid, s.hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(' ')));
  });

  it('10 真实命令行(假上游)续接含 U+2028 的会话:假上游收到的消息数与不含该字符的同一会话相同,界面读历史的条数也相同,请求里无「本机私有指令」', async () => {
    const up = await startFakeUpstream(UP_PORT);
    try {
      const run = async (s) => {
        up.requests.length = 0;
        const res = await runCli({ home: ctx.home, cwd: s.W, sessionId: s.sid, prompt: '继续' });
        assert.equal(res.code, 0, `命令行退出码;stderr:${res.stderr.slice(0, 300)}`);
        assert.ok(res.result && res.result.is_error !== true, `命令行 result:${JSON.stringify(res.result)?.slice(0, 300)}`);
        const main = up.requests.filter((q) => q.json && Array.isArray(q.json.messages) && q.json.model === 'claude-sonnet-4-5' && !q.url.includes('count_tokens')).at(-1);
        assert.ok(main, `假上游应收到主模型请求;实际:${up.requests.map((q) => q.url).join(',')}`);
        return { count: main.json.messages.length, body: JSON.stringify(main.json.messages), allRaw: up.requests.map((q) => q.raw).join('') };
      };
      const sepS = seed('t10s', LS); const ctlS = seed('t10c', '');
      const a = await run(sepS);
      const b = await run(ctlS);
      assert.equal(a.count, b.count, `假上游收到的消息数:含分隔符 ${a.count} / 不含 ${b.count}`);
      assert.ok(a.body.includes(`${HALF1}${LS}${HALF2}`), '命令行发给上游的消息里应含完整的工具结果文字');
      const privateHits = (a.allRaw + b.allRaw).split('本机私有指令').length - 1;
      console.log(`10 假上游消息数 ${a.count}/${b.count};请求中「本机私有指令」出现次数 ${privateHits}`);
      assert.equal(privateHits, 0, '请求里不应出现「本机私有指令」');
      const hs = await historyTokens(sepS.sid, sepS.hash);
      const hc = await historyTokens(ctlS.sid, ctlS.hash);
      assert.equal(hs.length, hc.length, `界面读历史的标记数:含分隔符 ${hs.length} / 不含 ${hc.length}`);
      assert.deepEqual(hs.map((t) => t.replace(LS, ' ')), hc);
    } finally { up.close(); }
  });

  it('11 子代理转写里含 U+2028 的助手记录:用量统计按一条计入(项目调用数、输入、输出都含它)', async () => {
    const s = seed('t11', ''); // 主会话 3 条助手记录:每条输入 11 输出 7
    const sd = path.join(path.dirname(s.file), s.sid, 'subagents');
    fs.mkdirSync(sd, { recursive: true });
    const sub = (text) => JSON.stringify({
      type: 'assistant', uuid: randomUUID(), parentUuid: null, sessionId: s.sid, cwd: s.W, timestamp: new Date().toISOString(), isSidechain: true, agentId: 'r242a',
      message: { id: `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } },
    });
    const file = path.join(sd, 'agent-r242a.jsonl');
    fs.writeFileSync(file, [sub('甲'), sub(`乙${LS}丙`), sub('丁')].join('\n') + '\n');
    assert.ok(fs.readFileSync(file, 'utf8').includes(LS), '夹具自检:分隔符写进了子代理转写');
    const r = await getJson('/api/usage');
    assert.equal(r.status, 200, r.text.slice(0, 200));
    const proj = r.body.byProject.find((p) => p.hash === s.hash);
    assert.ok(proj, '用量统计里应有该工作区');
    assert.deepEqual({ input: proj.input, output: proj.output, calls: proj.calls }, { input: 33 + 300, output: 21 + 150, calls: 3 + 3 });
  });

  describe('技能列表', () => {
    const skillFile = (id, text) => {
      const dir = path.join(ctx.home, '.claude', 'skills', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
    };
    const warmUp = async () => {
      skillFile('r242-warm', '---\nname: r242-warm\ndescription: 热身用\n---\n正文\n');
      const r = await getJson('/api/skills');
      assert.equal(r.status, 200, r.text.slice(0, 200));
    };

    it('12 description 行是「description:」+ 64000 个空格 + b + U+2028 + c:技能列表 200 毫秒内返回,该技能仍列出,name 取自 name 行', async () => {
      await warmUp();
      skillFile('r242-longdesc', `---\nname: r242-longname\ndescription:${' '.repeat(64000)}b${LS}c\n---\n正文\n`);
      assert.ok(fs.readFileSync(path.join(ctx.home, '.claude', 'skills', 'r242-longdesc', 'SKILL.md'), 'utf8').includes(LS), '夹具自检');
      const t0 = performance.now();
      const r = await getJson('/api/skills');
      const ms = performance.now() - t0;
      assert.equal(r.status, 200, r.text.slice(0, 200));
      fs.rmSync(path.join(ctx.home, '.claude', 'skills', 'r242-longdesc'), { recursive: true, force: true }); // 只删自己建的目录,不拖慢别的用例
      const item = r.body.skills.find((x) => x.id === 'r242-longdesc');
      assert.ok(item, '该技能应仍在列表里');
      assert.equal(item.name, 'r242-longname');
      assert.ok(ms < 200, `技能列表耗时 ${ms.toFixed(0)}ms,应小于 200ms`);
    });

    it('13 name 行正常、description 行含 U+2028:列表 200,name 正确', async () => {
      skillFile('r242-ls-desc', `---\nname: r242-ls-name\ndescription: 前半${LS}后半\n---\n正文\n`);
      const r = await getJson('/api/skills');
      assert.equal(r.status, 200, r.text.slice(0, 200));
      const item = r.body.skills.find((x) => x.id === 'r242-ls-desc');
      assert.ok(item, '该技能应在列表里');
      assert.equal(item.name, 'r242-ls-name');
    });
  });

  it('14 含 U+2028 的会话中间夹一行不是合法 JSON:该行被跳过,不报错,其余 6 个标记不受影响', async () => {
    const { W, hash } = newWorkspace(ctx, nextName('t14'));
    const sid = randomUUID();
    const { recs } = buildChain({ W, sid, sep: LS });
    const lines = recs.map((r) => JSON.stringify(r));
    lines.splice(3, 0, '{"type":"user","message":{"role":"us');
    writeLines(ctx.home, hash, sid, lines);
    const r = await getHistory(sid, hash, 200);
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(tokensOf(r.body), expectedTokens(SEP_TEXT(LS)));
  });
});
