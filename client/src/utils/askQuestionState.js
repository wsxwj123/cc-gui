// AskUserQuestion 多题提问卡纯函数状态机与提交载荷构造器（r351）。
// 将「单题跳过」与「整卡作废」解耦：
//   - 单题（total <= 1）或全题均跳过（!hasAnyAnswer）→ deny + 跳过备注；
//   - 多题中仅跳过部分题目且至少存在 1 题真实回答 → allow + 结构化 answers（已跳过题填 SKIP_ANSWER_TEXT）。

export const SKIP_ANSWER_TEXT = '[用户跳过了此问题，请自行用合理默认值继续]';

function omitIndex(map, index) {
  if (!map || !Object.prototype.hasOwnProperty.call(map, index)) {
    return map ? { ...map } : {};
  }
  const next = { ...map };
  delete next[index];
  return next;
}

/**
 * 计算第 i 题的真实回答文本（选项与自定义输入用「；」拼接，多选用「、」拼接）。
 */
export function answerWith(i, picks, customs) {
  const c = String(customs?.[i] ?? '').trim();
  const p = picks?.[i];
  const sel = Array.isArray(p) ? p.filter(Boolean).join('、') : (p || '');
  return [sel, c].filter(Boolean).join('；');
}

/**
 * 判断第 i 题是否处于显式跳过态。
 */
export function isSkipped(i, skipped) {
  return Boolean(skipped?.[i]);
}

/**
 * 判断第 i 题是否已处理（已有真实回答或已显式跳过）。
 */
export function isHandled(i, picks, customs, skipped) {
  return Boolean(answerWith(i, picks, customs)) || isSkipped(i, skipped);
}

/**
 * 返回第 i 题当前展示状态：'answered' | 'skipped' | 'unhandled'。
 * 真实回答优先于跳过标记，防止并发更新时状态冲突。
 */
export function questionStatus(i, picks, customs, skipped) {
  if (answerWith(i, picks, customs)) return 'answered';
  if (isSkipped(i, skipped)) return 'skipped';
  return 'unhandled';
}

/**
 * 判断所有题目是否均已处理（至少 1 题且每题均已回答或已跳过）。
 */
export function allHandled(questions, picks, customs, skipped) {
  const list = Array.isArray(questions) ? questions : [];
  return list.length > 0 && list.every((_, i) => isHandled(i, picks, customs, skipped));
}

/**
 * 判断是否存在至少 1 题真实回答。
 */
export function hasAnyAnswer(questions, picks, customs) {
  const list = Array.isArray(questions) ? questions : [];
  return list.some((_, i) => Boolean(answerWith(i, picks, customs)));
}

/**
 * 返回第一个未处理题目的下标；若全部已处理则返回 -1。
 */
export function firstUnhandled(questions, picks, customs, skipped) {
  const list = Array.isArray(questions) ? questions : [];
  return list.findIndex((_, i) => !isHandled(i, picks, customs, skipped));
}

/**
 * 判断除 currentIndex 外的其余题目是否全部已处理（用于单选末题自动提交判定）。
 */
export function othersHandled(questions, currentIndex, picks, customs, skipped) {
  const list = Array.isArray(questions) ? questions : [];
  return list.length > 0 && list.every((_, i) => i === currentIndex || isHandled(i, picks, customs, skipped));
}

/**
 * 清除第 index 题的跳过态。
 */
export function clearSkippedQuestion(index, skipped) {
  return omitIndex(skipped, index);
}

/**
 * 标记第 index 题为已跳过，同时清除该题已选选项与自定义文本。
 */
export function applySkipQuestion(index, picks, customs, skipped) {
  return {
    picks: omitIndex(picks, index),
    customs: omitIndex(customs, index),
    skipped: { ...(skipped || {}), [index]: true },
  };
}

/**
 * 计算点选第 index 题选项后的不可变状态快照（单选/多选均自动清除跳过态）。
 */
export function applyChoice(index, label, multi, picks, skipped) {
  const prevPicks = picks || {};
  const wasSelected = !multi && prevPicks[index] === label;
  let nextPicks;
  if (!multi) {
    nextPicks = wasSelected ? omitIndex(prevPicks, index) : { ...prevPicks, [index]: label };
  } else {
    const cur = Array.isArray(prevPicks[index]) ? prevPicks[index] : [];
    const nextArr = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
    nextPicks = nextArr.length > 0 ? { ...prevPicks, [index]: nextArr } : omitIndex(prevPicks, index);
  }
  return {
    picks: nextPicks,
    skipped: clearSkippedQuestion(index, skipped),
    wasSelected,
  };
}

/**
 * 计算第 index 题自定义输入变更后的不可变状态快照（输入非空文本时自动清除跳过态）。
 */
export function applyCustomInput(index, value, customs, skipped) {
  const nextValue = typeof value === 'string' ? value : String(value ?? '');
  const nextCustoms = { ...(customs || {}), [index]: nextValue };
  const nextSkipped = nextValue.trim() ? clearSkippedQuestion(index, skipped) : (skipped ? { ...skipped } : {});
  return {
    customs: nextCustoms,
    skipped: nextSkipped,
  };
}

/**
 * 构造 AskUserQuestion 最终提交载荷：
 * - 至少 1 题有真实回答：mode='allow' + structured={ questions, answers }，被跳过单题填 SKIP_ANSWER_TEXT；
 * - 全部跳过或空题集：mode='deny' + text=SKIP_ANSWER_TEXT + structured=undefined。
 */
export function buildAskSubmission(questions, picks, customs, skipped) {
  const list = Array.isArray(questions) ? questions : [];
  if (list.length === 0 || !hasAnyAnswer(list, picks, customs)) {
    return {
      mode: 'deny',
      text: SKIP_ANSWER_TEXT,
      structured: undefined,
    };
  }
  const answers = {};
  const text = list
    .map((q, i) => {
      const ans = answerWith(i, picks, customs) || SKIP_ANSWER_TEXT;
      answers[q.question] = ans;
      return `【${q.header || '问题' + (i + 1)}】${q.question}\n→ ${ans}`;
    })
    .join('\n\n');
  return {
    mode: 'allow',
    text,
    structured: { questions: list, answers },
  };
}

/**
 * 决策点击「跳过」按钮后的状态转移与动作：
 * - total <= 1：沿用既有单题行为，立即 deny；
 * - total > 1 且非末题：标记当前题跳过、清当前题答案，前进至 qi + 1，不提交；
 * - total > 1 且末题：标记当前题跳过、清当前题答案；若仍有未处理题则跳转至首个未处理题，
 *   否则立即按 buildAskSubmission 提交（有真实回答走 allow，全跳过走 deny）。
 */
export function resolveSkipAction(questions, qi, picks, customs, skipped) {
  const list = Array.isArray(questions) ? questions : [];
  const total = list.length;
  const { picks: nextPicks, customs: nextCustoms, skipped: nextSkipped } = applySkipQuestion(qi, picks, customs, skipped);

  if (total <= 1) {
    return {
      action: 'submit',
      picks: nextPicks,
      customs: nextCustoms,
      skipped: nextSkipped,
      submission: {
        mode: 'deny',
        text: SKIP_ANSWER_TEXT,
        structured: undefined,
      },
    };
  }

  const isLast = qi >= total - 1;
  if (!isLast) {
    return {
      action: 'advance',
      nextIndex: qi + 1,
      picks: nextPicks,
      customs: nextCustoms,
      skipped: nextSkipped,
    };
  }

  const missing = firstUnhandled(list, nextPicks, nextCustoms, nextSkipped);
  if (missing >= 0) {
    return {
      action: 'jump',
      nextIndex: missing,
      picks: nextPicks,
      customs: nextCustoms,
      skipped: nextSkipped,
    };
  }

  return {
    action: 'submit',
    picks: nextPicks,
    customs: nextCustoms,
    skipped: nextSkipped,
    submission: buildAskSubmission(list, nextPicks, nextCustoms, nextSkipped),
  };
}
