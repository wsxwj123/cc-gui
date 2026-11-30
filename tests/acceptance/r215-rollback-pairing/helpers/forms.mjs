// 续接用例的会话形态表:build(s) 造会话并返回 { anchor(回滚到的那条用户消息的 uuid), 判据… }。
// r217:原「结果记录被截成几行」一项随截断做法删除(原生回退不改写记录,坏行在命令行读记录时本来就不属于链)。
// r217 作数回归后按接口 3.0.4 改(2026-11-30):
//   · 目标提问紧跟在一条工具调用没有结果的回复之后(「末尾」四种):按第 ④ 条「往前多退一步」,回退点在那条回复之前(= fork 指的第一条提问),
//     丢弃段里除目标提问外没有别的提问,仍交给命令行校验(dropsTurnUuid = 目标提问);续接后模型收到的对话止于新回退点,没完成的调用(dropped)不在对话里、其余调用与结果全部配对;
//   · 目标提问是工具运行时插进来的(「拆开」两种):它与工具结果互为兄弟,不在当前分支上(3.0.3),预览 404 SESSION_NOT_FOUND、什么都不改(notFound:true)。
import { toolUse, text } from './sessions.mjs';

const P = 'msg_r215_par';
/** 形态表:build(s) 造会话并返回 { anchor(回滚到的那条用户消息的 uuid), 判据… }。 */
export const FORMS = {
  末尾: (s) => { const u1 = s.user('SPKE1A 问题一'); const a1 = s.assistant(toolUse('toolu_E1')); const u2 = s.user('SPKE1B 接着问', a1); s.assistant(text('SPKE1BR 回答')); return { anchor: u2, fork: u1, dropped: ['toolu_E1'], present: ['SPKE1A'], absent: ['SPKE1B', 'SPKE1BR'], newMarker: 'SPKE1Z' }; },
  末尾后接标题类: (s) => { const u1 = s.user('SPKE2A 问题一'); const a1 = s.assistant(toolUse('toolu_E2')); const u2 = s.user('SPKE2B 接着问', a1); s.assistant(text('SPKE2BR 回答')); s.title('custom-title', 'SPKE2T 名字'); s.title('ai-title', 'SPKE2U AI名'); return { anchor: u2, fork: u1, dropped: ['toolu_E2'], present: ['SPKE2A'], absent: ['SPKE2T', 'SPKE2U', 'SPKE2B'], newMarker: 'SPKE2Z' }; },
  末尾一组并行都没结果: (s) => { const u1 = s.user('SPKE3A 问题一'); const a1 = s.assistant(toolUse('toolu_E3a'), { msgId: P }); s.assistant(toolUse('toolu_E3b'), { parent: a1, msgId: P }); const u2 = s.user('SPKE3B 接着问'); s.assistant(text('SPKE3BR 回答')); return { anchor: u2, fork: u1, dropped: ['toolu_E3a', 'toolu_E3b'], present: ['SPKE3A'], absent: ['SPKE3B'], newMarker: 'SPKE3Z' }; },
  这次回滚拆开且在末尾: (s) => { s.user('SPKE4A 问题一'); const a1 = s.assistant(toolUse('toolu_E4')); const u2 = s.user('SPKE4B 工具运行时插进来的', a1); const r = s.result('toolu_E4', 'SPKE4OUT 结果', a1); s.assistant(text('SPKE4AR 回答'), { parent: r }); return { anchor: u2, notFound: true, present: ['SPKE4A'], absent: ['SPKE4B', 'SPKE4OUT', 'SPKE4AR'], newMarker: 'SPKE4Z' }; },
  末尾后只有排队记录: (s) => { const u1 = s.user('SPKE5A 问题一'); const a1 = s.assistant(toolUse('toolu_E5')); s.queue('enqueue', 'SPKE5Q 排队的消息'); s.queue('dequeue'); const u2 = s.user('SPKE5B 接着问', a1); s.assistant(text('SPKE5BR 回答')); return { anchor: u2, fork: u1, dropped: ['toolu_E5'], present: ['SPKE5A'], absent: ['SPKE5Q', 'SPKE5B'], newMarker: 'SPKE5Z' }; },
  中间没有结果: (s) => { s.user('SPKM1A 问题一'); const a1 = s.assistant(toolUse('toolu_M1')); s.user('SPKM1B 接着问', a1); s.assistant(text('SPKM1BR 回答')); const u3 = s.user('SPKM1C 问题三'); s.assistant(text('SPKM1CR')); return { anchor: u3, dropped: ['toolu_M1'], present: ['SPKM1A', 'SPKM1B', 'SPKM1BR'], absent: ['SPKM1C'], newMarker: 'SPKM1Z' }; },
  中间并行只有一条有结果: (s) => { s.user('SPKM2A 问题一'); const a1 = s.assistant(toolUse('toolu_M2a'), { msgId: 'msg_r215_m2' }); const a2 = s.assistant(toolUse('toolu_M2b'), { parent: a1, msgId: 'msg_r215_m2' }); const r = s.result('toolu_M2a', 'SPKM2OUT 第一条的结果', a2); s.user('SPKM2B 再问', r); s.assistant(text('SPKM2BR 回答')); const u3 = s.user('SPKM2C 问题三'); s.assistant(text('SPKM2CR')); return { anchor: u3, kept: ['toolu_M2a'], dropped: ['toolu_M2b'], present: ['SPKM2A', 'SPKM2OUT', 'SPKM2B', 'SPKM2BR'], absent: ['SPKM2C'], newMarker: 'SPKM2Z' }; },
  这次回滚拆开且在中间: (s) => { s.user('SPKM3A 问题一'); const a1 = s.assistant(toolUse('toolu_M3')); const b1 = s.user('SPKM3B 工具运行时插进来的第一条', a1); const b2 = s.user('SPKM3C 工具运行时插进来的第二条', b1); const r = s.result('toolu_M3', 'SPKM3OUT 结果', a1); s.assistant(text('SPKM3AR 回答'), { parent: r }); return { anchor: b2, notFound: true, dropped: ['toolu_M3'], present: ['SPKM3A', 'SPKM3B'], absent: ['SPKM3C', 'SPKM3OUT', 'SPKM3AR'], newMarker: 'SPKM3Z' }; },
  废弃分支: (s) => { const u1 = s.user('SPKZ1A 问题一'); s.assistant([{ type: 'text', text: 'SPKZ1X 被放弃的回答' }, ...toolUse('toolu_Z1')]); const y = s.assistant(text('SPKZ1AR 重试后的回答'), { parent: u1 }); s.user('SPKZ1B 问题二', y); s.assistant(text('SPKZ1BR 回答')); const u3 = s.user('SPKZ1C 问题三'); s.assistant(text('SPKZ1CR')); return { anchor: u3, dropped: ['toolu_Z1'], absent: ['SPKZ1X', 'SPKZ1C'], present: ['SPKZ1A', 'SPKZ1AR', 'SPKZ1B', 'SPKZ1BR'], newMarker: 'SPKZ1Z' }; },
};

