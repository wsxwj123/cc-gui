// 模型的"原生上下文窗口"判定(纯函数,从 App.jsx 抽出供单测):上下文徽章分母的
// 本地兜底表。完整优先级见 App.jsx SessionDetail:显式 [1m] > 后端 resolvedWindow >
// /context 实测 > 本函数。
// ⚠️ 本表只是兜底:第三方 provider 下由服务端 chat.js 的 MODEL_WINDOW_RULES 说了算
// (resolveDisplayWindow 走那张表,官方 OAuth 时才返回 null 落到本函数)。两表口径【不完全
// 一致】且不必强求一致:本表对未知模型默认 1M、服务端未命中返 null,策略本就不同(差分过
// 64 个模型名,minimax-k3、deepseek-v3.2、k3-256k 等仍有差)。真正要求是:改动某个模型族的
// 窗口时两边一起看,别只改一处 —— 历史上就是各自漂移出的事故(服务端 k3=262144 /
// 客户端 deepseek=200000,均已被实测证伪)。
// 策略(用户要求):**默认按 1M 估算**,已知小于 1M 的模型显式回落到真实窗口。
// 优先级:① [1m] 后缀 / 名字里的 -Nm 标注 → N×1M;② -Nk 标注(moonshot-v1-128k)→ N×1K;
// ③ 已知具体系列(GLM=200K、Kimi K2.x=256K、DeepSeek 旧系=128K、GPT-5/mini/nano=400K 等)
//    → 其真实窗口,按代际拆分(旧表把 deepseek/mimo 一律记 200K,已被历史实测打穿);
// ④ 其余(gemini/minimax/grok-4 及未知第三方)→ 默认 1M。默认 1M 只是初始估算,
// /context 实测(优先级更高)或显式 [1m] 会进一步校正,不会因估大而误判(有超窗提示与 sane-ceiling)。
// 低危#3:第三方裸别名判定。第三方 provider 下发 `sonnet`/`opus`/`haiku`(或
// `claude-` 前缀)这类无版本号、无窗口标注的裸别名时,nativeContextWindow 只能落
// 默认分母(opus/sonnet=1M),但真实窗口由中转服务商映射的后端模型决定、本地无从
// 得知。徽章据此追加一句"实际窗口以服务商为准"(不新造手填窗口机制,提示为主;
// 用户可在弹层点 /context 让上游实测校正)。仅裸别名命中 —— 带版本号(sonnet-5)、
// 带窗口标注(-128k/[1m])的都有确定分母,不提示。
export function isBareClaudeAlias(model) {
  return /^(claude-)?(opus|sonnet|haiku)$/.test((model || '').toLowerCase().trim());
}

// R8-6:从 result.modelUsage 提取 CLI 自报的上下文窗口(徽章分母 B 方案)。
// 语义依据(spike-a 实测,CLI 2.1.227):result.modelUsage = { "<完整模型id>":
// { inputTokens, ..., contextWindow, maxOutputTokens, canonicalModel, provider } },
// contextWindow 是 CLI 自认口径(压缩执行按它算)= 分母最权威来源。
// 匹配策略保守(风险清单:别名/多模型 entry 匹配错分母):
//   exact 命中 modelId → 取;exact 未命中且仅一个 entry → 用之(单模型回合的常态);
//   多 entry 且无 exact(如子代理用了不同模型)→ 不取,保持现状。
// contextWindow 非有限正数 → 丢弃。返回 { window, matchedModel } | null。
// ⚠️ 红线(memory context-badge-usage-source):本函数只读 contextWindow 静态字段,
// modelUsage 里的 *Tokens 是整轮累积口径,绝不能拿去当"当前占用"。
export function pickCliContextWindow(modelUsage, modelId) {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return null;
  const valid = (e) => !!e && Number.isFinite(e.contextWindow) && e.contextWindow > 0;
  if (modelId && valid(modelUsage[modelId])) {
    return { window: modelUsage[modelId].contextWindow, matchedModel: modelId };
  }
  const keys = Object.keys(modelUsage);
  if (keys.length === 1 && valid(modelUsage[keys[0]])) {
    return { window: modelUsage[keys[0]].contextWindow, matchedModel: keys[0] };
  }
  return null;
}

// R33:从 result.modelUsage 提取【整轮累计】的回合用量(消耗口径)—— 轮末气泡的
// 输入/输出/缓存/成本与「整轮命中率」按它显示。挑选 entry 的策略与
// pickCliContextWindow 同源(exact > 单 entry > 不取),直接复用它,不重复实现。
// 语义依据(R33 用户实测,CLI 2.1.227):一轮 2 次底层 API 调用时,顶层 result.usage
// 只是【最后一次调用】(实测 input 2771/cache_read 56704/output 99),modelUsage 里
// 按模型聚合的才是整轮(inputTokens 3018/cacheReadInputTokens 57216/outputTokens 339)
// —— 拿 result.usage 当回合口径 = 用户实报「花费/命中率只算到最后一次调用」。
// entry 字段是 CLI 的 camelCase,归一成 usage 的 snake_case(展示/计价消费方口径)。
// 防错:至少一个 token 字段为有限正数才采;全缺/全 0/非数 → null,调用方回落旧值。
// ⚠️ 红线(memory context-badge-usage-source):整轮累计口径只准进【回合展示/成本】,
// 绝不能写进上下文徽章的「当前占用」(分子只来自 message_start/message_delta)。
export function pickCliTurnUsage(modelUsage, modelId) {
  const hit = pickCliContextWindow(modelUsage, modelId);
  if (!hit) return null;
  const e = modelUsage[hit.matchedModel];
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const usage = {
    input_tokens: num(e.inputTokens),
    output_tokens: num(e.outputTokens),
    cache_read_input_tokens: num(e.cacheReadInputTokens),
    cache_creation_input_tokens: num(e.cacheCreationInputTokens),
  };
  const total = usage.input_tokens + usage.output_tokens
    + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  if (total <= 0) return null;
  return { usage, matchedModel: hit.matchedModel };
}

// R33:result 事件 → 回合 usage(整轮累计口径)的最终裁决。modelUsage 挑得中就用四个
// token 字段覆盖 event.usage(其余字段如 ccgui_usage 原样保留);挑不中/缺失回落
// event.usage(旧行为)。两者都没有 → null(回合无用量,调用方按现状处理)。
export function resolveTurnUsage(eventUsage, modelUsage, modelId) {
  const picked = pickCliTurnUsage(modelUsage, modelId);
  if (!picked) return eventUsage || null;
  return { ...eventUsage, ...picked.usage };
}

// r103:徽章分母的来源优先级(纯函数,单测 check-r103-dev-badge-window.mjs)。
// 事故(用户实报):第三方 provider 表单手填 1M,第一轮结束后徽章分母变回 200K ——
// R8-6 拿 result.modelUsage[*].contextWindow 无条件覆盖了手填值,而 CLI 对它不认识的
// 第三方模型名【恒报 200,000】。同一时刻 GUI 已经用 CLAUDE_CODE_MAX_CONTEXT_TOKENS 把
// CLI 的真实窗口认知/压缩线抬到 1M(server chat.js resolveCompactWindowSettings),
// 所以旧口径下【显示的分母与 CLI 实际压缩行为相反】。
// 正确方向:GUI 侧有窗口来源(压缩联动下发值 / provider 手填 / 实抓 / 规则表)时以它为准,
// CLI 自报只在 GUI 完全没有来源时(官方模型、或第三方无手填无规则)才当分母 —— 官方模型
// 上 GUI 恒无来源,行为与改前一致,无回归。
// 返回 { window, source },source ∈ '1m' | 'linked' | 'provider' | 'cli' | null。
// null = 无任何来源,调用方自行落 /context 实测缓存 / nativeContextWindow 兜底。
// 入参非对象(null/undefined/数字/字符串)按"全缺"处理返回 { window: null, source: null },
// 不抛错 —— 调用点在流事件回调里,抛一次就吞掉整条 result 处理。
export function resolveBadgeWindow(opts) {
  const { cliWindow, linkedWindow, linkedSource, providerWindow, model } =
    (opts && typeof opts === 'object') ? opts : {};
  const pos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  if (/\[1m\]/i.test(model || '')) return { window: 1_000_000, source: '1m' };
  const linked = pos(linkedWindow);
  const cli = pos(cliWindow);
  if (linked) {
    // linkedSource==='explicit' = 用户在设置页/env 里显式选了自动压缩窗口。此时
    // 压缩联动【整个让位】(server resolveCompactWindowSettings 返 null),GUI 不再下发
    // CLAUDE_CODE_MAX_CONTEXT_TOKENS,CLI 仍按它自己认的模型窗口算 →
    // 有效窗口 = min(显式值, CLI 自认窗口)。官方模型上选 500K 实际只有 200K,分母必须
    // 显示 200K,否则又是"显示与 CLI 实际压缩行为相反"。
    // 'linked'(GUI 按 provider 窗口联动)【不走 min】:那个 200K 恰恰是被 GUI 下发的
    // MAX_CONTEXT_TOKENS 替掉的 CLI 默认值,拿它去钳就把修好的又钳回去了。
    if (linkedSource === 'explicit') {
      return { window: cli ? Math.min(linked, cli) : linked, source: 'explicit' };
    }
    return { window: linked, source: 'linked' };
  }
  const provider = pos(providerWindow);
  if (provider) return { window: provider, source: 'provider' };
  if (cli) return { window: cli, source: 'cli' };
  return { window: null, source: null };
}

// r113:徽章分母三个写入点(/api/model-window 回写、init 的 system/context_window、
// result 的 modelUsage)的**唯一**仲裁入口。包在 resolveBadgeWindow 外面,不另写优先级。
//
// 为什么要包一层:旧接线里三处各自拼装 meta,init 那处甚至完全绕过纯函数直写显式窗口
// (官方 200K 模型在设置页选 1M → 整回合显示 xx/1M,压缩横幅与 ≥80% 红线一并被压住,
// 回合末有 modelUsage 才钳回去 → 每轮"开头掉到 1/5、结尾跳回",没有 modelUsage 时不自愈);
// 且 meta 只存**仲裁结果**不存**原始输入**,后到的事件无法重算、只能靠 prevMeta.source 反推,
// 反推口径一漏就是"显式值小于 CLI 自报时方向反了"。
//
// 修法:meta 存**原始输入槽位**(linked/linkedSource/linkedOrigin/provider/providerOrigin/cli),
// 每个写入点只发自己知道的那一槽,合并后整体重算 ⇒ 顺序任意、重复送达结果一致(幂等)。
//   patch 缺键或值 undefined = 该槽保持原值;值 null = 显式清空该槽。
// 钳位上界:cli 槽有值用它;没有则在 linkedSource==='explicit' 时注入"CLI 自认"估计 ——
//   Anthropic 家族用 nativeContextWindow(model),其他模型名恒 200K(CLI 对不认识的名字
//   自报恒 200K,r103 实测)。只在 explicit 分支注入,linked/provider/[1m]/纯 CLI 四条路
//   逐字不变。兜底方向是取小:估不准时分母偏小 = 百分比偏大 = 告警更早,绝不压住红线。
// 永不抛(调用点在流事件回调里,抛一次就吞掉整条 result 处理)。
export function reconcileBadgeWindow(prevMeta, patch, model) {
  const prev = (prevMeta && typeof prevMeta === 'object' && !Array.isArray(prevMeta)) ? prevMeta : {};
  const p = (patch && typeof patch === 'object' && !Array.isArray(patch)) ? patch : {};
  const id = typeof model === 'string' ? model : '';
  const pos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  const str = (v) => (typeof v === 'string' && v ? v : null);
  // undefined/缺键 = 不动该槽;null = 清空。归一在合并之后做(脏值一律归 null,不是保留原值)。
  const slot = (name, norm) => norm(p[name] === undefined ? prev[name] : p[name]);
  const linked = slot('linked', pos);
  const linkedSource = slot('linkedSource', str);
  const linkedOrigin = slot('linkedOrigin', str);
  const provider = slot('provider', pos);
  const providerOrigin = slot('providerOrigin', str);
  const cli = slot('cli', pos);
  const cliBelief = /claude|anthropic|opus|sonnet|haiku/i.test(id) ? nativeContextWindow(id) : 200_000;
  // linked 也要非空:脏值被归 null 而 linkedSource 仍留 'explicit' 时,若只看 source
  // 就会把估计值当成"CLI 自报"写进结果。现有三个写入点触不到这个组合,纯防御。
  const clampBase = cli ?? ((linked && linkedSource === 'explicit') ? cliBelief : null);
  const { window, source } = resolveBadgeWindow({
    cliWindow: clampBase, linkedWindow: linked, linkedSource, providerWindow: provider, model: id,
  });
  let origin = null;
  if (source === '1m' || source === 'cli') origin = source;
  else if (source === 'provider') origin = providerOrigin ?? 'provider';
  else if (source === 'explicit' || source === 'linked') origin = linkedOrigin ?? source;
  return { window, source, origin, linked, linkedSource, linkedOrigin, provider, providerOrigin, cli, at: Date.now() };
}

export function nativeContextWindow(model) {
  const id = (model || '').toLowerCase().trim();
  if (/\[1m\]/i.test(id)) return 1_000_000;
  const byM = id.match(/(\d+)m(?![a-z0-9])/);        // 如 -2m / -1m 显式标注,最权威
  if (byM) return parseInt(byM[1], 10) * 1_000_000;
  const byName = id.match(/(\d+)k(?![a-z0-9])/);     // 如 moonshot-v1-128k
  if (byName) return parseInt(byName[1], 10) * 1000;
  // 已知【小于 1M】的模型 → 回落真实窗口(默认改 1M 后必须显式挡下,否则超窗误判/不触发压缩)。
  // Claude 系分代(证据:CLI 2.1.226 二进制模型注册表 + headless 实测):原生 1M(注册表
  // native_1m:true)从 4.7 起 —— fable-5/mythos-5/opus-5/sonnet-5/opus-4.7/opus-4.8;
  // 【4.6 一代(opus-4-6、sonnet-4-6)注册表写的是 window:200000】,只有 supports_1m_beta,
  // 1M 必须靠 [1m] 后缀开(走本函数最上方分支);haiku 全系与更老代(opus≤4.5、sonnet≤4.5、
  // claude-3-x)同为 200K。旧表把 4.6 一代记成 1M 是错的:/context 实测对裸 claude-opus-4-6
  // 报 31k/200k,而本表在实测缺席时(新会话/探测超时)当分母 → 60% 的会话显示 12%,不预警
  // 不压缩,一路撞 CLI 硬阻断线。反向的旧事故(全 claude 系一律 200K → fable-5 爆红
  // 389k/200k)由下面 1M 那两支挡住,两边都不能再漂。
  // (?![\d-]) 两支对称:挡数字续接(sonnet-52)与带日期新代(sonnet-5-20260101)——后者按
  // 保守 200K 现状,由 1M 运行时推断(App.jsx 单次 ctxUsage 超窗证据,6bfc207)自愈。
  if (/claude|anthropic|opus|sonnet|haiku/.test(id)) {
    if (/fable|mythos/.test(id)) return 1_000_000;
    // r150 P4 + r310:5.5 及之后 5.x(opus / sonnet 5.5、5.6、… 及两位小版本 5.10+)与 haiku-5-5 都是原生 1M。
    // 必须单列一支:下面两支的 (?![\d-]) 把 "-5" 后面再跟 "-" 的一律挡掉(本意是挡带日期的新代如 opus-5-20260101),
    // 于是 opus-5-5 / opus-5-6 / sonnet-5-6 落到 200K;haiku 更是整系写死 200K。
    // ([5-9]|[1-9]\d)(?!\d) 匹配 5.5+ 有效小版本并挡住前导零(5-05)与日期后缀(5-20260101);
    // haiku 仅放行 5.5,(?!\d) 挡数字续接(haiku-5-50);带日期的 opus-5-6-20261201 / haiku-5-5-20260901 仍中本支。
    if (/(opus|sonnet)-?5[-.]([5-9]|[1-9]\d)(?!\d)|haiku-?5[-.]5(?!\d)/.test(id)) return 1_000_000;
    if (/opus-?4-?[7-9]|opus-?[5-9](?![\d-])/.test(id)) return 1_000_000;
    if (/sonnet-?4-?[7-9]|sonnet-?[5-9](?![\d-])/.test(id)) return 1_000_000;
    if (/^(opus|sonnet)$/.test(id)) return 1_000_000;   // CLI 别名 = 当前 tier 最新 → 1M
    return 200_000;                                     // haiku ≤4.5 / opus≤4.5 / sonnet≤4.5 / claude-3-x(5.5 一代见上方单列的一支)
  }
  // DeepSeek 按代际拆分(与服务端表同口径)。旧的"deepseek|mimo 一律 200K"被实测证伪:
  // deepseek-v4-flash 历史最大 prompt 680,100 早已打穿 200K。
  if (/deepseek/.test(id)) return /deepseek-?v4|deepseek.*-(flash|pro)\b/.test(id) ? 1_048_576 : 131_072;
  if (/mimo/.test(id)) return /mimo-?v?2\.5|mimo-?v?([3-9]|[1-9]\d(?!\d))/.test(id) ? 1_000_000 : 200_000; // MiMo v2.5+ 官方 1M(两位分支兜住 mimo-v10;(?!\d) 挡住 mimo-20260115 这类裸日期后缀被当版本号);更老代无官方规格,保守 200K
  // 'k3' 打头是 Kimi Code 套餐别名(不含 kimi/moonshot 字样所以上面正则漏网)。
  // 前缀判据:必须 ^k3 后接 . 或 - 或结束,minimax-k3(非开头)、k30(数字续接)都不误伤。
  // k3[1m] / k3-1m 走上方 [1m]、-Nm 分支返回 1M;k3-256k 走上方 -Nk 分支返回 256,000。
  if (/kimi-?k3|^k3([.-]|$)/.test(id)) return 1_048_576;                     // Kimi K3 全系官方 1M(旧值 262,144 被 319,687 实测证伪)
  if (/kimi|moonshot/.test(id)) return 262_144;                              // Kimi K2.x / for-coding 原生 256K
  if (/glm|zhipu|chatglm/.test(id)) return 200_000;                          // GLM 实测 200K
  if (/grok-?3|grok-?2/.test(id)) return 131_072;                            // Grok-3 128K(Grok-4 走下方默认 1M)
  if (/gpt-4o|gpt-4-turbo|llama|mistral|mixtral|command-r/.test(id)) return 131_072; // 主流 128K 档
  if (/gpt-?5\.([4-9]|[1-9]\d(?!\d))/.test(id)) return 1_050_000;             // GPT-5.4 起全系 1.05M(sol/terra/luna 同窗口;两位分支兜住 gpt-5.10,首位排除 0 免得 gpt-5.05 误进本档)
  if (/gpt-?5/.test(id)) return 400_000;                                      // GPT-5 / mini / nano 400K
  // 其余(gemini / gpt-4.1 全系〔mini/nano 也是 1M〕/ minimax / grok-4 / 未知第三方)→ 默认 1M。
  return 1_000_000;
}
