// 核对假上游记下的消息结构(不只看退出码):配对 + 各形态的专门判据。
const idOf = (b) => b.replace(/^tool_(use|result):/, '').replace(/\(error\)$/, '');
const uses = (m) => m.blocks.filter((b) => b.startsWith('tool_use:')).map(idOf);
const results = (m) => m.blocks.filter((b) => b.startsWith('tool_result:')).map(idOf);

/** 每个工具调用在下一条用户消息里都有结果,每个结果在上一条助手消息里都有调用。 */
export function pairingProblems(msgs) {
  const out = [];
  msgs.forEach((m, i) => {
    if (m.role === 'assistant' && uses(m).length) {
      const got = new Set(msgs[i + 1]?.role === 'user' ? results(msgs[i + 1]) : []);
      for (const id of uses(m)) if (!got.has(id)) out.push(`调用 ${id} 在下一条用户消息里没有结果`);
    }
    if (m.role === 'user' && results(m).length) {
      const have = new Set(msgs[i - 1]?.role === 'assistant' ? uses(msgs[i - 1]) : []);
      for (const id of results(m)) if (!have.has(id)) out.push(`结果 ${id} 在上一条助手消息里没有调用`);
    }
  });
  return out;
}

export function checkForm(msgs, x) {
  const out = pairingProblems(msgs);
  const flat = JSON.stringify(msgs);
  const markers = new Set(msgs.flatMap((m) => m.markers));
  for (const k of x.present || []) if (!markers.has(k)) out.push(`标记 ${k} 应在发出的消息里,实际没有`);
  for (const k of x.absent || []) if (flat.includes(k)) out.push(`${k} 不应出现在发出的消息里`);
  for (const id of x.dropped || []) if (flat.includes(id)) out.push(`被丢掉的调用 ${id} 不应出现在发出的消息里`);
  for (const id of x.kept || []) {
    if (!msgs.some((m) => m.role === 'assistant' && m.blocks.includes(`tool_use:${id}`))) out.push(`有结果的调用 ${id} 应保留`);
    if (!msgs.some((m) => m.role === 'user' && m.blocks.includes(`tool_result:${id}`))) out.push(`${id} 的正常结果(非出错)应保留`);
  }
  if (x.tail && x.tail.length) {
    const i = msgs.findIndex((m) => m.role === 'assistant' && uses(m).includes(x.tail[0]));
    if (i < 0) out.push(`末尾的调用 ${x.tail[0]} 应被保留并发出,实际没有`);
    else {
      for (const id of x.tail) {
        if (!uses(msgs[i]).includes(id)) out.push(`并行调用 ${id} 应与同组调用在同一条助手消息里`);
        if (!msgs[i + 1]?.blocks.includes(`tool_result:${id}(error)`)) out.push(`调用 ${id} 紧接的用户消息里应有标为出错的同编号结果`);
      }
      if (!(msgs[i + 2]?.role === 'assistant' && msgs[i + 2].blocks.includes('text'))) out.push('出错结果之后应有一条助手文字');
      if (!(msgs[i + 3]?.role === 'user' && msgs[i + 3].markers.includes(x.newMarker))) out.push('助手文字之后应是新提问');
    }
  }
  // 取样里「拆开且落在中间」的那次,命令行在新提问前后各带一条 system 角色的条目,所以认「最后一条用户消息」。
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  if (!lastUser?.markers.includes(x.newMarker)) out.push(`最后一条用户消息应含新提问标记 ${x.newMarker}`);
  return out;
}
