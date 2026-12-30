#!/usr/bin/env node
// R356-03 / A5: 差量 AST 静态安全前置闸（<1s、零新依赖、零误报）。
// 覆盖 5 类确定性规则：
//   1. redos-nested-quantifier  — AST 正则嵌套量词（字符集交集与定界符隔离精确判定）
//   2. tailwind-v3-fs-color     — Tailwind v3 text-[var(--fs-*)] 误写为 color（须 text-[length:var(--fs-*)]）
//   3. raw-viewport-unit        — 前端裸视口单位 vw/vh/dvh（放行 var(--app-w/h, ...) 兜底与注释）
//   4. unsafe-dom-or-href       — querySelector('#${...}') 拼接与字面 javascript: href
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

let tsParserModule = undefined;
async function getTsParser() {
  if (tsParserModule !== undefined) return tsParserModule;
  try {
    tsParserModule = await import('../client/node_modules/@typescript-eslint/parser/dist/index.js');
  } catch {
    tsParserModule = null;
  }
  return tsParserModule;
}

// ============================================================================
// 1) 正则字符集模型与嵌套量词分析（规则 1: redos-nested-quantifier）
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
  addCodePoint(cs, 95); // _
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
    // 反向引用：保守视作可匹配任意字符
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
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (m) {
      min = Number(m[1]);
      if (m[2] === undefined) max = min;
      else if (m[2] === '') max = Infinity;
      else max = Number(m[2]);
      nextIdx = idx + m[0].length;
    }
  }

  if (nextIdx > idx && pattern[nextIdx] === '?') {
    nextIdx += 1; // 惰性修饰符
  }
  return { min, max, nextIdx };
}

function parseRegexBranches(pattern, startIdx, caseInsensitive) {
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
          // 修饰符分组如 (?i:...)
          const colon = pattern.indexOf(':', innerStart + 1);
          const closeParen = pattern.indexOf(')', innerStart + 1);
          if (colon > innerStart && (closeParen === -1 || colon < closeParen)) {
            innerStart = colon + 1;
          }
        }
      }
      const sub = parseRegexBranches(pattern, innerStart, caseInsensitive);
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

function summarizeAtom(atom) {
  if (atom.kind === 'anchor' || (atom.kind === 'group' && atom.isAssertion)) {
    return {
      consumesMin: false,
      firstSet: CS_EMPTY,
      allSet: CS_EMPTY,
      hasUnbounded: false,
      unboundedSet: CS_EMPTY,
      nestedRedos: false,
    };
  }
  if (atom.kind === 'char') {
    const isUnbounded = atom.max === Infinity;
    return {
      consumesMin: atom.min > 0,
      firstSet: atom.charSet,
      allSet: atom.charSet,
      hasUnbounded: isUnbounded,
      unboundedSet: isUnbounded ? atom.charSet : CS_EMPTY,
      nestedRedos: false,
    };
  }

  // 分组
  const branchInfos = atom.branches.map(summarizeBranch);
  let nestedRedos = branchInfos.some((b) => b.nestedRedos);

  if (!nestedRedos && atom.max === Infinity) {
    for (const b of branchInfos) {
      if (!b.hasUnbounded) continue;
      // 1) 无界量词前没有任何必填定界字符 → 必定存在嵌套量词指数回溯
      if (!b.hasMandatoryDelimiterBeforeUnbounded) {
        nestedRedos = true;
        break;
      }
      // 2) 必填定界符的首字符集与无界重复体的字符集相交 → 迭代切分歧义（ReDoS）
      if (charSetsIntersect(b.delimiterFirstSet, b.unboundedSet)) {
        nestedRedos = true;
        break;
      }
    }
  }

  const consumesMin = atom.min > 0 && branchInfos.length > 0 && branchInfos.every((b) => b.consumesMin);
  let firstSet = CS_EMPTY;
  let allSet = CS_EMPTY;
  let unboundedSet = CS_EMPTY;
  let hasUnbounded = atom.max === Infinity;

  for (const b of branchInfos) {
    firstSet = unionCharSets(firstSet, b.firstSet);
    allSet = unionCharSets(allSet, b.allSet);
    if (b.hasUnbounded) hasUnbounded = true;
    unboundedSet = unionCharSets(unboundedSet, b.unboundedSet);
  }
  if (atom.max === Infinity) {
    unboundedSet = unionCharSets(unboundedSet, allSet);
  }

  return { consumesMin, firstSet, allSet, hasUnbounded, unboundedSet, nestedRedos };
}

function summarizeBranch(atoms) {
  let consumesMin = false;
  let firstSet = CS_EMPTY;
  let allSet = CS_EMPTY;
  let hasUnbounded = false;
  let unboundedSet = CS_EMPTY;
  let nestedRedos = false;

  let seenMandatory = false;
  let seenMandatoryNonUnboundedBeforeFirstUnbounded = false;
  let delimiterFirstSet = CS_EMPTY;
  let seenFirstUnbounded = false;

  for (const atom of atoms) {
    const info = summarizeAtom(atom);
    if (info.nestedRedos) nestedRedos = true;

    if (!seenMandatory) {
      firstSet = unionCharSets(firstSet, info.firstSet);
      if (!seenFirstUnbounded) {
        delimiterFirstSet = unionCharSets(delimiterFirstSet, info.firstSet);
      }
    }
    allSet = unionCharSets(allSet, info.allSet);

    if (info.hasUnbounded) {
      if (!seenFirstUnbounded) {
        seenFirstUnbounded = true;
        seenMandatoryNonUnboundedBeforeFirstUnbounded = seenMandatory;
      }
      hasUnbounded = true;
      unboundedSet = unionCharSets(unboundedSet, info.unboundedSet);
    }

    if (info.consumesMin) {
      consumesMin = true;
      if (!seenMandatory) seenMandatory = true;
    }
  }

  return {
    consumesMin,
    firstSet,
    allSet,
    hasUnbounded,
    unboundedSet,
    nestedRedos,
    hasMandatoryDelimiterBeforeUnbounded: seenMandatoryNonUnboundedBeforeFirstUnbounded,
    delimiterFirstSet,
  };
}

export function hasNestedQuantifier(pattern, flags = '') {
  if (typeof pattern !== 'string' || !pattern) return false;
  const ci = String(flags || '').includes('i');
  const { branches } = parseRegexBranches(pattern, 0, ci);
  return branches.some((b) => summarizeBranch(b).nestedRedos);
}

// ============================================================================
// 2) AST 解析与 5 类安全规则检查
// ============================================================================

const TAILWIND_FS_COLOR_RE = /\btext-\[var\(--fs-/;
const APP_VIEWPORT_FALLBACK_RE = /var\(\s*--app-(?:w|h)\s*,\s*[^)]+\)/g;
const RAW_VIEWPORT_UNIT_RE = /\b\d+(?:\.\d+)?(?:d?vh|d?vw|svh|svw|lvh|lvw)\b/i;
const HTML_JS_HREF_RE = /\bhref\s*=\s*["']\s*javascript:/i;

function isFrontendViewportScope(filePath) {
  const lower = filePath.toLowerCase();
  if (/\.(?:jsx|tsx|css)$/.test(lower)) return true;
  const posix = filePath.split(path.sep).join('/');
  return /(?:^|\/)client\/src\//.test(posix) && /\.(?:js|ts)$/.test(lower);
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

function checkTextForStyleViolations(text, { filePath, baseLine, checkViewport, violations }) {
  if (typeof text !== 'string' || !text) return;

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

  if (checkViewport) {
    const masked = text.replace(APP_VIEWPORT_FALLBACK_RE, (m) => m.replace(/[^\n]/g, ' '));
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

function binaryContainsHashConcat(node) {
  if (!node || node.type !== 'BinaryExpression' || node.operator !== '+') return false;
  let hasHashLiteral = false;
  let hasDynamic = false;
  const flatten = (n) => {
    if (!n) return;
    if (n.type === 'BinaryExpression' && n.operator === '+') {
      flatten(n.left);
      flatten(n.right);
      return;
    }
    const s = extractStaticString(n);
    if (s !== null) {
      if (s.includes('#')) hasHashLiteral = true;
    } else {
      hasDynamic = true;
    }
  };
  flatten(node);
  return hasHashLiteral && hasDynamic;
}

function templateHasHashInterpolation(node) {
  if (!node || node.type !== 'TemplateLiteral' || node.expressions.length === 0) return false;
  for (let i = 0; i < node.expressions.length; i += 1) {
    const rawBefore = node.quasis[i]?.value?.raw || '';
    if (rawBefore.includes('#')) return true;
  }
  return false;
}

function getMemberPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed) return extractStaticString(node.property);
  return null;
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
      } catch {
        return null;
      }
    }
    return null;
  }

  for (const sourceType of ['module', 'script']) {
    try {
      return espree.parse(source, {
        ecmaVersion: 'latest',
        sourceType,
        ecmaFeatures: { jsx: true },
        loc: true,
      });
    } catch {
      // module 解析失败时回退 script（例如 CJS 语法）
    }
  }
  return null;
}

function walkAst(root, visitor) {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    visitor(node);
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const k = keys[i];
      if (k === 'loc' || k === 'range' || k === 'parent' || k === 'tokens' || k === 'comments') continue;
      const v = node[k];
      if (Array.isArray(v)) {
        for (let j = v.length - 1; j >= 0; j -= 1) {
          if (v[j] && typeof v[j].type === 'string') stack.push(v[j]);
        }
      } else if (v && typeof v.type === 'string') {
        stack.push(v);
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
    // 未知/降级语法不崩溃：仅剥离注释后跑确定性样式检查
    const stripped = stripCssComments(source.replace(/\/\/[^\n]*/g, ''));
    checkTextForStyleViolations(stripped, { filePath, baseLine: 1, checkViewport, violations });
    return { violations, relativeImports };
  }

  walkAst(ast, (node) => {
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

    // 规则 2 & 3 & 4(HTML字面href): 字符串字面量 / 模板片段 / JSX 文本
    if (node.type === 'Literal' && typeof node.value === 'string') {
      checkTextForStyleViolations(node.value, { filePath, baseLine: line, checkViewport, violations });
    } else if (node.type === 'TemplateElement') {
      const val = node.value?.cooked ?? node.value?.raw ?? '';
      checkTextForStyleViolations(val, { filePath, baseLine: line, checkViewport, violations });
    }

    // 规则 4a: querySelector(`#${...}`) / querySelector('#' + ...)
    if (node.type === 'CallExpression') {
      const propName = getMemberPropertyName(node.callee);
      if ((propName === 'querySelector' || propName === 'querySelectorAll') && node.arguments?.length >= 1) {
        const arg0 = node.arguments[0];
        if (templateHasHashInterpolation(arg0) || binaryContainsHashConcat(arg0)) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: `禁止通过 ${propName} 拼接 # 选择器，请改用 document.getElementById 或 CSS.escape`,
          });
        }
      }
      if (propName === 'setAttribute' && node.arguments?.length >= 2) {
        const attrName = extractStaticString(node.arguments[0]);
        const attrVal = extractStaticString(node.arguments[1]);
        if (attrName && attrName.toLowerCase() === 'href' && attrVal && /^\s*javascript:/i.test(attrVal)) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: '禁止 setAttribute("href", "javascript:...")',
          });
        }
      }
    }

    // 规则 4b: JSX href="javascript:..." / 对象属性 href: 'javascript:...'
    if (node.type === 'JSXAttribute' && node.name?.type === 'JSXIdentifier' && node.name.name === 'href') {
      let hrefVal = null;
      if (node.value?.type === 'Literal' && typeof node.value.value === 'string') {
        hrefVal = node.value.value;
      } else if (node.value?.type === 'JSXExpressionContainer') {
        hrefVal = extractStaticString(node.value.expression);
      }
      if (hrefVal && /^\s*javascript:/i.test(hrefVal)) {
        violations.push({
          rule: 'unsafe-dom-or-href',
          file: filePath,
          line,
          message: '禁止在 JSX 中使用字面 javascript: href',
        });
      }
    }

    if (node.type === 'Property' && !node.computed) {
      const keyName = node.key?.type === 'Identifier'
        ? node.key.name
        : (node.key?.type === 'Literal' ? String(node.key.value) : null);
      if (keyName === 'href') {
        const val = extractStaticString(node.value);
        if (val && /^\s*javascript:/i.test(val)) {
          violations.push({
            rule: 'unsafe-dom-or-href',
            file: filePath,
            line,
            message: '禁止字面 javascript: href 属性',
          });
        }
      }
    }

    // 规则 5 采集: 相对路径静态 ESM 导入 / re-export
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      const spec = node.source?.value;
      if (typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'))) {
        const lineText = lines[line - 1] || '';
        if (!lineText.includes('static-safety-ignore-cycle')) {
          relativeImports.push({ specifier: spec, line });
        }
      }
    } else if ((node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration')
      && node.source && node.exportKind !== 'type') {
      const spec = node.source.value;
      if (typeof spec === 'string' && (spec.startsWith('./') || spec.startsWith('../'))) {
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
    violations,
  });
  return { violations, relativeImports: [] };
}

function resolveImportTarget(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.js'),
    path.join(base, 'index.jsx'),
    path.join(base, 'index.mjs'),
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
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
  const graph = new Map(); // absFile -> Set<absFile>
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

  const entrySet = new Set(entryFiles);
  const color = new Map(); // 0=white, 1=gray, 2=black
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
        // 仅报告与待检文件直接相交的环，避免外部无关模块噪音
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

async function scanFiles(filePaths) {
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
    out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', `${baseRev}...HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    out = execFileSync('git', ['diff', '--name-only', '--diff-filter=ACMR', `${baseRev}..HEAD`], {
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
    // 阳性必过样例
    const goodA = path.join(tmpDir, 'goodA.jsx');
    const goodB = path.join(tmpDir, 'goodB.js');
    const goodCss = path.join(tmpDir, 'good.css');
    fs.writeFileSync(goodB, [
      'export const VER_RE = /^v?\\d+(?:\\.\\d+)*$/i;',
      'export const PATH_RE = /^(?:\\/[^/]+)+$/;',
      'export const safeGet = (id) => document.getElementById(id);',
      'export const safeSel = () => document.querySelector("[data-ok=1]");',
    ].join('\n'), 'utf8');
    const commentBadFs = ['text-[', 'var(--fs-ui)]'].join('');
    fs.writeFileSync(goodA, [
      "import { VER_RE } from './goodB.js';",
      `// 注释里的 100dvh 与 ${commentBadFs} 与 javascript: 均应放行`,
      'export const Ok = () => <a href="https://example.com" className="text-[length:var(--fs-ui)] h-[var(--app-h,100dvh)]">{String(VER_RE)}</a>;',
    ].join('\n'), 'utf8');
    fs.writeFileSync(goodCss, '/* 100vw in comment */\n.box { height: var(--app-h, 100dvh); width: var(--app-w, 100vw); }\n', 'utf8');

    const posRes = await scanFiles([goodA, goodB, goodCss]);
    if (posRes.violations.length !== 0) {
      console.error('[selftest] 阳性样例出现误报:', posRes.violations);
      return 1;
    }

    // 5 类阴性必败样例（分段拼接构造运行时源码，避免工具自扫时将自检夹具误判为生产代码）
    const negTwClass = ['text-[', 'var(--fs-meta)]'].join('');
    const negJsHref = ['href="', 'javascript:alert(1)"'].join('');
    const negCases = [
      {
        rule: 'redos-nested-quantifier',
        files: { 'neg-redos.js': 'export const r1 = /(a+)+$/;\nexport const r2 = new RegExp("(\\\\w+)*$");\n' },
      },
      {
        rule: 'tailwind-v3-fs-color',
        files: { 'neg-tw.jsx': `export const C = () => <span className="${negTwClass}">x</span>;\n` },
      },
      {
        rule: 'raw-viewport-unit',
        files: { 'neg-vp.jsx': 'export const C = () => <div className="h-[100dvh] w-[50vw]">x</div>;\n' },
      },
      {
        rule: 'unsafe-dom-or-href',
        files: {
          'neg-dom.jsx': `export const go = (id) => document.querySelector(\`#\${id}\`);\nexport const L = () => <a ${negJsHref}>x</a>;\n`,
        },
      },
      {
        rule: 'esm-static-cycle',
        files: {
          'cycA.js': "import { b } from './cycB.js'; export const a = () => b();\n",
          'cycB.js': "import { a } from './cycA.js'; export const b = () => a();\n",
        },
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
      const hit = res.violations.some((v) => v.rule === nc.rule);
      if (!hit) {
        console.error(`[selftest] 阴性样例未命中预期规则 ${nc.rule}，实际:`, res.violations);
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
  const opts = { selftest: false, base: null, files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') {
      opts.selftest = true;
    } else if (arg === '--base' && i + 1 < argv.length) {
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--files' && i + 1 < argv.length) {
      opts.files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--files=')) {
      opts.files.push(...arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (!arg.startsWith('-')) {
      opts.files.push(arg);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.selftest || (!opts.base && opts.files.length === 0)) {
    const rc = await runSelfTest();
    process.exit(rc);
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

main().catch((err) => {
  console.error(`[check-static-safety-gate] ${err?.message || err}`);
  process.exit(2);
});
