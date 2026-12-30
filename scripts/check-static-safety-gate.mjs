#!/usr/bin/env node
// R356-03 / A5: 差量 AST 静态安全前置闸（<1s、零新依赖、零误报）。
// 覆盖 5 类确定性规则：
//   1. redos-nested-quantifier  — AST 正则嵌套量词（字符集交集、前后置独占定界符、严格交错与分支重叠判定）
//   2. tailwind-v3-fs-color     — Tailwind v3 不带 length: 的 --fs-* 字号类误写为 color
//   3. raw-viewport-unit        — 前端样式上下文裸视口单位 vw/vh/dvh（括号平衡放行 var(--app-w/h, ...) 与注释）
//   4. unsafe-dom-or-href       — querySelector/closest/matches 紧邻 # 动态拼接（放行 CSS.escape）与 javascript: href
//   5. esm-static-cycle         — ESM 相对静态导入循环环（TDZ 风险）
//
// 用法:
//   node scripts/check-static-safety-gate.mjs --selftest
//   node scripts/check-static-safety-gate.mjs --files f1,f2,...
//   node scripts/check-static-safety-gate.mjs --base <git-rev>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as espree from '../client/node_modules/espree/espree.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUPPORTED_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|css)$/i;
const JS_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx)$/i;
const TS_EXT_RE = /\.(?:ts|tsx)$/i;
const MAX_GRAPH_FILES = 600;
const MAX_REGEX_DEPTH = 128;

let tsParserModule = undefined;
let warnedTsParserFailure = false;
async function getTsParser() {
  if (tsParserModule !== undefined) return tsParserModule;
  try {
    tsParserModule = await import('../client/node_modules/@typescript-eslint/parser/dist/index.js');
  } catch (err) {
    tsParserModule = null;
    if (!warnedTsParserFailure) {
      warnedTsParserFailure = true;
      console.error(`[check-static-safety-gate] WARNING: 加载 @typescript-eslint/parser 失败，TS/TSX 将降级检查: ${err?.message || err}`);
    }
  }
  return tsParserModule;
}

// ============================================================================
// 1) 正则字符集模型与嵌套量词 / 分支重叠分析（规则 1: redos-nested-quantifier）
// ============================================================================

function makeEmptyCharSet() {
  return { ascii: new Uint32Array(4), other: false };
}

function makeFullCharSet() {
  const cs = makeEmptyCharSet();
  cs.ascii[0] = 0xffffffff;
  cs.ascii[1] = 0xffffffff;
  cs.ascii[2] = 0xffffffff;
  cs.ascii[3] = 0xffffffff;
  cs.other = true;
  return cs;
}

function addCodePoint(cs, code) {
  if (code >= 0 && code < 128) {
    cs.ascii[code >>> 5] |= 1 << (code & 31);
  } else if (code >= 128) {
    cs.other = true;
  }
}

function addRange(cs, start, end) {
  const lo = Math.max(0, start);
  const hi = Math.min(127, end);
  for (let c = lo; c <= hi; c += 1) {
    cs.ascii[c >>> 5] |= 1 << (c & 31);
  }
  if (end >= 128) cs.other = true;
}

function invertCharSet(cs) {
  const out = makeEmptyCharSet();
  for (let i = 0; i < 4; i += 1) out.ascii[i] = (~cs.ascii[i]) >>> 0;
  out.other = !cs.other;
  return out;
}

function unionCharSets(a, b) {
  const out = makeEmptyCharSet();
  for (let i = 0; i < 4; i += 1) out.ascii[i] = (a.ascii[i] | b.ascii[i]) >>> 0;
  out.other = a.other || b.other;
  return out;
}

function charSetsIntersect(a, b) {
  if (a.other && b.other) return true;
  for (let i = 0; i < 4; i += 1) {
    if ((a.ascii[i] & b.ascii[i]) !== 0) return true;
  }
  return false;
}

function makeDigitSet() {
  const cs = makeEmptyCharSet();
  addRange(cs, 48, 57);
  return cs;
}

function makeWordSet() {
  const cs = makeEmptyCharSet();
  addRange(cs, 48, 57);
  addRange(cs, 65, 90);
  addRange(cs, 97, 122);
  addCodePoint(cs, 95);
  return cs;
}

function makeSpaceSet() {
  const cs = makeEmptyCharSet();
  for (const code of [9, 10, 11, 12, 13, 32]) addCodePoint(cs, code);
  return cs;
}

function makeDotSet() {
  const cs = makeFullCharSet();
  cs.ascii[10 >>> 5] &= ~(1 << (10 & 31));
  cs.ascii[13 >>> 5] &= ~(1 << (13 & 31));
  return cs;
}

const CS_DIGIT = makeDigitSet();
const CS_NON_DIGIT = invertCharSet(CS_DIGIT);
const CS_WORD = makeWordSet();
const CS_NON_WORD = invertCharSet(CS_WORD);
const CS_SPACE = makeSpaceSet();
const CS_NON_SPACE = invertCharSet(CS_SPACE);
const CS_DOT = makeDotSet();
const CS_EMPTY = makeEmptyCharSet();
const CS_FULL = makeFullCharSet();

function applyCaseInsensitive(cs) {
  const out = unionCharSets(cs, CS_EMPTY);
  for (let c = 65; c <= 90; c += 1) {
    const upper = (out.ascii[c >>> 5] & (1 << (c & 31))) !== 0;
    const lowerC = c + 32;
    const lower = (out.ascii[lowerC >>> 5] & (1 << (lowerC & 31))) !== 0;
    if (upper || lower) {
      addCodePoint(out, c);
      addCodePoint(out, lowerC);
    }
  }
  return out;
}

function readEscapeAtom(pattern, idx, inClass) {
  const next = pattern[idx + 1];
  if (next === undefined) return { nextIdx: idx + 1, charSet: CS_EMPTY, isAnchor: false };

  if (!inClass && (next === 'b' || next === 'B')) {
    return { nextIdx: idx + 2, charSet: CS_EMPTY, isAnchor: true };
  }
  if (next === 'd') return { nextIdx: idx + 2, charSet: CS_DIGIT, isAnchor: false };
  if (next === 'D') return { nextIdx: idx + 2, charSet: CS_NON_DIGIT, isAnchor: false };
  if (next === 'w') return { nextIdx: idx + 2, charSet: CS_WORD, isAnchor: false };
  if (next === 'W') return { nextIdx: idx + 2, charSet: CS_NON_WORD, isAnchor: false };
  if (next === 's') return { nextIdx: idx + 2, charSet: CS_SPACE, isAnchor: false };
  if (next === 'S') return { nextIdx: idx + 2, charSet: CS_NON_SPACE, isAnchor: false };
  if (next === 'p' || next === 'P') {
    const close = pattern.indexOf('}', idx + 2);
    return { nextIdx: close > idx ? close + 1 : idx + 2, charSet: CS_FULL, isAnchor: false };
  }
  if (next === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(idx + 2, idx + 4))) {
    const code = parseInt(pattern.slice(idx + 2, idx + 4), 16);
    const cs = makeEmptyCharSet();
    addCodePoint(cs, code);
    return { nextIdx: idx + 4, charSet: cs, code, isAnchor: false };
  }
  if (next === 'u') {
    if (pattern[idx + 2] === '{') {
      const close = pattern.indexOf('}', idx + 3);
      if (close > idx + 3) {
        const code = parseInt(pattern.slice(idx + 3, close), 16);
        const cs = makeEmptyCharSet();
        if (Number.isFinite(code)) addCodePoint(cs, code);
        return { nextIdx: close + 1, charSet: cs, code, isAnchor: false };
      }
    } else if (/^[0-9a-fA-F]{4}/.test(pattern.slice(idx + 2, idx + 6))) {
      const code = parseInt(pattern.slice(idx + 2, idx + 6), 16);
      const cs = makeEmptyCharSet();
      addCodePoint(cs, code);
      return { nextIdx: idx + 6, charSet: cs, code, isAnchor: false };
    }
  }
  if (!inClass && next >= '1' && next <= '9') {
    return { nextIdx: idx + 2, charSet: CS_FULL, isAnchor: false };
  }
  const simpleEsc = { n: 10, r: 13, t: 9, f: 12, v: 11, '0': 0 };
  const code = Object.prototype.hasOwnProperty.call(simpleEsc, next)
    ? simpleEsc[next]
    : next.charCodeAt(0);
  const cs = makeEmptyCharSet();
  addCodePoint(cs, code);
  return { nextIdx: idx + 2, charSet: cs, code, isAnchor: false };
}

function readCharClass(pattern, startIdx, caseInsensitive) {
  let i = startIdx + 1;
  let negated = false;
  if (pattern[i] === '^') {
    negated = true;
    i += 1;
  }
  let cs = makeEmptyCharSet();
  let prevCode = null;
  let first = true;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === ']' && !first) {
      i += 1;
      break;
    }
    first = false;

    if (ch === '-' && prevCode !== null && i + 1 < pattern.length && pattern[i + 1] !== ']') {
      let endCode;
      if (pattern[i + 1] === '\\') {
        const esc = readEscapeAtom(pattern, i + 1, true);
        endCode = esc.code ?? null;
        i = esc.nextIdx;
        if (endCode === null) cs = unionCharSets(cs, esc.charSet);
      } else {
        endCode = pattern.charCodeAt(i + 1);
        i += 2;
      }
      if (endCode !== null && endCode >= prevCode) {
        addRange(cs, prevCode, endCode);
      }
      prevCode = null;
      continue;
    }

    if (ch === '\\') {
      const esc = readEscapeAtom(pattern, i, true);
      cs = unionCharSets(cs, esc.charSet);
      prevCode = esc.code ?? null;
      i = esc.nextIdx;
    } else {
      const code = ch.charCodeAt(0);
      addCodePoint(cs, code);
      prevCode = code;
      i += 1;
    }
  }

  if (caseInsensitive) cs = applyCaseInsensitive(cs);
  if (negated) cs = invertCharSet(cs);
  return { nextIdx: i, charSet: cs };
}

const BRACE_QUANTIFIER_STICKY_RE = /\{(\d+)(?:,(\d*))?\}/y;

function readQuantifier(pattern, idx) {
  const ch = pattern[idx];
  let min = 1;
  let max = 1;
  let nextIdx = idx;

  if (ch === '*') {
    min = 0; max = Infinity; nextIdx = idx + 1;
  } else if (ch === '+') {
    min = 1; max = Infinity; nextIdx = idx + 1;
  } else if (ch === '?') {
    min = 0; max = 1; nextIdx = idx + 1;
  } else if (ch === '{') {
    BRACE_QUANTIFIER_STICKY_RE.lastIndex = idx;
    const m = BRACE_QUANTIFIER_STICKY_RE.exec(pattern);
    if (m) {
      min = Number(m[1]);
      if (m[2] === undefined) max = min;
      else if (m[2] === '') max = Infinity;
      else max = Number(m[2]);
      nextIdx = idx + m[0].length;
    }
  }

  if (nextIdx > idx && pattern[nextIdx] === '?') {
    nextIdx += 1;
  }
  return { min, max, nextIdx };
}

function parseRegexBranches(pattern, startIdx, caseInsensitive, depth = 0) {
  if (depth > MAX_REGEX_DEPTH) {
    return { branches: [], nextIdx: pattern.length };
  }
  const branches = [];
  let current = [];
  let i = startIdx;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === ')') {
      branches.push(current);
      return { branches, nextIdx: i + 1 };
    }
    if (ch === '|') {
      branches.push(current);
      current = [];
      i += 1;
      continue;
    }

    let atom;
    if (ch === '(') {
      let isAssertion = false;
      let innerStart = i + 1;
      if (pattern[innerStart] === '?') {
        const p2 = pattern.slice(innerStart, innerStart + 3);
        if (p2.startsWith('?=') || p2.startsWith('?!')) {
          isAssertion = true;
          innerStart += 2;
        } else if (p2 === '?<=' || p2 === '?<!') {
          isAssertion = true;
          innerStart += 3;
        } else if (p2.startsWith('?:')) {
          innerStart += 2;
        } else if (p2.startsWith('?<')) {
          const closeAngle = pattern.indexOf('>', innerStart + 2);
          if (closeAngle > innerStart) innerStart = closeAngle + 1;
        } else {
          const colon = pattern.indexOf(':', innerStart + 1);
          const closeParen = pattern.indexOf(')', innerStart + 1);
          if (colon > innerStart && (closeParen === -1 || colon < closeParen)) {
            innerStart = colon + 1;
          }
        }
      }
      const sub = parseRegexBranches(pattern, innerStart, caseInsensitive, depth + 1);
      i = sub.nextIdx;
      atom = { kind: 'group', branches: sub.branches, isAssertion };
    } else if (ch === '[') {
      const cls = readCharClass(pattern, i, caseInsensitive);
      i = cls.nextIdx;
      atom = { kind: 'char', charSet: cls.charSet };
    } else if (ch === '\\') {
      const esc = readEscapeAtom(pattern, i, false);
      i = esc.nextIdx;
      if (esc.isAnchor) {
        atom = { kind: 'anchor' };
      } else {
        const cs = caseInsensitive ? applyCaseInsensitive(esc.charSet) : esc.charSet;
        atom = { kind: 'char', charSet: cs };
      }
    } else if (ch === '^' || ch === '$') {
      i += 1;
      atom = { kind: 'anchor' };
    } else if (ch === '.') {
      i += 1;
      atom = { kind: 'char', charSet: CS_DOT };
    } else {
      const cs = makeEmptyCharSet();
      addCodePoint(cs, ch.charCodeAt(0));
      i += 1;
      atom = { kind: 'char', charSet: caseInsensitive ? applyCaseInsensitive(cs) : cs };
    }

    const q = readQuantifier(pattern, i);
    i = q.nextIdx;
    atom.min = q.min;
    atom.max = q.max;
    current.push(atom);
  }

  branches.push(current);
  return { branches, nextIdx: i };
}

// 将分支展开为紧凑字符步序列用于多分支重叠判定（(a|a)+、(a|ab)+、(\w|\d)+ 等）
function branchToStepTokens(atoms, atomInfos) {
  const tokens = [];
  for (let i = 0; i < atoms.length; i += 1) {
    const a = atoms[i];
    const info = atomInfos[i];
    if (a.kind === 'anchor' || (a.kind === 'group' && a.isAssertion)) continue;
    tokens.push({
      firstSet: info.firstSet,
      allSet: info.allSet,
      nullable: !info.consumesMin,
      unbounded: a.max === Infinity,
    });
  }
  return tokens;
}

function branchesCanOverlapOrPrefix(tokensA, tokensB) {
  const lenA = tokensA.length;
  const lenB = tokensB.length;
  if (lenA === 0 || lenB === 0) return false;
  const memo = new Map();

  const canFinish = (tokens, idx) => {
    for (let i = idx; i < tokens.length; i += 1) {
      if (!tokens[i].nullable) return false;
    }
    return true;
  };

  const dfs = (ia, ib, matchedAny) => {
    if (matchedAny && (canFinish(tokensA, ia) || canFinish(tokensB, ib))) {
      return true;
    }
    if (ia >= lenA || ib >= lenB) return false;
    const key = `${ia}:${ib}:${matchedAny ? 1 : 0}`;
    if (memo.has(key)) return memo.get(key);
    memo.set(key, false);

    let hit = false;
    const ta = tokensA[ia];
    const tb = tokensB[ib];

    if (charSetsIntersect(ta.firstSet, tb.firstSet)) {
      if (dfs(ia + 1, ib + 1, true)) hit = true;
    }
    if (!hit && ta.nullable && dfs(ia + 1, ib, matchedAny)) hit = true;
    if (!hit && tb.nullable && dfs(ia, ib + 1, matchedAny)) hit = true;

    memo.set(key, hit);
    return hit;
  };

  return dfs(0, 0, false);
}

// 判定分支内是否存在无隔离的相邻无界量词碰撞（如 (,a+a+)+、(\w+\w+)+），
// 仅比较左项可吐出的尾部无界字符集与右项可吃进的头部无界字符集，避免 \s*(\d+|\d+\s*-\s*\d+) 误报。
function hasAdjacentUnboundedConflict(atomInfos) {
  for (let i = 0; i < atomInfos.length; i += 1) {
    const left = atomInfos[i];
    if (!left.hasTrailingUnbounded) continue;

    let blockedByDisjointMandatory = false;
    for (let j = i + 1; j < atomInfos.length; j += 1) {
      const right = atomInfos[j];
      if (right.hasLeadingUnbounded && !blockedByDisjointMandatory) {
        if (charSetsIntersect(left.trailingUnboundedSet, right.leadingUnboundedSet)) {
          return true;
        }
      }
      if (right.consumesMin) {
        // 一旦遇到必填项：若该必填项自身不含 leadingUnbounded 或与 left.trailingUnboundedSet 不相交，
        // 后续任意项都无法再直接与 left 发生边界字符转移
        if (!charSetsIntersect(left.trailingUnboundedSet, right.firstSet)) {
          blockedByDisjointMandatory = true;
          break;
        }
        // 必填项本身是单步固定消费但与左无界尾部相交，仍继续看其后是否紧邻无界项（如 a+aa+）
        if (!right.hasUnbounded && right.max === 1) continue;
        break;
      }
    }
  }
  return false;
}

// 判定被无界量词修饰的分组中，某含无界量词的分支是否具有确定的迭代切分边界
function branchHasDeterministicIterationBoundary(branch) {
  const { atomInfos } = branch;
  const crossIterConflict = branch.hasLeadingUnbounded
    && branch.hasTrailingUnbounded
    && charSetsIntersect(branch.leadingUnboundedSet, branch.trailingUnboundedSet);

  // 规则 A: 存在至少一个非无界必填定界项，其字符集与分支内全部其他项完全不相交，
  // 且不存在跨迭代首尾无界碰撞（防 /(\s*,\s*)+$/ 与 /(?:a+ba+)+$/ 漏检）
  for (let d = 0; d < atomInfos.length; d += 1) {
    const delim = atomInfos[d];
    if (!delim.consumesMin || delim.hasUnbounded) continue;
    let disjointFromAllOthers = true;
    for (let k = 0; k < atomInfos.length; k += 1) {
      if (k === d) continue;
      if (charSetsIntersect(delim.allSet, atomInfos[k].allSet)) {
        disjointFromAllOthers = false;
        break;
      }
    }
    if (disjointFromAllOthers && !crossIterConflict) return true;
  }

  // 规则 B: 严格交错不相交必填段（去除零宽锚点后 >=2 个全必填段，每相邻两段及首尾两段字符集均不相交）
  // 覆盖 (?:\/+(?:\*+|\?+))* 等交替块
  const nonZeroWidth = atomInfos.filter((info) => !info.isZeroWidth);
  if (nonZeroWidth.length >= 2 && nonZeroWidth.every((info) => info.consumesMin)) {
    let strictlyAlternating = true;
    for (let i = 0; i < nonZeroWidth.length - 1; i += 1) {
      if (charSetsIntersect(nonZeroWidth[i].allSet, nonZeroWidth[i + 1].allSet)) {
        strictlyAlternating = false;
        break;
      }
    }
    if (strictlyAlternating && charSetsIntersect(nonZeroWidth[0].allSet, nonZeroWidth[nonZeroWidth.length - 1].allSet)) {
      strictlyAlternating = false;
    }
    if (strictlyAlternating) return true;
  }

  return false;
}

function summarizeAtom(atom) {
  if (atom.kind === 'anchor' || (atom.kind === 'group' && atom.isAssertion)) {
    return {
      isZeroWidth: true,
      consumesMin: false,
      firstSet: CS_EMPTY,
      allSet: CS_EMPTY,
      hasUnbounded: false,
      hasLeadingUnbounded: false,
      leadingUnboundedSet: CS_EMPTY,
      hasTrailingUnbounded: false,
      trailingUnboundedSet: CS_EMPTY,
      max: 1,
      nestedRedos: false,
    };
  }
  if (atom.kind === 'char') {
    const isUnbounded = atom.max === Infinity;
    return {
      isZeroWidth: false,
      consumesMin: atom.min > 0,
      firstSet: atom.charSet,
      allSet: atom.charSet,
      hasUnbounded: isUnbounded,
      hasLeadingUnbounded: isUnbounded,
      leadingUnboundedSet: isUnbounded ? atom.charSet : CS_EMPTY,
      hasTrailingUnbounded: isUnbounded,
      trailingUnboundedSet: isUnbounded ? atom.charSet : CS_EMPTY,
      max: atom.max,
      nestedRedos: false,
    };
  }

  // 分组
  const branchSummaries = atom.branches.map(summarizeBranch);
  let nestedRedos = branchSummaries.some((b) => b.nestedRedos);

  if (!nestedRedos && atom.max === Infinity) {
    // 1) 同支内相邻无界量词碰撞（如 /(,a+a+)+$/）或无确定迭代切分边界的嵌套无界量词（如 /(a+)+$/）
    for (const b of branchSummaries) {
      if (b.adjacentUnboundedConflict) {
        nestedRedos = true;
        break;
      }
      if (b.hasUnbounded && !branchHasDeterministicIterationBoundary(b)) {
        nestedRedos = true;
        break;
      }
    }

    // 2) 多分支重叠/前缀歧义（如 /(a|a)+$/、/(a|ab)+$/）
    if (!nestedRedos && branchSummaries.length >= 2) {
      for (let i = 0; i < branchSummaries.length && !nestedRedos; i += 1) {
        for (let j = i + 1; j < branchSummaries.length; j += 1) {
          if (branchesCanOverlapOrPrefix(branchSummaries[i].stepTokens, branchSummaries[j].stepTokens)) {
            nestedRedos = true;
            break;
          }
        }
      }
    }
  }

  const consumesMin = atom.min > 0 && branchSummaries.length > 0 && branchSummaries.every((b) => b.consumesMin);
  let firstSet = CS_EMPTY;
  let allSet = CS_EMPTY;
  let hasUnbounded = atom.max === Infinity;
  let hasLeadingUnbounded = atom.max === Infinity;
  let leadingUnboundedSet = CS_EMPTY;
  let hasTrailingUnbounded = atom.max === Infinity;
  let trailingUnboundedSet = CS_EMPTY;

  for (const b of branchSummaries) {
    firstSet = unionCharSets(firstSet, b.firstSet);
    allSet = unionCharSets(allSet, b.allSet);
    if (b.hasUnbounded) hasUnbounded = true;
    if (b.hasLeadingUnbounded) {
      hasLeadingUnbounded = true;
      leadingUnboundedSet = unionCharSets(leadingUnboundedSet, b.leadingUnboundedSet);
    }
    if (b.hasTrailingUnbounded) {
      hasTrailingUnbounded = true;
      trailingUnboundedSet = unionCharSets(trailingUnboundedSet, b.trailingUnboundedSet);
    }
  }
  if (atom.max === Infinity) {
    leadingUnboundedSet = unionCharSets(leadingUnboundedSet, firstSet);
    trailingUnboundedSet = unionCharSets(trailingUnboundedSet, allSet);
  }

  return {
    isZeroWidth: branchSummaries.every((b) => b.isZeroWidth),
    consumesMin,
    firstSet,
    allSet,
    hasUnbounded,
    hasLeadingUnbounded,
    leadingUnboundedSet,
    hasTrailingUnbounded,
    trailingUnboundedSet,
    max: atom.max,
    nestedRedos,
  };
}

function summarizeBranch(atoms) {
  const atomInfos = atoms.map(summarizeAtom);
  let consumesMin = false;
  let firstSet = CS_EMPTY;
  let allSet = CS_EMPTY;
  let hasUnbounded = false;
  let hasLeadingUnbounded = false;
  let leadingUnboundedSet = CS_EMPTY;
  let hasTrailingUnbounded = false;
  let trailingUnboundedSet = CS_EMPTY;
  let nestedRedos = false;

  let seenMandatory = false;
  for (const info of atomInfos) {
    if (info.nestedRedos) nestedRedos = true;
    if (!seenMandatory) {
      firstSet = unionCharSets(firstSet, info.firstSet);
      if (info.hasLeadingUnbounded) {
        hasLeadingUnbounded = true;
        leadingUnboundedSet = unionCharSets(leadingUnboundedSet, info.leadingUnboundedSet);
      }
    }
    allSet = unionCharSets(allSet, info.allSet);
    if (info.hasUnbounded) hasUnbounded = true;
    if (info.consumesMin) {
      consumesMin = true;
      seenMandatory = true;
    }
  }

  let seenMandatoryFromEnd = false;
  for (let i = atomInfos.length - 1; i >= 0; i -= 1) {
    const info = atomInfos[i];
    if (!seenMandatoryFromEnd && info.hasTrailingUnbounded) {
      hasTrailingUnbounded = true;
      trailingUnboundedSet = unionCharSets(trailingUnboundedSet, info.trailingUnboundedSet);
    }
    if (info.consumesMin) seenMandatoryFromEnd = true;
  }

  const adjacentUnboundedConflict = hasAdjacentUnboundedConflict(atomInfos);
  const stepTokens = branchToStepTokens(atoms, atomInfos);
  const isZeroWidth = atomInfos.every((info) => info.isZeroWidth);

  return {
    isZeroWidth,
    atomInfos,
    stepTokens,
    consumesMin,
    firstSet,
    allSet,
    hasUnbounded,
    hasLeadingUnbounded,
    leadingUnboundedSet,
    hasTrailingUnbounded,
    trailingUnboundedSet,
    adjacentUnboundedConflict,
    nestedRedos,
  };
}

export function hasNestedQuantifier(pattern, flags = '') {
  if (typeof pattern !== 'string' || !pattern) return false;
  const ci = String(flags || '').includes('i');
  const { branches } = parseRegexBranches(pattern, 0, ci, 0);
  return branches.some((b) => summarizeBranch(b).nestedRedos);
}

// ============================================================================
// 2) AST 解析与 5 类安全规则检查
// ============================================================================

const TAILWIND_FS_COLOR_RE = /\btext-\[var\(--fs-/;
const RAW_VIEWPORT_UNIT_RE = /\b\d+(?:\.\d+)?(?:d?vh|d?vw|svh|svw|lvh|lvw)\b/i;
const HTML_JS_HREF_RE = /\bhref\s*=\s*["']\s*javascript:/i;
const TAILWIND_ARBITRARY_VP_CLASS_RE = /(?:^|[\s"'`])(?:[a-z0-9:-]+:)?(?:w|h|min-w|max-w|min-h|max-h|top|bottom|left|right|inset|inset-x|inset-y|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|translate-x|translate-y|basis)-\[[^\]]*\]/i;

const STYLE_JSX_ATTRS = new Set(['className', 'class', 'style']);
const STYLE_CSS_PROP_KEYS = new Set([
  'height', 'minHeight', 'maxHeight', 'width', 'minWidth', 'maxWidth',
  'top', 'bottom', 'left', 'right', 'inset', 'insetBlock', 'insetInline',
  'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
  'padding', 'paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight',
  'fontSize', 'lineHeight', 'flexBasis', 'gap', 'rowGap', 'columnGap',
  'transform', 'translate', 'cssText', 'className', 'class', 'style',
  'gridTemplateColumns', 'gridTemplateRows',
]);
const STYLE_IDENT_NAME_RE = /(?:class|cls|style|css|size|height|width|layout)/i;
const SELECTOR_DOM_METHODS = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches']);

function isFrontendViewportScope(filePath) {
  const lower = filePath.toLowerCase();
  if (/\.(?:jsx|tsx|css)$/.test(lower)) return true;
  const posix = filePath.split(path.sep).join('/');
  return /(?:^|\/)client\/src\//i.test(posix) && /\.(?:js|ts)$/.test(lower);
}

// 括号平衡剥离 var(--app-w, ...) / var(--app-h, ...)，支持嵌套 calc(100dvh - 40px)
function stripAppViewportFallbacks(text) {
  const startRe = /var\(\s*--app-(?:w|h)\s*,/gi;
  let result = '';
  let lastIndex = 0;
  let m;

  while ((m = startRe.exec(text)) !== null) {
    const start = m.index;
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    if (depth === 0) {
      result += text.slice(lastIndex, start);
      result += text.slice(start, i).replace(/[^\n]/g, ' ');
      lastIndex = i;
      startRe.lastIndex = i;
    }
  }
  result += text.slice(lastIndex);
  return result;
}

// 降级词法去注释：保留字符串/模板内的 https://...，只剥离真实 // 与 /* ... */ 注释
function stripJsCommentsLexically(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) { out += '  '; i += 2; }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\' && i < len) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function findLineByIndex(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function checkTextForStyleViolations(text, { filePath, baseLine, checkViewport, inStyleContext, violations }) {
  if (typeof text !== 'string' || !text) return;

  // 规则 2: Tailwind v3 text-[var(--fs-*)] 极具辨识度，在样式上下文或出现明确 Tailwind 语法时即拦
  if (inStyleContext || TAILWIND_FS_COLOR_RE.test(text)) {
    const fsMatch = TAILWIND_FS_COLOR_RE.exec(text);
    if (fsMatch) {
      const line = baseLine + findLineByIndex(text, fsMatch.index) - 1;
      violations.push({
        rule: 'tailwind-v3-fs-color',
        file: filePath,
        line,
        message: 'Tailwind v3 禁止不带 length: 前缀的 --fs-* 任意字号类（会被编译成 color），请改用 text-[length:var(--fs-*)]',
      });
    }
  }

  // 规则 3: 裸视口单位仅在样式上下文（JSX className/style、CSS 文件、样式对象/赋值或 Tailwind 任意值类）下拦截，
  // 避免将纯中文提示词/帮助文档中的说明文案误判为 CSS 代码。
  if (checkViewport && (inStyleContext || TAILWIND_ARBITRARY_VP_CLASS_RE.test(text))) {
    const masked = stripAppViewportFallbacks(text);
    const vpMatch = RAW_VIEWPORT_UNIT_RE.exec(masked);
    if (vpMatch) {
      const line = baseLine + findLineByIndex(masked, vpMatch.index) - 1;
      violations.push({
        rule: 'raw-viewport-unit',
        file: filePath,
        line,
        message: `前端禁止裸视口单位 "${vpMatch[0]}"，请改用 var(--app-w) / var(--app-h)`,
      });
    }
  }

  const hrefMatch = HTML_JS_HREF_RE.exec(text);
  if (hrefMatch) {
    const line = baseLine + findLineByIndex(text, hrefMatch.index) - 1;
    violations.push({
      rule: 'unsafe-dom-or-href',
      file: filePath,
      line,
      message: '禁止在 HTML 中使用字面 javascript: href',
    });
  }
}

function extractStaticString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  }
  return null;
}

function isJavascriptSchemeExpr(node) {
  if (!node) return false;
  const staticStr = extractStaticString(node);
  if (staticStr !== null) {
    return /^\s*javascript:/i.test(staticStr);
  }
  if (node.type === 'TemplateLiteral' && node.quasis?.length > 0) {
    const head = node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? '';
    return /^\s*javascript:/i.test(head);
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    let leftMost = node.left;
    while (leftMost && leftMost.type === 'BinaryExpression' && leftMost.operator === '+') {
      leftMost = leftMost.left;
    }
    return isJavascriptSchemeExpr(leftMost);
  }
  return false;
}

function getMemberPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed) return extractStaticString(node.property);
  return null;
}

function isCssEscapeCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (callee?.type === 'MemberExpression') {
    const prop = getMemberPropertyName(callee);
    if (prop !== 'escape') return false;
    if (callee.object?.type === 'Identifier' && callee.object.name === 'CSS') return true;
    if (callee.object?.type === 'MemberExpression' && getMemberPropertyName(callee.object) === 'CSS') return true;
  }
  return false;
}

function templateHasUnsafeHashInterpolation(node) {
  if (!node || node.type !== 'TemplateLiteral' || node.expressions.length === 0) return false;
  for (let i = 0; i < node.expressions.length; i += 1) {
    const rawBefore = node.quasis[i]?.value?.raw || '';
    // 仅当 # 紧邻动态插值且插值未被 CSS.escape(...) 包裹时触发
    if (/#$/.test(rawBefore) && !isCssEscapeCall(node.expressions[i])) {
      return true;
    }
  }
  return false;
}

function binaryHasUnsafeHashConcat(node) {
  if (!node || node.type !== 'BinaryExpression' || node.operator !== '+') return false;
  const parts = [];
  const flatten = (n) => {
    if (!n) return;
    if (n.type === 'BinaryExpression' && n.operator === '+') {
      flatten(n.left);
      flatten(n.right);
      return;
    }
    parts.push(n);
  };
  flatten(node);
  for (let i = 0; i < parts.length - 1; i += 1) {
    const s = extractStaticString(parts[i]);
    if (s !== null && /#$/.test(s)) {
      const next = parts[i + 1];
      if (extractStaticString(next) === null && !isCssEscapeCall(next)) {
        return true;
      }
    }
  }
  return false;
}

function entersStyleContext(node) {
  if (!node) return false;
  if (node.type === 'JSXAttribute' && node.name?.type === 'JSXIdentifier') {
    return STYLE_JSX_ATTRS.has(node.name.name);
  }
  if (node.type === 'Property' && !node.computed) {
    const keyName = node.key?.type === 'Identifier'
      ? node.key.name
      : (node.key?.type === 'Literal' ? String(node.key.value) : null);
    return Boolean(keyName && STYLE_CSS_PROP_KEYS.has(keyName));
  }
  if (node.type === 'AssignmentExpression' && node.left?.type === 'MemberExpression') {
    const prop = getMemberPropertyName(node.left);
    if (prop && STYLE_CSS_PROP_KEYS.has(prop)) return true;
    if (node.left.object?.type === 'MemberExpression' && getMemberPropertyName(node.left.object) === 'style') return true;
  }
  if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression') {
    const prop = getMemberPropertyName(node.callee);
    if (prop === 'setProperty') return true;
    if (prop === 'setAttribute' && node.arguments?.length >= 2) {
      const attr = extractStaticString(node.arguments[0]);
      if (attr && (attr.toLowerCase() === 'style' || attr.toLowerCase() === 'class')) return true;
    }
    if (prop === 'add' && node.callee.object?.type === 'MemberExpression' && getMemberPropertyName(node.callee.object) === 'classList') {
      return true;
    }
  }
  if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier') {
    return STYLE_IDENT_NAME_RE.test(node.id.name);
  }
  return false;
}

async function parseCodeAst(filePath, source) {
  if (TS_EXT_RE.test(filePath)) {
    const tsParser = await getTsParser();
    if (tsParser?.parse) {
      try {
        return tsParser.parse(source, {
          ecmaVersion: 'latest',
          sourceType: 'module',
          ecmaFeatures: { jsx: filePath.toLowerCase().endsWith('.tsx') },
          loc: true,
        });
      } catch (err) {
        console.error(`[check-static-safety-gate] WARNING: TS AST 解析失败 (${filePath})，降级检查: ${err?.message || err}`);
        return null;
      }
    }
    return null;
  }

  let lastErr = null;
  for (const sourceType of ['module', 'script']) {
    try {
      return espree.parse(source, {
        ecmaVersion: 'latest',
        sourceType,
        ecmaFeatures: { jsx: true },
        loc: true,
      });
    } catch (err) {
      lastErr = err;
    }
  }
  console.error(`[check-static-safety-gate] WARNING: JS AST 解析失败 (${filePath})，降级检查: ${lastErr?.message || lastErr}`);
  return null;
}

function walkAstWithStyleContext(root, visitor) {
  const stack = [{ node: root, inStyle: false }];
  while (stack.length > 0) {
    const { node, inStyle } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const nextInStyle = inStyle || entersStyleContext(node);
    visitor(node, nextInStyle);

    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const k = keys[i];
      if (k === 'loc' || k === 'range' || k === 'parent' || k === 'tokens' || k === 'comments') continue;
      // VariableDeclarator 只把 init 子树标为 style context，不对 id 标记；Property 只把 value 标为 style context
      let childInStyle = nextInStyle;
      if (!inStyle && node.type === 'Property' && k === 'key') childInStyle = false;
      if (!inStyle && node.type === 'VariableDeclarator' && k === 'id') childInStyle = false;
      if (!inStyle && node.type === 'AssignmentExpression' && k === 'left') childInStyle = false;

      const v = node[k];
      if (Array.isArray(v)) {
        for (let j = v.length - 1; j >= 0; j -= 1) {
          if (v[j] && typeof v[j].type === 'string') stack.push({ node: v[j], inStyle: childInStyle });
        }
      } else if (v && typeof v.type === 'string') {
        stack.push({ node: v, inStyle: childInStyle });
      }
    }
  }
}

async function analyzeJsFile(filePath, source) {
  const violations = [];
  const relativeImports = [];
  const lines = source.split('\n');
  const checkViewport = isFrontendViewportScope(filePath);
  const ast = await parseCodeAst(filePath, source);

  if (!ast) {
    const stripped = stripJsCommentsLexically(source);
    checkTextForStyleViolations(stripped, {
      filePath,
      baseLine: 1,
      checkViewport,
      inStyleContext: false,
      violations,
    });
    return { violations, relativeImports };
  }

  walkAstWithStyleContext(ast, (node, inStyleContext) => {
    const line = node.loc?.start?.line || 1;

    // 规则 1: ReDoS 嵌套量词（正则字面量 & 静态 RegExp(...)）
    if (node.type === 'Literal' && node.regex) {
      if (hasNestedQuantifier(node.regex.pattern, node.regex.flags)) {
        violations.push({
          rule: 'redos-nested-quantifier',
          file: filePath,
          line,
          message: `检测到 ReDoS 嵌套量词正则: /${node.regex.pattern}/${node.regex.flags || ''}`,
        });
      }
      return;
    }

    if ((node.type === 'NewExpression' || node.type === 'CallExpression')
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'RegExp'
      && node.arguments?.length >= 1) {
      const pattern = extractStaticString(node.arguments[0]);
      const flags = node.arguments[1] ? (extractStaticString(node.arguments[1]) || '') : '';
      if (pattern !== null && hasNestedQuantifier(pattern, flags)) {
        violations.push({
          rule: 'redos-nested-quantifier',
          file: filePath,
          line,
          message: `检测到 ReDoS 嵌套量词 RegExp: ${JSON.stringify(pattern)}`,
        });
      }
    }

    // 规则 2 & 3 & 4(HTML字面href)
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkTextForStyleViolations(node.value, { filePath, baseLine: line, checkViewport, inStyleContext, violations });
    } else if (node.type === 'TemplateElement') {
      const val = node.value?.cooked ?? node.value?.raw ?? '';
      checkTextForStyleViolations(val, { filePath, baseLine: line, checkViewport, inStyleContext, violations });
    }

    // 规则 4a: querySelector / querySelectorAll / closest / matches 紧邻 # 动态拼接（放行 CSS.escape）
    if (node.type === 'CallExpression') {
      const propName = getMemberPropertyName(node.callee);
      if (propName && SELECTOR_DOM_METHODS.has(propName) && node.arguments?.length >= 1) {
        const arg0 = node.arguments[0];
        if (templateHasUnsafeHashInterpolation(arg0) || binaryHasUnsafeHashConcat(arg0)) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: `禁止通过 ${propName} 拼接未转义的 # 选择器，请改用 document.getElementById 或 CSS.escape`,
          });
        }
      }
      if (propName === 'setAttribute' && node.arguments?.length >= 2) {
        const attrName = extractStaticString(node.arguments[0]);
        if (attrName && attrName.toLowerCase() === 'href' && isJavascriptSchemeExpr(node.arguments[1])) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: '禁止 setAttribute("href", "javascript:...")',
          });
        }
      }
      if ((propName === 'assign' || propName === 'replace') && node.arguments?.length >= 1) {
        const obj = node.callee.object;
        const isLocation = (obj?.type === 'Identifier' && obj.name === 'location')
          || (obj?.type === 'MemberExpression' && getMemberPropertyName(obj) === 'location');
        if (isLocation && isJavascriptSchemeExpr(node.arguments[0])) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: `禁止 location.${propName}("javascript:...")`,
          });
        }
      }
    }

    // 规则 4b: el.href = "javascript:..." / location.href = `javascript:${x}`
    if (node.type === 'AssignmentExpression' && node.left?.type === 'MemberExpression') {
      const prop = getMemberPropertyName(node.left);
      if (prop === 'href' && isJavascriptSchemeExpr(node.right)) {
        violations.push({
          rule: 'unsafe-dom-or-href',
          file: filePath,
          line,
          message: '禁止向 .href 赋值 javascript: 协议',
        });
      }
    }

    // 规则 4c: JSX href="javascript:..." / href={`javascript:${x}`}
    if (node.type === 'JSXAttribute' && node.name?.type === 'JSXIdentifier' && node.name.name === 'href') {
      const expr = node.value?.type === 'JSXExpressionContainer' ? node.value.expression : node.value;
      if (isJavascriptSchemeExpr(expr)) {
        violations.push({
          rule: 'unsafe-dom-or-href',
          file: filePath,
          line,
          message: '禁止在 JSX 中使用 javascript: href',
        });
      }
    }

    if (node.type === 'Property' && !node.computed) {
      const keyName = node.key?.type === 'Identifier'
        ? node.key.name
        : (node.key?.type === 'Literal' ? String(node.key.value) : null);
      if (keyName === 'href' && isJavascriptSchemeExpr(node.value)) {
        violations.push({
          rule: 'unsafe-dom-or-href',
          file: filePath,
          line,
          message: '禁止 javascript: href 属性',
        });
      }
    }

    // 规则 5 采集: 相对路径静态 ESM 导入 / re-export（排除 import type 与全行内 type specifiers）
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
      const allInlineType = specs.length > 0 && specs.every((s) => s.importKind === 'type');
      const spec = node.source?.value;
      if (!allInlineType && typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'))) {
        const lineText = lines[line - 1] || '';
        if (!lineText.includes('static-safety-ignore-cycle')) {
          relativeImports.push({ specifier: spec, line });
        }
      }
    } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
      && node.source && node.exportKind !== 'type') {
      const specs = Array.isArray(node.specifiers) ? node.specifiers : [];
      const allInlineType = node.type === 'ExportNamedDeclaration' && specs.length > 0 && specs.every((s) => s.exportKind === 'type');
      const spec = node.source.value;
      if (!allInlineType && typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'))) {
        const lineText = lines[line - 1] || '';
        if (!lineText.includes('static-safety-ignore-cycle')) {
          relativeImports.push({ specifier: spec, line });
        }
      }
    }
  });

  return { violations, relativeImports };
}

function analyzeCssFile(filePath, source) {
  const violations = [];
  const clean = stripCssComments(source);
  checkTextForStyleViolations(clean, {
    filePath,
    baseLine: 1,
    checkViewport: true,
    inStyleContext: true,
    violations,
  });
  return { violations, relativeImports: [] };
}

function resolveImportTarget(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [base];
  // 兼容 TypeScript ESM 规范：import './foo.js' 实际源码在 './foo.ts' / './foo.tsx' / './foo.mts'
  if (/\.(?:js|mjs|cjs)$/i.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.jsx`);
  }
  candidates.push(
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    path.join(base, 'index.js'),
    path.join(base, 'index.jsx'),
    path.join(base, 'index.mjs'),
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  );
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return fs.realpathSync.native(c);
    } catch {
      // ignore
    }
  }
  return null;
}

async function detectEsmCycles(entryFiles, preloadedImports) {
  const graph = new Map();
  const queue = [...entryFiles];
  const visitedParse = new Set();

  while (queue.length > 0 && visitedParse.size < MAX_GRAPH_FILES) {
    const cur = queue.shift();
    if (visitedParse.has(cur)) continue;
    visitedParse.add(cur);

    let imports = preloadedImports.get(cur);
    if (!imports) {
      if (!JS_EXT_RE.test(cur)) {
        graph.set(cur, new Set());
        continue;
      }
      try {
        const src = fs.readFileSync(cur, 'utf8');
        const parsed = await analyzeJsFile(cur, src);
        imports = parsed.relativeImports;
      } catch {
        imports = [];
      }
    }

    const targets = new Set();
    for (const imp of imports) {
      const resolved = resolveImportTarget(cur, imp.specifier);
      if (resolved) {
        targets.add(resolved);
        if (!visitedParse.has(resolved)) queue.push(resolved);
      }
    }
    graph.set(cur, targets);
  }

  if (queue.length > 0 && visitedParse.size >= MAX_GRAPH_FILES) {
    console.error(`[check-static-safety-gate] WARNING: ESM 静态导入图达到上限 ${MAX_GRAPH_FILES} 个文件，剩余传递依赖已截断`);
  }

  const entrySet = new Set(entryFiles);
  const color = new Map();
  const stack = [];
  const stackIndex = new Map();
  const seenCycleKeys = new Set();
  const violations = [];

  const dfs = (u) => {
    color.set(u, 1);
    stackIndex.set(u, stack.length);
    stack.push(u);

    for (const v of (graph.get(u) || [])) {
      const c = color.get(v) || 0;
      if (c === 1) {
        const start = stackIndex.get(v);
        const cycleNodes = stack.slice(start);
        if (cycleNodes.some((n) => entrySet.has(n))) {
          let minIdx = 0;
          for (let i = 1; i < cycleNodes.length; i += 1) {
            if (cycleNodes[i] < cycleNodes[minIdx]) minIdx = i;
          }
          const canonical = [...cycleNodes.slice(minIdx), ...cycleNodes.slice(0, minIdx)];
          const key = canonical.join(' -> ');
          if (!seenCycleKeys.has(key)) {
            seenCycleKeys.add(key);
            const display = [...canonical, canonical[0]]
              .map((p) => {
                const rel = path.relative(ROOT, p);
                return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
                  ? rel.split(path.sep).join('/')
                  : path.basename(p);
              })
              .join(' -> ');
            violations.push({
              rule: 'esm-static-cycle',
              file: canonical[0],
              line: 1,
              message: `检测到 ESM 静态循环导入: ${display}`,
            });
          }
        }
      } else if (c === 0 && graph.has(v)) {
        dfs(v);
      }
    }

    stack.pop();
    stackIndex.delete(u);
    color.set(u, 2);
  };

  for (const entry of entryFiles) {
    if ((color.get(entry) || 0) === 0 && graph.has(entry)) {
      dfs(entry);
    }
  }

  return violations;
}

export async function scanFiles(filePaths) {
  const realFiles = [];
  const allViolations = [];
  const preloadedImports = new Map();

  for (const raw of filePaths) {
    const abs = path.resolve(process.cwd(), raw);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    if (!SUPPORTED_EXT_RE.test(abs)) continue;
    const real = fs.realpathSync.native(abs);
    realFiles.push(real);

    const source = fs.readFileSync(real, 'utf8');
    if (real.toLowerCase().endsWith('.css')) {
      const { violations } = analyzeCssFile(real, source);
      allViolations.push(...violations);
    } else {
      const { violations, relativeImports } = await analyzeJsFile(real, source);
      allViolations.push(...violations);
      preloadedImports.set(real, relativeImports);
    }
  }

  const jsFiles = realFiles.filter((f) => JS_EXT_RE.test(f));
  if (jsFiles.length > 0) {
    const cycleViolations = await detectEsmCycles(jsFiles, preloadedImports);
    allViolations.push(...cycleViolations);
  }

  return { scannedCount: realFiles.length, violations: allViolations };
}

function collectDiffFiles(baseRev) {
  let out = '';
  try {
    out = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=ACMR', `${baseRev}...HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    out = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=ACMR', `${baseRev}..HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && SUPPORTED_EXT_RE.test(s) && !s.startsWith('tests/'))
    .map((s) => path.join(ROOT, s))
    .filter((p) => fs.existsSync(p));
}

async function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cgui-static-gate-selftest-'));
  try {
    const goodA = path.join(tmpDir, 'goodA.jsx');
    const goodB = path.join(tmpDir, 'goodB.js');
    const goodCss = path.join(tmpDir, 'good.css');
    fs.writeFileSync(goodB, [
      'export const VER_RE = /^v?\\d+(?:\\.\\d+)*$/i;',
      'export const HOST_RE = /^(?:[a-zA-Z0-9-]+\\.)*localhost$/i;',
      'export const CSV_RE = /^(\\d+|\\d+\\s*-\\s*\\d+)(\\s*,\\s*(\\d+|\\d+\\s*-\\s*\\d+))*$/;',
      'export const ALT_RE = /^(?:\\.{1,2}|~)(?:\\/+(?:\\*+|\\?+))*\\/?$/;',
      'export const safeGet = (id) => document.getElementById(id);',
      'export const safeEscape = (id) => document.querySelector(`#${CSS.escape(id)}`);',
      'export const safeLeadingHash = (i) => document.querySelector(`#panel [data-i="${i}"]`);',
      'export const docHint = "禁止使用 calc(100dvh - 20px) 自算高度";',
    ].join('\n'), 'utf8');
    const commentBadFs = ['text-[', 'var(--fs-ui)]'].join('');
    fs.writeFileSync(goodA, [
      "import { VER_RE } from './goodB.js';",
      `// 注释里的 100dvh 与 ${commentBadFs} 与 javascript: 均应放行`,
      'export const Ok = () => <a href="https://example.com" className="text-[length:var(--fs-ui)] h-[var(--app-h,calc(100dvh-40px))]">{String(VER_RE)}</a>;',
    ].join('\n'), 'utf8');
    fs.writeFileSync(goodCss, '/* 100vw in comment */\n.box { height: var(--app-h, calc(100dvh - 40px)); width: var(--app-w, 100vw); }\n', 'utf8');

    const posRes = await scanFiles([goodA, goodB, goodCss]);
    if (posRes.violations.length !== 0) {
      console.error('[selftest] 阳性样例出现误报:', posRes.violations);
      return 1;
    }

    const negTwClass = ['text-[', 'var(--fs-meta)]'].join('');
    const jsScheme = ['java', 'script:'].join('');
    const negJsHref = `href="${jsScheme}alert(1)"`;
    const negJsTemplate = `href={\`${jsScheme}\${x}\`}`;
    const negCases = [
      {
        rule: 'redos-nested-quantifier',
        files: {
          'neg-redos.js': [
            'export const r1 = /(a+)+$/;',
            'export const r2 = new RegExp("(\\\\w+)*$");',
            'export const r3 = /(a|a)+$/;',
            'export const r4 = /(a|ab)+$/;',
            'export const r5 = /(,a+a+)+$/;',
            'export const r6 = /(\\s*,\\s*)+$/;',
            'export const r7 = /(?:a+ba+)+$/;',
          ].join('\n') + '\n',
        },
        minHits: 7,
      },
      {
        rule: 'tailwind-v3-fs-color',
        files: { 'neg-tw.jsx': `export const C = () => <span className="${negTwClass}">x</span>;\n` },
        minHits: 1,
      },
      {
        rule: 'raw-viewport-unit',
        files: { 'neg-vp.jsx': 'export const C = () => <div className="h-[100dvh] w-[50vw]">x</div>;\n' },
        minHits: 1,
      },
      {
        rule: 'unsafe-dom-or-href',
        files: {
          'neg-dom.jsx': [
            'export const go = (id) => document.querySelector(`#${id}`);',
            'export const go2 = (el, id) => el.closest(`#${id}`);',
            `export const nav = (el) => { el.href = "${jsScheme}void(0)"; };`,
            `export const L = (x) => <a ${negJsHref}>x</a>;`,
            `export const L2 = (x) => <a ${negJsTemplate}>x</a>;`,
          ].join('\n') + '\n',
        },
        minHits: 5,
      },
      {
        rule: 'esm-static-cycle',
        files: {
          'cycA.js': "import { b } from './cycB.js'; export const a = () => b();\n",
          'cycB.js': "import { a } from './cycA.js'; export const b = () => a();\n",
        },
        minHits: 1,
      },
    ];

    for (const nc of negCases) {
      const sub = fs.mkdtempSync(path.join(tmpDir, `${nc.rule}-`));
      const paths = [];
      for (const [name, content] of Object.entries(nc.files)) {
        const fp = path.join(sub, name);
        fs.writeFileSync(fp, content, 'utf8');
        paths.push(fp);
      }
      const res = await scanFiles(paths);
      const hits = res.violations.filter((v) => v.rule === nc.rule);
      if (hits.length < nc.minHits) {
        console.error(`[selftest] 阴性样例未达到预期命中数 ${nc.rule} (got ${hits.length}, need ${nc.minHits}):`, res.violations);
        return 1;
      }
    }

    console.log('check-static-safety-gate --selftest: PASS (1 positive suite + 5 negative rules)');
    return 0;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = { selftest: false, base: null, files: [], hasExplicitFiles: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') {
      opts.selftest = true;
    } else if (arg === '--base' && i + 1 < argv.length) {
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--files') {
      opts.hasExplicitFiles = true;
      if (i + 1 >= argv.length) throw new Error('--files 缺少文件路径参数');
      opts.files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--files=')) {
      opts.hasExplicitFiles = true;
      opts.files.push(...arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (!arg.startsWith('-')) {
      opts.hasExplicitFiles = true;
      opts.files.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.hasExplicitFiles && opts.files.length === 0) {
    console.error('[check-static-safety-gate] ERROR: --files 须提供至少一个有效文件路径');
    process.exit(2);
  }
  if (opts.selftest || (!opts.base && !opts.hasExplicitFiles)) {
    const rc = await runSelfTest();
    process.exit(rc);
  }

  // 显式 --files 传入不存在路径时明确报错非零，防止拼错路径静默 0 file PASS
  for (const raw of opts.files) {
    const abs = path.resolve(process.cwd(), raw);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error(`[check-static-safety-gate] ERROR: 指定文件不存在或不是普通文件: ${raw}`);
      process.exit(2);
    }
  }

  const targetFiles = [...opts.files];
  if (opts.base) {
    targetFiles.push(...collectDiffFiles(opts.base));
  }

  const t0 = Date.now();
  const { scannedCount, violations } = await scanFiles(targetFiles);
  const elapsedMs = Date.now() - t0;

  if (violations.length > 0) {
    for (const v of violations) {
      const rel = path.relative(ROOT, v.file);
      const displayFile = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
        ? rel.split(path.sep).join('/')
        : v.file;
      console.error(`[${v.rule}] ${displayFile}:${v.line} — ${v.message}`);
    }
    console.error(`check-static-safety-gate: FAIL (${violations.length} violation(s) in ${scannedCount} file(s), ${elapsedMs}ms)`);
    process.exit(1);
  }

  console.log(`check-static-safety-gate: PASS (${scannedCount} file(s), 0 violations, ${elapsedMs}ms)`);
  process.exit(0);
}

function canonicalEntryPath(p) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(path.resolve(p));
  } catch {
    resolved = path.resolve(p);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const isMainEntry = Boolean(
  process.argv[1] && canonicalEntryPath(process.argv[1]) === canonicalEntryPath(fileURLToPath(import.meta.url)),
);
if (isMainEntry) {
  main().catch((err) => {
    console.error(`[check-static-safety-gate] ${err?.message || err}`);
    process.exit(2);
  });
}
