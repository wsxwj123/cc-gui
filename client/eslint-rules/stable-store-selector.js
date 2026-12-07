// 本地规则 local/stable-store-selector:状态选择器每次调用都必须返回同一个引用。
// 范围:Zustand 5 的 useStore / useXsStore 等(名字形如 use…Store)的选择器,useSyncExternalStore 的快照函数(第 2、3 个参数)。
// 后果:选择器每次返回新数组 / 新对象 / 新函数,React 判定快照不稳定 → 无限重渲染(生产构建报 #185)→ 整页白屏,控制台没有别的线索。
// 判断:找出选择器函数会返回的每个表达式(块体里的每个 return,嵌套函数里的不算),沿 || ?? &&、三元、可选链、逗号表达式、
// 赋值、TypeScript 的类型断言、函数内部的局部变量与参数(声明时的初值、默认值含解构里的、之后每一次直接赋值),以及同一
// 文件里声明的辅助函数逐层往下看;任一分支是数组 / 对象 / 函数 / 类字面量、new、JSX,或已知返回新数组 / 新对象的调用,就报。
// 辅助函数的参数按这一处调用传入的值判断(在调用处那一层看);没传,或传入的值可能是 undefined 时,默认值也看。选择器的参数
// 由钩子传入:use…Store 只传状态一个参数,状态是已有数据,第一个参数的默认值不会生效;useSyncExternalStore 调用快照函数时
// 不带参数,默认值都看。局部函数用到外层函数(如选择器)的局部变量时,回到声明它的那一层看。
// 剩余参数(...xs)每次调用都是新数组。Object.freeze / seal / preventExtensions 原样返回参数,按包住的值判断。
// 选择器可以是行内函数、useCallback 包的函数,或同一文件里声明的函数,外面包一层类型断言也照样查;钩子本身带断言
// (如 (useStore as T)(..)、useStore!(..))同样查。useShallow(..) 包过的不查(它按浅比较判断变化)。
// 查不到:从别的文件导入的函数(规则一次只看一个文件)、对象上的方法(如 s.getList())、TypeScript 里只有 declare 声明的函数、
// useMemo 包的或从参数传入的选择器、辅助函数调用从参数传入的函数(如 function f(g) { return g(); })、声明之后再用解构赋值
// 写入局部变量的值(如 [a] = [..]),以及辅助函数在参数表里解构实参得到的值(如 function f(s, { d }) 配 f(s, { d: [] }))、
// 实参之前有展开时各参数实际收到的值(如 f(...xs, []))。
// 已知误报:字符串的 slice / concat 返回原始值,也会被报(没有类型信息分不出接收者是不是字符串);按输入缓存结果的选择器写成
// return (cache = …) 也会被报(看不出前面有没有「输入没变就返回 cache」的判断);局部变量不看执行顺序,只要选择器里有一处
// 把它赋成新值,返回它的每一处都报;全大写的常量调用 .from(..) / .of(..)(如 ITEMS.from(..))也按类判断;辅助函数的参数带
// 默认值、调用处传入的值其实总有值,但规则认不出时(只认字面量、模板字符串、新建的值、Object.freeze 等包住这几类值的调用,
// 以及初值属于这几类的 const 常量),默认值照样算。确属这几种时就地注明:
//   // eslint-disable-next-line local/stable-store-selector -- 字符串的 slice 返回原始值

const HOOK = /^use\w*Store$/;
const FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);
// 每次求值都得到新引用的表达式
const NEW_VALUE_TYPES = new Set([
  'ArrayExpression', 'ObjectExpression', 'NewExpression', 'ArrowFunctionExpression', 'FunctionExpression',
  'ClassExpression', 'JSXElement', 'JSXFragment',
]);
// 求值结果一定有值(不是 undefined)的表达式:字面量、模板字符串,以及每次新建的值
const DEFINED_TYPES = new Set([...NEW_VALUE_TYPES, 'Literal', 'TemplateLiteral']);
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
// Object 上原样返回第一个参数的静态方法:按包住的值判断,Object.freeze({..}) 每次是新对象,Object.freeze(s.cfg) 不是
const OBJECT_PASS_THROUGH = new Set(['freeze', 'seal', 'preventExtensions']);
// 类(首字母大写)上的这两个静态方法都构造新实例,如 Array.from(..)、Uint8Array.of(..);s.from(..) 这类小写接收者是普通对象的方法,不算。
// 全大写的常量也会被当成类(见开头已知误报):宁可多报,漏报的后果是白屏
const STATIC_FACTORIES = new Set(['from', 'of']);
const CLASS_NAME = /^[A-Z]/;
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

// 剥掉只包一层、不改变值的节点
const unwrap = (node) => {
  let inner = node;
  while (inner && TRANSPARENT.has(inner.type)) inner = inner.expression;
  return inner;
};

// Object.freeze(x) 这类原样返回参数的调用:返回被包住的参数 x;别的调用、不是调用的节点返回 null
const passThroughArgument = (node) => {
  if (node.type !== 'CallExpression') return null;
  const member = unwrap(node.callee);
  if (member.type !== 'MemberExpression' || member.object.type !== 'Identifier' || member.object.name !== 'Object') return null;
  return OBJECT_PASS_THROUGH.has(propertyName(member)) ? node.arguments[0] ?? null : null;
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

    // 把钩子的参数解析成要查的函数:行内函数、useCallback(fn, deps)、同一文件里声明的函数或函数常量(外面的类型断言先剥掉)
    const resolveFunction = (arg, depth = 0) => {
      const node = unwrap(arg);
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

    // 下面的判断都在「一层」里进行:fn 是正在看的函数;call 是调用它的那个表达式(选择器由钩子调用,为 null);
    // caller 是调用处所在的那一层,实参在那一层判断;passed 只在选择器那一层有,是钩子调用它时传入的参数个数。

    // 同一文件里声明的辅助函数:按这一处调用看它会返回什么,参数取这次调用的实参(见 paramMakesNewRef);递归靠深度上限停下
    const helperMakesNewRef = (helper, call, caller, depth) => {
      const frame = { fn: helper, call, caller };
      return returnedExpressions(helper).some((expression) => makesNewRef(expression, frame, depth + 1));
    };

    const callMakesNewRef = (call, frame, depth) => {
      const wrapped = passThroughArgument(call);
      if (wrapped) return makesNewRef(wrapped, frame, depth + 1);
      const callee = unwrap(call.callee);
      if (callee.type === 'Identifier') {
        if (NEW_REF_CALLS.has(callee.name)) return true;
        const helper = resolveFunction(callee, depth);
        return Boolean(helper) && helperMakesNewRef(helper, call, frame, depth);
      }
      if (callee.type !== 'MemberExpression') return false;
      const name = propertyName(callee);
      if (!name) return false;
      if (callee.object.type === 'Identifier') {
        const receiver = callee.object.name;
        if (Object.hasOwn(NEW_REF_STATIC, receiver)) return NEW_REF_STATIC[receiver].has(name);
        if (STATIC_FACTORIES.has(name) && CLASS_NAME.test(receiver)) return true;
      }
      // reduce 返回累加器:初值是新数组 / 新对象时每次都是新引用;初值是数字、字符串时是原始值
      if (name === 'reduce' || name === 'reduceRight') return makesNewRef(call.arguments[1], frame, depth + 1);
      return NEW_REF_METHODS.has(name);
    };

    // 实参一定有值(不是 undefined):见 DEFINED_TYPES;Object.freeze(x) 这类调用,x 一定有值时;const 声明、初值属于这几类
    // 的名字。其余(参数、状态字段、别的调用结果、导入的名字、let 变量、解构出的常量等)都算可能是 undefined
    const alwaysDefined = (node, depth) => {
      const inner = unwrap(node);
      if (!inner || depth > MAX_DEPTH) return false;
      if (DEFINED_TYPES.has(inner.type)) return true;
      const wrapped = passThroughArgument(inner);
      if (wrapped) return alwaysDefined(wrapped, depth + 1);
      if (inner.type !== 'Identifier') return false;
      const def = findVariable(inner)?.defs[0];
      return def?.type === 'Variable' && def.parent?.kind === 'const' && def.node.id === def.name
        && alwaysDefined(def.node.init, depth + 1);
    };

    // 参数表里直接声明 name 的那一项(x、x = 默认值、...x);解构里的名字返回 null,按普通局部变量看
    const topLevelParam = (fn, name) => fn.params.find((p) => p === name
      || (p.type === 'AssignmentPattern' && p.left === name) || (p.type === 'RestElement' && p.argument === name)) ?? null;

    // 参数的值。剩余参数每次调用都是新数组;TypeScript 的 this 参数不占实参的位置。选择器由钩子调用:钩子传入的状态是已有
    // 数据、一定有值,不算,默认值也不会生效;钩子没传到的参数(use…Store 选择器的第二个起,useSyncExternalStore 快照函数的
    // 全部)看默认值。辅助函数的参数取这次调用的实参,在调用处那一层判断;没传实参、实参之前有展开(对不上位置),或实参可能
    // 是 undefined 时,默认值也看。
    const paramMakesNewRef = (param, frame, depth) => {
      if (param.type === 'RestElement') return true;
      const { fn, call, caller } = frame;
      const usesDefault = () => param.type === 'AssignmentPattern' && makesNewRef(param.right, frame, depth + 1);
      const thisParam = fn.params[0]?.type === 'Identifier' && fn.params[0].name === 'this' ? 1 : 0;
      const index = fn.params.indexOf(param) - thisParam;
      if (!call) return index >= frame.passed && usesDefault();
      const spread = call.arguments.findIndex((a) => a.type === 'SpreadElement');
      if (spread !== -1 && spread <= index) return usesDefault();
      const arg = call.arguments[index];
      if (!arg) return usesDefault();
      return makesNewRef(arg, caller, depth + 1) || (!alwaysDefined(arg, depth + 1) && usesDefault());
    };

    // 函数内部的局部变量与参数:看声明时的初值、默认值(含解构里的,取不到值时每次新建),以及之后每一次直接赋值
    // (=、||=、&&=、??=;+= 这类得到原始值,不算)。解构出来的值与循环变量取的是已有数据,不算,但解构里写的默认值照样看。
    // 直接写在参数表里的参数先按这次调用判断(paramMakesNewRef)。变量声明在外层函数里时(如选择器里的局部函数用到选择器的
    // 局部变量),沿调用处一层层往外找到声明它的那一层,在那一层判断;哪一层都不包含的(如模块级的 EMPTY、组件的 props)
    // 在一次渲染里是同一个引用,不算。不看执行顺序(见开头已知误报)
    const localMakesNewRef = (identifier, frame, depth) => {
      const variable = findVariable(identifier);
      const def = variable?.defs[0];
      if (!def || (def.type !== 'Variable' && def.type !== 'Parameter')) return false;
      let owner = frame;
      while (owner && (def.node.range[0] < owner.fn.range[0] || def.node.range[1] > owner.fn.range[1])) owner = owner.caller;
      if (!owner) return false;
      const param = topLevelParam(owner.fn, def.name);
      if (param && paramMakesNewRef(param, owner, depth)) return true;
      return variable.references.some((ref) => {
        const { parent } = ref.identifier;
        if (parent.type === 'VariableDeclarator' && parent.id === ref.identifier) return makesNewRef(parent.init, owner, depth + 1);
        // 参数表里直接写的默认值已由 paramMakesNewRef 按这次调用判断
        if (parent.type === 'AssignmentPattern' && parent.left === ref.identifier && parent !== param) {
          return makesNewRef(parent.right, owner, depth + 1);
        }
        if (parent.type === 'AssignmentExpression' && parent.left === ref.identifier) {
          return ASSIGN_OPERATORS.has(parent.operator) && makesNewRef(parent.right, owner, depth + 1);
        }
        return false;
      });
    };

    const makesNewRef = (node, frame, depth) => {
      if (!node || depth > MAX_DEPTH) return false;
      if (TRANSPARENT.has(node.type)) return makesNewRef(node.expression, frame, depth + 1);
      switch (node.type) {
        case 'LogicalExpression':
          return makesNewRef(node.left, frame, depth + 1) || makesNewRef(node.right, frame, depth + 1);
        case 'ConditionalExpression':
          return makesNewRef(node.consequent, frame, depth + 1) || makesNewRef(node.alternate, frame, depth + 1);
        case 'SequenceExpression':
          return makesNewRef(node.expressions[node.expressions.length - 1], frame, depth + 1);
        case 'AssignmentExpression':
          return ASSIGN_OPERATORS.has(node.operator) && makesNewRef(node.right, frame, depth + 1);
        case 'CallExpression':
          return callMakesNewRef(node, frame, depth);
        case 'Identifier':
          return localMakesNewRef(node, frame, depth);
        default:
          return NEW_VALUE_TYPES.has(node.type);
      }
    };

    return {
      CallExpression(node) {
        // 钩子本身带的类型断言(如 (useStore as T)(..)、useStore!(..))先剥掉
        const callee = unwrap(node.callee);
        if (callee.type !== 'Identifier' || !HOOK.test(callee.name)) return;
        // useSyncExternalStore 的第 1 个参数是订阅函数,返回退订函数,不是快照
        const args = callee.name === 'useSyncExternalStore' ? node.arguments.slice(1) : node.arguments;
        // use…Store 调用选择器时只传状态一个参数;useSyncExternalStore 调用快照函数时不带参数
        const passed = callee.name === 'useSyncExternalStore' ? 0 : 1;
        for (const arg of args) {
          const fn = resolveFunction(arg);
          if (!fn || checked.has(fn)) continue;
          checked.add(fn);
          const frame = { fn, call: null, caller: null, passed };
          for (const expression of returnedExpressions(fn)) {
            if (makesNewRef(expression, frame, 0)) context.report({ node: expression, messageId: 'newRef' });
          }
        }
      },
    };
  },
};
