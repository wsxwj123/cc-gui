// 本地规则 local/stable-store-selector:状态选择器每次调用都必须返回同一个引用。
// 范围:Zustand 5 的 useStore / useXsStore 等(名字形如 use…Store)的选择器,useSyncExternalStore 的快照函数(第 2、3 个参数)。
// 后果:选择器每次返回新数组 / 新对象 / 新函数,React 判定快照不稳定 → 无限重渲染(生产构建报 #185)→ 整页白屏,控制台没有别的线索。
// 判断:找出选择器函数会返回的每个表达式(块体里的每个 return,嵌套函数里的不算),沿 || ?? &&、三元、可选链、逗号表达式、
// 赋值、选择器内部的局部常量,以及同一文件里声明的辅助函数逐层往下看;任一分支是数组 / 对象 / 函数字面量、new、JSX,
// 或已知返回新数组 / 新对象的调用,就报。
// 选择器可以是行内函数、useCallback 包的函数,或同一文件里声明的函数;useShallow(..) 包过的不查(它按浅比较判断变化)。
// 查不到:从别的文件导入的函数(规则一次只看一个文件)、对象上的方法(如 s.getList())、TypeScript 里只有 declare 声明的函数,
// 以及 useMemo 包的或从参数传入的选择器。
// 已知误报:字符串的 slice / concat 返回原始值,也会被报(没有类型信息分不出接收者是不是字符串);按输入缓存结果的选择器写成
// return (cache = …) 也会被报(看不出前面有没有「输入没变就返回 cache」的判断)。确属这两种时就地注明:
//   // eslint-disable-next-line local/stable-store-selector -- 字符串的 slice 返回原始值

const HOOK = /^use\w*Store$/;
const FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
// 每次求值都得到新引用的表达式
const NEW_VALUE_TYPES = new Set([
  'ArrayExpression', 'ObjectExpression', 'NewExpression', 'ArrowFunctionExpression', 'FunctionExpression',
  'ClassExpression', 'JSXElement', 'JSXFragment',
]);
// 返回新数组 / 新对象 / 新迭代器的实例方法(不看接收者类型);sort / reverse / fill / copyWithin 原地修改,在选择器里改状态同样不行
const NEW_REF_METHODS = new Set([
  'map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'toSorted', 'toReversed', 'toSpliced', 'with',
  'split', 'match', 'matchAll', 'keys', 'values', 'entries', 'sort', 'reverse', 'fill', 'copyWithin',
]);
// 返回新数组 / 新对象的静态方法,如 Object.keys(..)
const NEW_REF_STATIC = {
  Object: new Set(['keys', 'values', 'entries', 'fromEntries', 'assign', 'groupBy', 'getOwnPropertyNames', 'getOwnPropertySymbols']),
  Map: new Set(['groupBy']),
  JSON: new Set(['parse']),
};
// 其余类上的这两个静态方法都构造新实例,如 Array.from(..)、Uint8Array.of(..)
const STATIC_FACTORIES = new Set(['from', 'of']);
// 直接调用就返回新值的全局函数
const NEW_REF_CALLS = new Set(['structuredClone', 'Array']);
// 只包一层、不改变值的节点(可选链,以及 TypeScript 的类型断言)
const TRANSPARENT = new Set(['ChainExpression', 'TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion']);
const ASSIGN_OPERATORS = new Set(['=', '||=', '&&=', '??=']);
const MAX_DEPTH = 8;

export const STORE_MSG = '选择器不能每次返回新数组 / 新对象 / 新函数(会无限重渲染、整页白屏):选原始值,兜底写在选择器外,如 useStore((s) => s.x[k]) || EMPTY;组合多个字段用 useShallow';

const propertyName = (member) => {
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.computed && member.property.type === 'Literal' && typeof member.property.value === 'string') return member.property.value;
  return null;
};

export default {
  meta: {
    type: 'problem',
    docs: { description: '状态选择器与 useSyncExternalStore 的快照函数不许每次返回新引用' },
    messages: { newRef: STORE_MSG },
    schema: [],
  },
  create(context) {
    const { sourceCode } = context;
    const checked = new WeakSet();

    const findVariable = (identifier) => {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return null;
    };

    // 把钩子的参数解析成要查的函数:行内函数、useCallback(fn, deps)、同一文件里声明的函数或函数常量
    const resolveFunction = (node, depth = 0) => {
      if (!node || depth > MAX_DEPTH) return null;
      if (FUNCTION_TYPES.has(node.type)) return node;
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'useCallback') {
        return resolveFunction(node.arguments[0], depth + 1);
      }
      if (node.type !== 'Identifier') return null;
      const defs = findVariable(node)?.defs ?? [];
      // TypeScript 的重载签名与 declare function 也登记为 FunctionName,但没有函数体:取带函数体的那一个(实现);只有声明的查不到
      const impl = defs.find((d) => d.type === 'FunctionName' && d.node.body);
      if (impl) return impl.node;
      const def = defs[0];
      if (def?.type === 'Variable' && def.node.id.type === 'Identifier') return resolveFunction(def.node.init, depth + 1);
      return null;
    };

    // 函数会返回的表达式:表达式体本身;块体里每个 return(不进嵌套函数与类)
    const returnedExpressions = (fn) => {
      if (fn.body.type !== 'BlockStatement') return [fn.body];
      const found = [];
      const walk = (node) => {
        if (!node || typeof node.type !== 'string') return;
        if (node.type === 'ReturnStatement') {
          if (node.argument) found.push(node.argument);
          return;
        }
        if (FUNCTION_TYPES.has(node.type) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
        for (const key of sourceCode.visitorKeys[node.type] || []) {
          const child = node[key];
          if (Array.isArray(child)) child.forEach(walk);
          else walk(child);
        }
      };
      fn.body.body.forEach(walk);
      return found;
    };

    // 同一文件里声明的辅助函数:看它会返回什么(递归调用自己的不再展开)
    const helperResult = new WeakMap();
    const helperMakesNewRef = (helper, depth) => {
      if (helperResult.has(helper)) return helperResult.get(helper);
      helperResult.set(helper, false);
      const result = returnedExpressions(helper).some((expression) => makesNewRef(expression, helper, depth + 1));
      helperResult.set(helper, result);
      return result;
    };

    const callMakesNewRef = (call, fn, depth) => {
      const { callee } = call;
      if (callee.type === 'Identifier') {
        if (NEW_REF_CALLS.has(callee.name)) return true;
        const helper = resolveFunction(callee, depth);
        return Boolean(helper) && helperMakesNewRef(helper, depth);
      }
      if (callee.type !== 'MemberExpression') return false;
      const name = propertyName(callee);
      if (!name) return false;
      if (callee.object.type === 'Identifier') {
        if (Object.hasOwn(NEW_REF_STATIC, callee.object.name)) return NEW_REF_STATIC[callee.object.name].has(name);
        if (STATIC_FACTORIES.has(name)) return true;
      }
      // reduce 返回累加器:初值是新数组 / 新对象时每次都是新引用;初值是数字、字符串时是原始值
      if (name === 'reduce' || name === 'reduceRight') return makesNewRef(call.arguments[1], fn, depth + 1);
      return NEW_REF_METHODS.has(name);
    };

    // 选择器内部声明的局部常量:看它的初值;外层的常量(如模块级的 EMPTY)本身就是稳定引用
    const localMakesNewRef = (identifier, fn, depth) => {
      const def = findVariable(identifier)?.defs[0];
      if (!def || def.type !== 'Variable' || def.node.id.type !== 'Identifier' || !def.node.init) return false;
      if (def.node.range[0] < fn.range[0] || def.node.range[1] > fn.range[1]) return false;
      return makesNewRef(def.node.init, fn, depth + 1);
    };

    const makesNewRef = (node, fn, depth) => {
      if (!node || depth > MAX_DEPTH) return false;
      if (TRANSPARENT.has(node.type)) return makesNewRef(node.expression, fn, depth + 1);
      switch (node.type) {
        case 'LogicalExpression':
          return makesNewRef(node.left, fn, depth + 1) || makesNewRef(node.right, fn, depth + 1);
        case 'ConditionalExpression':
          return makesNewRef(node.consequent, fn, depth + 1) || makesNewRef(node.alternate, fn, depth + 1);
        case 'SequenceExpression':
          return makesNewRef(node.expressions[node.expressions.length - 1], fn, depth + 1);
        case 'AssignmentExpression':
          return ASSIGN_OPERATORS.has(node.operator) && makesNewRef(node.right, fn, depth + 1);
        case 'CallExpression':
          return callMakesNewRef(node, fn, depth);
        case 'Identifier':
          return localMakesNewRef(node, fn, depth);
        default:
          return NEW_VALUE_TYPES.has(node.type);
      }
    };

    return {
      CallExpression(node) {
        if (node.callee.type !== 'Identifier' || !HOOK.test(node.callee.name)) return;
        // useSyncExternalStore 的第 1 个参数是订阅函数,返回退订函数,不是快照
        const args = node.callee.name === 'useSyncExternalStore' ? node.arguments.slice(1) : node.arguments;
        for (const arg of args) {
          const fn = resolveFunction(arg);
          if (!fn || checked.has(fn)) continue;
          checked.add(fn);
          for (const expression of returnedExpressions(fn)) {
            if (makesNewRef(expression, fn, 0)) context.report({ node: expression, messageId: 'newRef' });
          }
        }
      },
    };
  },
};
