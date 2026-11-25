#!/usr/bin/env node
// r213:消息发出后、命令行初始化完成前(还没拿到进程号)点停止。按源码文字核对接线位置:
// ① handleStop 没有进程号可停时只记下「这一轮已被要求停止」并进「停止中」;
// ② 认领进程号之后、「本回合起始重置」之后、接流之前交给 handleStop 按现有做法停下;
// ③ 让位给重接的那次在收尾体开头补发停止请求(带本流身份)并记进已停进程号;
// ④ 记号只属于这一次发送:起流时整体换掉,认领处 / 收尾处只清自己的。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../../client/src/App.jsx', import.meta.url), 'utf8');
const at = (needle, from = 0) => { const i = app.indexOf(needle, from); assert.ok(i >= 0, `找不到锚点:${needle}`); return i; };

// ④ 记号 ref 声明在 handleSend 之前;起流时(本次流代数分配之后、try 之前)换成本次的,重接流为 null
const iSend = at('const handleSend = useCallback(async (prompt, opts = {}) => {');
assert.ok(at('const preStartStopRef = useRef(null);') < iSend, '记号 ref 声明在 handleSend 之前');
const iToken = at('const streamTurnToken = ++streamTurnTokenRef.current;', iSend);
const iRec = at('const preStartStop = reattachPid ? null : { token: streamTurnToken, switchCount: paneSwitchCountAtSend, requested: false, started: null };', iSend);
const iRecSet = at('preStartStopRef.current = preStartStop;', iRec);
const iTry = at('const endFinalizing = beginFinalizing([sessionQueueKey]);', iSend);
assert.ok(iToken < iRec && iRecSet < iTry, '记号在本次流代数分配之后、try 之前建立');
assert.equal(app.split('preStartStopRef.current = preStartStop;').length - 1, 1, '只有起流处整体换记号');

// ②③ 进程号到手:先记下进程号与身份,位置在「没有进程号就抛错」之后、让位判定之前
const iResp = at('const respJson = await res.json();', iSend);
const iThrow = at('if (!res.ok || !respJson.pid) throw new Error(', iResp);
const iStarted = at('if (preStartStop) preStartStop.started = { pid: respJson.pid, owner: sid || selectedSession?.draftId || null };', iResp);
const iYield = at('if (shouldYieldOrphanSend({', iResp);
assert.ok(iThrow < iStarted && iStarted < iYield, '记下进程号在抛错之后、让位判定之前');

// ② 认领之后:「本回合起始重置」之后才交给 handleStop,且在接流之前;认领处消费并清掉记号(只清自己的)
const iReset = at('killedRef.current = false; // 本回合起始重置', iYield);
const iStopNow = at('if (stopRequestedBeforePid) handleStopRef.current?.();', iYield);
const iAttach = at('const streamRes = await fetch(`/api/chat/${pid}/stream', iYield);
assert.ok(iReset < iStopNow && iStopNow < iAttach, '停止在本回合起始重置之后、接流之前');
const claimBlock = app.slice(app.lastIndexOf('if (preStartStop) {', iStopNow), iStopNow);
assert.ok(/const stopRequestedBeforePid = preStartStop\.requested;/.test(claimBlock)
  && /preStartStop\.requested = false;/.test(claimBlock) && /preStartStop\.started = null;/.test(claimBlock)
  && /if \(preStartStopRef\.current === preStartStop\) preStartStopRef\.current = null;/.test(claimBlock), '认领处消费并清掉记号');

// ③ 收尾体开头:清记号;让位的那次若已被要求停止,补发停止请求并记进已停进程号
const iFin = at('const teardownMine = () => isCurrentTurn() && !streamingRef.current;', iAttach);
const iYieldStop = at('const yieldedStart = preStartStop.requested ? preStartStop.started : null;', iAttach);
assert.ok(iYieldStop < iFin, '让位补发在收尾体里');
const finBlock = app.slice(iYieldStop, iYieldStop + 900);
assert.ok(/if \(preStartStopRef\.current === preStartStop\) preStartStopRef\.current = null;/.test(finBlock), '收尾处只清自己的记号');
assert.ok(/stoppedPidsRef\.current\.add\(String\(yieldedStart\.pid\)\);/.test(finBlock), '记进已停进程号');
assert.ok(/fetch\(`\/api\/chat\/\$\{yieldedStart\.pid\}\/stop`, \{/.test(finBlock)
  && /body: JSON\.stringify\(yieldedStart\.owner \? \{ owner: yieldedStart\.owner \} : \{\}\)/.test(finBlock), '停止请求带本流身份');

// ① handleStop:没有进程号可停、记号属于本窗格当前这一代流且发起后没切过会话 → 只记下、进「停止中」、返回
const iStop = at('const handleStop = useCallback(() => {');
const iPid = at('const pid = activeProcRef.current || backgroundPid;', iStop);
const pre = app.slice(iStop, iPid);
assert.ok(/if \(!activeProcRef\.current && !backgroundPid && preStart\s*\n\s*&& preStart\.token === streamTurnTokenRef\.current && preStart\.switchCount === paneSwitchCountRef\.current\) \{/.test(pre),
  '判据:没有进程号 + 记号属于当前这一代流、没切过会话');
assert.ok(/preStart\.requested = true;\s*\n\s*setStopping\(true\);\s*\n\s*return;/.test(pre), '只记下、进「停止中」、返回');
// 已有进程号的停止照旧(r119 的即时反馈写法不变)
assert.ok(app.includes('streamCommitFlushRef.current?.();\n    if (pid) setStopping(true);'), '已有进程号的停止写法不变');

console.log('✓ check-r213-stop-during-init: 拿到进程号之前点停止 —— 记下并进「停止中」,认领后经 handleStop 停下,让位的补发停止请求');
