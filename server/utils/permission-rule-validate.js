// r321: 权限规则共享纯函数校验器（零 Node 依赖，前后端共用）。
// 对齐 Claude Code CLI 2.1.358 原生 MCP 权限规则语法与语义：
// - 5 值 kind 枚举：'mcp_tool_param' | 'mcp_tool' | 'mcp_server_wildcard' | 'mcp_server' | 'generic'
// - 多 __ 规则按 mcp__ 后首个 __ 切分 server 与 tool，全分支统一拦截空段
// - normalized 严格保留校验通过的输入原串（保持 (C: /secret/*) 等空格消歧语义）
// - 各栏独立历史豁免，禁止跨栏搬运历史非法规则

export const PERMISSION_RULE_LISTS = Object.freeze(['allow', 'ask', 'deny']);
export const MAX_RULE_LENGTH = 1024;
export const MAX_RULES_PER_LIST = 500;

const VALID_LIST_SET = new Set(PERMISSION_RULE_LISTS);
const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// ASCII 控制符（含 \r \n \t NUL DEL）与 Unicode 双向控制符
const FORBIDDEN_CTRL_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/;

export function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function hasProtoPollutionKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const k of Object.keys(obj)) {
    if (PROTO_POLLUTION_KEYS.has(k)) return true;
  }
  return false;
}

export function isValidRuleList(listType) {
  return typeof listType === 'string' && VALID_LIST_SET.has(listType);
}

/**
 * 校验单条权限规则。
 * @param {unknown} rule
 * @param {'allow'|'ask'|'deny'} listType
 * @returns {{ valid: true, normalized: string, kind: string, parsed: object|null, warnings: Array<{code:string,message:string}> }
 *         | { valid: false, code: string, error: string }}
 */
export function validatePermissionRule(rule, listType) {
  if (!isValidRuleList(listType)) {
    return { valid: false, code: 'INVALID_RULE_LIST', error: '权限列表仅支持 allow、ask 或 deny' };
  }
  if (typeof rule !== 'string') {
    return { valid: false, code: 'INVALID_RULE_TYPE', error: '权限规则必须是字符串' };
  }
  if (rule.length === 0 || rule !== rule.trim()) {
    return { valid: false, code: 'EMPTY_OR_UNTRIMMED_RULE', error: '规则不能为空且不能包含首尾空白' };
  }
  if (rule.length > MAX_RULE_LENGTH) {
    return { valid: false, code: 'RULE_TOO_LONG', error: `单条规则长度不能超过 ${MAX_RULE_LENGTH} 个字符` };
  }
  if (FORBIDDEN_CTRL_RE.test(rule)) {
    return { valid: false, code: 'CONTROL_CHAR_FORBIDDEN', error: '规则不能包含换行、制表符、控制字符或双向控制符' };
  }

  const openIdx = rule.indexOf('(');
  let toolPart;
  let content = null;
  if (openIdx !== -1) {
    toolPart = rule.slice(0, openIdx);
    if (!toolPart || toolPart.includes(')') || !rule.endsWith(')')) {
      return { valid: false, code: 'MALFORMED_RULE_PARENS', error: '规则括号不配对或格式不合法' };
    }
    content = rule.slice(openIdx + 1, -1);
    if (content.trim().length === 0) {
      return { valid: false, code: 'EMPTY_SPECIFIER', error: '规则括号内的匹配条件不能为空' };
    }
  } else {
    toolPart = rule;
    if (toolPart.startsWith('mcp__') && toolPart.includes(')')) {
      return { valid: false, code: 'MALFORMED_RULE_PARENS', error: '规则括号不配对或格式不合法' };
    }
  }

  // 非 MCP 通用规则
  if (!toolPart.startsWith('mcp__')) {
    return {
      valid: true,
      normalized: rule,
      kind: 'generic',
      parsed: null,
      warnings: [],
    };
  }

  // MCP 规则名称基础校验：禁止空白、禁止残缺与任意空段（有/无括号分支统一拦截）
  if (/\s/.test(toolPart)) {
    return { valid: false, code: 'INVALID_MCP_TOOL_NAME', error: 'MCP 规则名称不能包含空白字符' };
  }
  const rest = toolPart.slice(5);
  if (!rest || rest.split('__').some((seg) => seg === '')) {
    return { valid: false, code: 'INVALID_MCP_TOOL_NAME', error: 'MCP 规则名称残缺或包含空段（__）' };
  }

  // 按 mcp__ 后首个 __ 切分 server 与 tool（对齐 CLI 2.1.358）
  const sepIdx = rest.indexOf('__');
  const server = sepIdx === -1 ? rest : rest.slice(0, sepIdx);
  const tool = sepIdx === -1 ? null : rest.slice(sepIdx + 2);

  // 无括号分支
  if (content === null) {
    if (!rest.includes('*')) {
      if (tool !== null) {
        return {
          valid: true,
          normalized: rule,
          kind: 'mcp_tool',
          parsed: { server, tool },
          warnings: [],
        };
      }
      return {
        valid: true,
        normalized: rule,
        kind: 'mcp_server',
        parsed: { server },
        warnings: [],
      };
    }

    // 含通配符 *
    if (server.includes('*')) {
      if (listType === 'allow') {
        return {
          valid: false,
          code: 'MCP_WILDCARD_SERVER_ONLY_DENY_ASK',
          error: '允许（allow）规则不支持对 MCP 服务器名使用通配符 *，仅拒绝（deny）与询问（ask）可用',
        };
      }
      return {
        valid: true,
        normalized: rule,
        kind: 'mcp_server_wildcard',
        parsed: { server, tool, wildcardScope: 'server_glob' },
        warnings: [],
      };
    }

    const wildcardScope = tool === '*' ? 'server_all' : 'tool_glob';
    return {
      valid: true,
      normalized: rule,
      kind: 'mcp_server_wildcard',
      parsed: { server, tool, wildcardScope },
      warnings: [],
    };
  }

  // 有括号分支：MCP 参数级规则（mcp_tool_param）
  if (listType === 'allow') {
    return {
      valid: false,
      code: 'MCP_PARAM_ONLY_DENY_ASK',
      error: '允许（allow）规则不支持 MCP 参数级匹配，仅拒绝（deny）与询问（ask）可用',
    };
  }
  if (tool === null || rest.includes('*')) {
    return {
      valid: false,
      code: 'MCP_PARAM_SINGLE_TOOL_ONLY',
      error: 'MCP 参数级规则仅支持单个精确工具（不能用于整服或带 * 通配的工具名）',
    };
  }

  const colonIdx = content.indexOf(':');
  if (colonIdx === -1) {
    return {
      valid: false,
      code: 'MCP_PARAM_MISSING_COLON',
      error: 'MCP 参数级规则括号内须使用「参数名:匹配模式」格式',
    };
  }

  const param = content.slice(0, colonIdx).trim();
  if (!param || /\s/.test(param)) {
    return {
      valid: false,
      code: 'MCP_PARAM_INVALID_NAME',
      error: '参数名不能为空且不能包含内部空白字符',
    };
  }

  const patternRaw = content.slice(colonIdx + 1);
  const pattern = patternRaw.trim();
  if (!pattern) {
    return {
      valid: false,
      code: 'MCP_PARAM_EMPTY_VALUE',
      error: '参数匹配模式不能为空',
    };
  }

  const warnings = [];
  // 盘符歧义提醒：单字母参数名 + 冒号后无前导空白 + / 或 \ 开头（如 C:/secret/*）
  if (
    /^[A-Za-z]$/.test(param)
    && patternRaw.length > 0
    && !/^\s/.test(patternRaw)
    && (patternRaw[0] === '/' || patternRaw[0] === '\\')
  ) {
    warnings.push({
      code: 'WIN_DRIVE_AMBIGUOUS',
      message: `规则将被解析为参数名「${param}」匹配「${pattern}」；若要匹配 Windows 路径请写「path:${param}:${pattern}」，若参数名确实是「${param}」建议在冒号后加空格（${param}: ${pattern}）消除歧义。`,
    });
  }
  // 逗号多参数提醒：CLI 仅支持单参数，逗号按字面量匹配
  if (pattern.includes(',') && /,\s*[A-Za-z0-9_.-]+\s*:\s*\S/.test(pattern)) {
    warnings.push({
      code: 'MULTI_PARAM_HINT',
      message: 'CLI 参数级规则仅支持单参数匹配，逗号会被按字面字符处理；如需限制多个参数请拆分为多条规则。',
    });
  }
  // 通配符转义与 ? 提醒：仅 * 为通配符，? 与 \ 均字面量
  if (pattern.includes('\\*') || pattern.includes('?')) {
    warnings.push({
      code: 'WILDCARD_ESCAPE_HINT',
      message: 'CLI 仅将 * 识别为通配符，? 与反斜杠 \\ 均按字面字符匹配（不会转义 *）。',
    });
  }

  return {
    valid: true,
    normalized: rule,
    kind: 'mcp_tool_param',
    parsed: { server, tool, param, pattern },
    warnings,
  };
}

/**
 * 校验整组 permissions 补丁（支持按 allow / ask / deny 各栏独立历史豁免，禁止跨栏搬运非法规则）。
 * @param {unknown} nextPermissions
 * @param {object} [prevPermissions]
 */
export function validatePermissionsPatch(nextPermissions, prevPermissions = {}) {
  if (!isPlainObject(nextPermissions) || hasProtoPollutionKey(nextPermissions)) {
    return {
      valid: false,
      code: 'INVALID_PERMISSIONS_OBJECT',
      error: 'permissions 必须是普通对象且不能包含非法原型键',
    };
  }
  const prevObj = isPlainObject(prevPermissions) ? prevPermissions : {};
  const warnings = [];

  for (const list of PERMISSION_RULE_LISTS) {
    if (!Object.hasOwn(nextPermissions, list)) continue;
    const arr = nextPermissions[list];
    if (!Array.isArray(arr)) {
      return {
        valid: false,
        code: 'INVALID_PERMISSIONS_OBJECT',
        error: `permissions.${list} 必须是字符串数组`,
      };
    }
    if (arr.length > MAX_RULES_PER_LIST) {
      return {
        valid: false,
        code: 'RULE_LIST_TOO_LARGE',
        error: `permissions.${list} 规则数量不能超过 ${MAX_RULES_PER_LIST} 条`,
      };
    }
    const prevList = Array.isArray(prevObj[list]) ? prevObj[list] : [];
    const prevSet = new Set(prevList.filter((item) => typeof item === 'string'));

    for (const rule of arr) {
      if (typeof rule !== 'string') {
        return {
          valid: false,
          code: 'INVALID_RULE_TYPE',
          error: `permissions.${list} 中包含非字符串规则`,
        };
      }
      // 各栏独立历史豁免：仅放行原本就存在于同一栏位中的历史规则，跨栏搬运一律拦截
      if (prevSet.has(rule)) continue;
      const res = validatePermissionRule(rule, list);
      if (!res.valid) {
        return {
          valid: false,
          code: res.code,
          error: res.error,
          list,
          rule,
        };
      }
      for (const w of res.warnings) {
        warnings.push({ code: w.code, message: w.message, list, rule });
      }
    }
  }

  return { valid: true, warnings };
}

/**
 * 供前端展示规则徽章分类（不抛错）。
 * @param {string} rule
 * @param {'allow'|'ask'|'deny'} [listType='deny']
 */
export function classifyRuleForBadge(rule, listType = 'deny') {
  const res = validatePermissionRule(rule, listType);
  if (res.valid) return res.kind;
  // 历史非法规则兜底识别 MCP 前缀
  if (typeof rule === 'string' && rule.startsWith('mcp__')) {
    if (rule.includes('(')) return 'mcp_tool_param';
    if (rule.includes('*')) return 'mcp_server_wildcard';
    const rest = rule.slice(5);
    return rest.includes('__') ? 'mcp_tool' : 'mcp_server';
  }
  return 'generic';
}
