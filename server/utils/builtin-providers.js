// 内置 provider 模板库 —— 产品唯一 preset registry。选模板自动填好 name/type/baseURL,
// 用户只需填 API key,再点「获取模型」拉取该 provider 当前的模型列表(或手填)。
//
// 为什么住在 server/ 而不是 client/src:安装包只带 server + client/dist(见
// src-tauri/tauri.conf.json 的 bundle.resources),server/services/pricing-* 要按本表
// 枚举预设全集 —— 反向 import client/src 会让打包版后端启动即 ERR_MODULE_NOT_FOUND。
// 前端经 client/src/utils/builtinProviders.js 转发引用,同一份数据,不许各留一份。
//
// 不再内置 models 清单:provider 的模型会随时更新,写死的模型名很快过期、还会误导
// (如 deepseek 的 anthropic 端点实际按 claude-* 名映射,但具体可用 id 由上游决定)。
// 模型一律由「获取模型」实时拉取或用户手填。价格表见 client/src/utils/pricing.js。

// 上下文窗口与自动压缩联动:不再在模板里写死窗口值(死数据必然过时,如 deepseek v4
// 发布后 128K 旧值立刻错)。窗口解析全部在 server/routes/chat.js 的 resolveModelWindow:
// [1m] 后缀 > 获取模型时实抓的 per-模型窗口(kimi/openrouter 等 API 返回)> Provider
// 表单手填 contextWindow > 按模型名的内置规则表(deepseek-v4→1M 等,新模型加一行)。
// 手填排在规则表之前:规则表是"按模型名猜这就是官方那个模型",中转站用官方模型名
// 转售却给更小的窗口时这个赌注不成立,必须让用户明示的值赢(否则规则表报大 → 永不
// 主动压缩 → 直接撞上游 context overflow)。
// 模板【不填】contextWindow:内置 provider 的窗口由规则表负责,模板一旦预填死数据,
// 用户没主动填过也会被当成"用户明示"而压掉规则表。此优先级还记在
// server/routes/chat.js resolveModelWindow 与 SettingsPanel 的说明文案里,改一处要三处同步。
export const BUILTIN_PROVIDERS = [
  // ─── OpenAI 兼容(走内置 openai-proxy 转 anthropic 协议给 claude CLI) ───
  {
    id: 'deepseek-official',
    name: 'DeepSeek 官方',
    type: 'openai',
    baseURL: 'https://api.deepseek.com',
    note: 'OpenAI 兼容 API。模型用「获取模型」拉取。',
    docs: 'https://api-docs.deepseek.com/quick_start/pricing',
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    type: 'openai',
    baseURL: 'https://api.openai.com/v1',
    note: '官方 API。需 OpenAI API key(sk- 开头)。',
    docs: 'https://platform.openai.com/docs/pricing',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    type: 'openai',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    note: 'Google AI Studio API key。OpenAI 兼容 endpoint。',
    docs: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    id: 'gemini-native',
    name: 'Google Gemini（原生协议）',
    type: 'gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    note: 'Google Gemini 原生对话协议（经内置代理 8790 双向翻译），支持思考配置、thoughtSignature 保真、多模态与原生工具 Schema。',
    docs: 'https://ai.google.dev/gemini-api/docs/pricing',
  },
  {
    id: 'moonshot',
    name: 'Moonshot Kimi',
    type: 'openai',
    baseURL: 'https://api.moonshot.cn/v1',
    note: 'Moonshot 开放平台 API key。OpenAI 兼容。',
    docs: 'https://platform.moonshot.cn/docs/pricing/chat',
  },
  {
    id: 'xai-grok',
    name: 'xAI Grok',
    type: 'openai',
    baseURL: 'https://api.x.ai/v1',
    note: 'OpenAI 兼容。',
    docs: 'https://docs.x.ai/docs/models',
  },
  {
    id: 'zhipu-glm',
    name: '智谱 GLM',
    type: 'openai',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    note: 'OpenAI 兼容。',
    docs: 'https://open.bigmodel.cn/pricing',
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    type: 'openai',
    baseURL: 'https://api.minimaxi.com/v1',
    note: '国内开放平台 OpenAI 兼容端点(官方文档已不再使用旧域名 api.minimax.chat)。国际站为 https://api.minimax.io/v1,key 与国内不通用。模型如 MiniMax-M3/M2.7。Anthropic 端点见下。',
    docs: 'https://platform.minimaxi.com/docs/api-reference/text-openai-api',
  },
  {
    id: 'qwen-dashscope',
    name: '通义千问 Qwen(百炼)',
    type: 'openai',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    note: '阿里云百炼 DashScope，OpenAI 兼容。模型如 qwen-max/qwen-plus/qwen-turbo，用「获取模型」拉取。',
    docs: 'https://bailian.console.aliyun.com/',
  },
  {
    id: 'doubao-volc',
    name: '豆包 Doubao(火山方舟)',
    type: 'openai',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    note: 'OpenAI 兼容。注意：模型 id 需带版本后缀(如 doubao-seed-2-0-pro-260215)，或在火山控制台创建 Endpoint(ep-xxx)后用 ep-id 调用。',
    docs: 'https://console.volcengine.com',
  },
  {
    id: 'ernie-qianfan',
    name: '百度文心 ERNIE(千帆)',
    type: 'openai',
    baseURL: 'https://qianfan.baidubce.com/v2',
    note: '百度智能云千帆 ModelBuilder V2，OpenAI 兼容。模型如 ernie-4.0-turbo-8k。',
    docs: 'https://console.bce.baidu.com/iam/#/iam/apikey/list',
  },
  {
    id: 'hunyuan',
    name: '腾讯混元 Hunyuan',
    type: 'openai',
    baseURL: 'https://api.hunyuan.cloud.tencent.com/v1',
    note: 'OpenAI 兼容。模型如 hunyuan-turbos-latest/hunyuan-t1-latest。',
    docs: 'https://console.cloud.tencent.com/hunyuan',
  },
  {
    id: 'stepfun',
    name: '阶跃 StepFun',
    type: 'openai',
    baseURL: 'https://api.stepfun.com/v1',
    note: 'OpenAI 兼容。模型如 step-3.5-flash/step-3.7-flash。该厂也有 Anthropic 端点(见下)。',
    docs: 'https://platform.stepfun.com/interface-key',
  },
  {
    id: 'mimo-tokenplan',
    name: '小米 MiMo(Token Plan 套餐)',
    type: 'openai',
    baseURL: 'https://token-plan-cn.xiaomimimo.com/v1',
    note: '套餐制专用端点(与按量付费 api.xiaomimimo.com 不同 host)。需 Token Plan 专用 key(tp- 开头)。模型如 mimo-v2.5-pro/mimo-v2.5(1M 上下文)。',
    docs: 'https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call',
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code(会员套餐)',
    type: 'openai',
    baseURL: 'https://api.kimi.com/coding/v1',
    note: 'Kimi 会员 Kimi Code 权益端点(与按量付费开放平台 api.moonshot.cn 不同 host,后者见「Moonshot Kimi」)。key 在 Kimi Code 控制台创建。模型按档位开放:Andante→kimi-for-coding;Moderato→k3(262k 上下文);k3[1m](1M 上下文)与 kimi-for-coding-highspeed 需 Allegretto 及以上。官方文档主推 Anthropic 端点(见下),此为同 host 的 OpenAI 兼容路径。',
    docs: 'https://www.kimi.com/code/docs/third-party-tools/other-coding-agents.html',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow(聚合)',
    type: 'openai',
    baseURL: 'https://api.siliconflow.cn/v1',
    note: 'OpenAI 兼容聚合平台。模型 id 带组织前缀，如 deepseek-ai/DeepSeek-V3.2、zai-org/GLM-4.6、Qwen/Qwen3.5-397B-A17B;高配档再加 Pro/ 前缀(如 Pro/zai-org/GLM-5、Pro/zai-org/GLM-4.7)。',
    docs: 'https://cloud.siliconflow.cn/',
  },
  {
    id: 'groq',
    name: 'Groq',
    type: 'openai',
    baseURL: 'https://api.groq.com/openai/v1',
    note: 'Groq LPU 高速推理平台,OpenAI 兼容。托管 Llama/Qwen/Kimi 等开源模型。',
    docs: 'https://console.groq.com/docs/openai',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    type: 'openai',
    baseURL: 'https://api.mistral.ai/v1',
    note: 'Mistral La Plateforme,chat completions 为 OpenAI 兼容格式。模型如 mistral-large/codestral。',
    docs: 'https://docs.mistral.ai/api/',
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    type: 'openai',
    baseURL: 'https://api.perplexity.ai',
    note: '联网搜索问答模型(sonar 系列),chat/completions 为 OpenAI 兼容。官方现主推 Agent API,此兼容端点已标记为旧接口。',
    docs: 'https://docs.perplexity.ai/',
  },
  {
    id: 'together',
    name: 'Together AI',
    type: 'openai',
    baseURL: 'https://api.together.ai/v1',
    note: '开源模型托管平台,OpenAI 兼容。旧域名 api.together.xyz 仍可用。',
    docs: 'https://docs.together.ai/docs/openai-api-compatibility',
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    type: 'openai',
    baseURL: 'https://api.fireworks.ai/inference/v1',
    note: '开源模型托管平台,OpenAI 兼容。模型 id 带账户前缀,如 accounts/fireworks/models/deepseek-v3p2。该厂也有 Anthropic 端点(见下)。',
    docs: 'https://docs.fireworks.ai/tools-sdks/openai-compatibility',
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    type: 'openai',
    baseURL: 'https://api.cerebras.ai/v1',
    note: 'Cerebras 晶圆级芯片高速推理,OpenAI 兼容。托管 Llama/Qwen/gpt-oss 等开源模型。',
    docs: 'https://inference-docs.cerebras.ai/introduction',
  },
  {
    id: 'hyperbolic',
    name: 'Hyperbolic',
    type: 'openai',
    baseURL: 'https://api.hyperbolic.xyz/v1',
    note: '开源模型推理平台,OpenAI 兼容。',
    docs: 'https://docs.hyperbolic.xyz/docs/inference-api',
  },
  {
    id: 'zai-intl',
    name: 'Z.ai 智谱国际站',
    type: 'openai',
    baseURL: 'https://api.z.ai/api/paas/v4',
    note: '智谱国际站按量付费端点(账号/key 与国内 open.bigmodel.cn 不通用,USD 计价)。模型如 glm-5.2。Coding Plan 套餐端点见「Z.ai Coding Plan」。',
    docs: 'https://docs.z.ai/guides/overview/pricing',
  },
  {
    id: 'zai-coding',
    name: 'Z.ai Coding Plan(套餐)',
    type: 'openai',
    baseURL: 'https://api.z.ai/api/coding/paas/v4',
    note: '智谱国际站 GLM Coding Plan 套餐专用 OpenAI 兼容端点,需套餐 key,仅限 Coding 场景。Anthropic 端点见下。',
    docs: 'https://docs.z.ai/devpack/quick-start',
  },
  {
    id: 'glm-coding',
    name: '智谱 GLM Coding Plan(套餐)',
    type: 'openai',
    baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
    note: '国内 GLM Coding Plan 套餐专用 OpenAI 兼容端点,需套餐 key,仅限 Coding 场景(与通用按量端点 /api/paas/v4 不通用)。Anthropic 端点即「智谱 GLM(Anthropic 协议)」条目。',
    docs: 'https://docs.bigmodel.cn/cn/coding-plan/quick-start',
  },
  {
    id: 'poe',
    name: 'Poe(订阅积分)',
    type: 'openai',
    baseURL: 'https://api.poe.com/v1',
    note: 'Poe 的 OpenAI 兼容端点,用订阅积分计费,可调用平台上各家模型。key 在 poe.com/api/keys 创建。',
    docs: 'https://creator.poe.com/docs/external-applications/openai-compatible-api',
  },
  {
    id: '302ai',
    name: '302.AI(聚合)',
    type: 'openai',
    baseURL: 'https://api.302.ai/v1',
    note: '按量付费聚合平台,OpenAI 兼容。该平台也有 Anthropic 端点(见下)。',
    docs: 'https://doc.302.ai/',
  },
  {
    id: 'aihubmix',
    name: 'AiHubMix(聚合)',
    type: 'openai',
    baseURL: 'https://aihubmix.com/v1',
    note: 'OpenAI 兼容聚合平台。该平台也有 Anthropic 端点(见下)。',
    docs: 'https://docs.aihubmix.com/',
  },
  // r122(用户 2026-09-21 要求补 Gemini 相关中转站):两家第三方中转,非官方,key 自备。
  {
    id: 'dmxapi',
    name: 'DMXAPI(中转)',
    type: 'openai',
    baseURL: 'https://www.dmxapi.cn/v1',
    note: '第三方中转站,非官方,需自备该平台的 API key,OpenAI 兼容。国际站为 https://www.dmxapi.com/v1(key 与国内站不通用);其文档提醒部分客户端只填域名不带 /v1。模型用「获取模型」拉取。',
    docs: 'https://doc.dmxapi.cn/',
  },
  {
    id: 'yunwu',
    name: '云雾(中转)',
    type: 'openai',
    baseURL: 'https://yunwu.ai/v1',
    note: '第三方中转站,非官方,需自备该平台的 API key,OpenAI 兼容。模型用「获取模型」拉取。',
    docs: 'https://yunwu.ai/',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    type: 'openai',
    baseURL: 'https://openrouter.ai/api/v1',
    note: 'OpenRouter 聚合平台的 OpenAI 兼容端点。模型 ID 需带 provider 前缀(anthropic/、google/ 等)。Anthropic 协议条目见下。',
    docs: 'https://openrouter.ai/docs/quickstart',
  },
  // ─── 本地模型一键预设（OpenAI 兼容，走本机回环默认端口） ───
  {
    id: 'ollama-local',
    name: 'Ollama（本机）',
    type: 'openai',
    baseURL: 'http://127.0.0.1:11434/v1',
    note: 'Ollama 本机默认端口。免 API Key（可填任意占位串），经内置代理自动走原生 /api/chat 透传 num_ctx；模型用「获取模型」拉取。',
    docs: 'https://ollama.com/docs',
  },
  {
    id: 'lmstudio-local',
    name: 'LM Studio（本机）',
    type: 'openai',
    baseURL: 'http://127.0.0.1:1234/v1',
    note: 'LM Studio 本机默认端口，OpenAI 兼容。免 API Key（可填任意占位串），请先在 LM Studio 中启动 Local Server 后使用。',
    docs: 'https://lmstudio.ai/docs/developer/openai-compat',
  },
  // ─── 国内 Token Plan / Coding Plan 套餐与按量/国际站/海外补缺（OpenAI 兼容） ───
  {
    id: 'minimax-tokenplan',
    name: 'MiniMax Token Plan（套餐）',
    type: 'openai',
    baseURL: 'https://api.minimax.cn/v1',
    note: 'MiniMax 国内 Token Plan 套餐专用 OpenAI 兼容端点，需套餐专用 API Key。Anthropic 协议端点见下。',
    docs: 'https://platform.minimaxi.com/docs/coding-plan/intro',
  },
  {
    id: 'volc-coding',
    name: '豆包火山方舟 Coding Plan（套餐）',
    type: 'openai',
    baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    note: '火山方舟 Coding Plan 套餐专用 OpenAI 兼容端点，需套餐专用 API Key（与通用按量端点 /api/v3 不同）。Anthropic 协议端点见下。',
    docs: 'https://www.volcengine.com/docs/82379/1925114',
  },
  {
    id: 'tencent-tokenhub-coding',
    name: '腾讯云 TokenHub Coding Plan（套餐）',
    type: 'openai',
    baseURL: 'https://api.lkeap.cloud.tencent.com/coding/v3',
    note: '腾讯云 TokenHub Coding Plan 套餐专用 OpenAI 兼容端点，需套餐专用 API Key。Anthropic 协议端点见下。',
    docs: 'https://cloud.tencent.com/document/product/1772/128947',
  },
  {
    id: 'qianfan-coding',
    name: '百度千帆 Coding Plan（套餐）',
    type: 'openai',
    baseURL: 'https://qianfan.baidubce.com/v2/coding',
    note: '百度智能云千帆 Coding Plan 套餐专用 OpenAI 兼容端点，需套餐专用 API Key。Anthropic 协议端点见下。',
    docs: 'https://cloud.baidu.com/doc/qianfan/s/wmm334890',
  },
  {
    id: 'qianfan-tokenplan',
    name: '百度千帆 Token Plan 个人版（套餐）',
    type: 'openai',
    baseURL: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
    note: '百度智能云千帆 Token Plan 个人版套餐专用 OpenAI 兼容端点，需套餐专用 API Key。Anthropic 协议端点见下。',
    docs: 'https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya',
  },
  {
    id: 'mimo-payg',
    name: '小米 MiMo（按量）',
    type: 'openai',
    baseURL: 'https://api.xiaomimimo.com/v1',
    note: '小米 MiMo 按量付费 OpenAI 兼容端点（与 Token Plan 套餐端点 token-plan-cn.xiaomimimo.com 不同 host）。Anthropic 协议端点见下。',
    docs: 'https://platform.xiaomimimo.com/',
  },
  {
    id: 'moonshot-intl',
    name: 'Moonshot Kimi 国际站',
    type: 'openai',
    baseURL: 'https://api.moonshot.ai/v1',
    note: 'Moonshot Kimi 国际站 OpenAI 兼容端点（USD 计价，API Key 与国内站 api.moonshot.cn 不通用）。Anthropic 协议端点见下。',
    docs: 'https://platform.moonshot.ai/docs/pricing/chat',
  },
  {
    id: 'minimax-intl',
    name: 'MiniMax 国际站',
    type: 'openai',
    baseURL: 'https://api.minimax.io/v1',
    note: 'MiniMax 国际站 OpenAI 兼容端点（USD 计价，API Key 与国内站 api.minimaxi.com / api.minimax.cn 不通用）。Anthropic 协议端点见下。',
    docs: 'https://platform.minimax.io/docs/api-reference/text-openai-api',
  },
  {
    id: 'deepinfra',
    name: 'DeepInfra',
    type: 'openai',
    baseURL: 'https://api.deepinfra.com/v1/openai',
    note: 'DeepInfra 开源模型推理平台，OpenAI 兼容，USD 按量计费。模型用「获取模型」拉取。',
    docs: 'https://deepinfra.com/pricing',
  },
  {
    id: 'nvidia-nim',
    name: 'NVIDIA NIM',
    type: 'openai',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    note: 'NVIDIA Build / NIM 推理端点，OpenAI 兼容（需 nvapi- 开头 API Key）。模型用「获取模型」拉取。',
    docs: 'https://build.nvidia.com/',
  },
  {
    id: 'cohere',
    name: 'Cohere',
    type: 'openai',
    baseURL: 'https://api.cohere.ai/compatibility/v1',
    note: 'Cohere 官方 OpenAI 兼容端点，USD 按量计费。模型用「获取模型」拉取。',
    docs: 'https://docs.cohere.com/docs/compatibility-api',
  },

  // ─── Anthropic 协议(直接发 anthropic 格式给端点) ───
  {
    id: 'anthropic-official',
    name: 'Anthropic Claude 官方',
    type: 'anthropic',
    baseURL: 'https://api.anthropic.com',
    note: '原生 Anthropic API。若用订阅 OAuth 登录(claude /login),无需在此填 key。',
    docs: 'https://docs.anthropic.com/en/docs/about-claude/pricing',
  },
  {
    id: 'deepseek-anthropic',
    name: 'DeepSeek(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.deepseek.com/anthropic',
    note: 'DeepSeek 的 Anthropic 兼容端点。可填 deepseek 模型 id,也可填 claude-* 名(上游会映射:claude-opus→deepseek-v4-pro,claude-sonnet/haiku→deepseek-v4-flash)。',
    docs: 'https://api-docs.deepseek.com/guides/anthropic_api',
  },
  {
    id: 'openrouter-anthropic',
    name: 'OpenRouter(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://openrouter.ai/api/v1',
    note: 'OpenRouter 聚合平台的 Anthropic 兼容端点。模型 ID 需带 provider 前缀(anthropic/、google/ 等)。',
    docs: 'https://openrouter.ai/docs',
  },
  {
    id: 'glm-anthropic',
    name: '智谱 GLM(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://open.bigmodel.cn/api/anthropic',
    note: '智谱的 Anthropic 兼容端点(官方文档已标注)。模型如 glm-5.2,旧款 glm-4.7 仍兼容。',
    docs: 'https://docs.bigmodel.cn/',
  },
  {
    id: 'mimo-tokenplan-anthropic',
    name: '小米 MiMo(Token Plan,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://token-plan-cn.xiaomimimo.com/anthropic',
    note: '套餐制的 Anthropic 兼容端点(与按量付费 api.xiaomimimo.com/anthropic 不同 host)。需 Token Plan 专用 key(tp- 开头)。模型如 mimo-v2.5-pro/mimo-v2.5,pro 支持 1M 上下文([1m] 后缀)。',
    docs: 'https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call',
  },
  {
    id: 'kimi-code-anthropic',
    name: 'Kimi Code(会员套餐,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.kimi.com/coding',
    note: '官方文档给 Claude Code 的端点(ANTHROPIC_BASE_URL=https://api.kimi.com/coding/)。key 在 Kimi Code 控制台创建。模型按档位开放:Andante→kimi-for-coding;Moderato→k3(262k 上下文);k3[1m](1M 上下文)与 kimi-for-coding-highspeed 需 Allegretto 及以上。kimi-for-coding 需开 Thinking 否则被路由到 K2.6。',
    docs: 'https://www.kimi.com/code/docs/third-party-tools/other-coding-agents.html',
  },
  {
    id: 'stepfun-anthropic',
    name: '阶跃 StepFun(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.stepfun.com',
    note: '阶跃的 Anthropic 兼容端点(CLI 会拼 /v1/messages)。支持 step-3.5-flash/step-3.7-flash。',
    docs: 'https://platform.stepfun.com/interface-key',
  },
  {
    id: 'fireworks-anthropic',
    name: 'Fireworks AI(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.fireworks.ai/inference',
    note: 'Fireworks 的 Anthropic 兼容端点(支持 /v1/messages 含流式)。model 需填 Fireworks id,如 accounts/fireworks/models/deepseek-v3p2。',
    docs: 'https://docs.fireworks.ai/tools-sdks/anthropic-compatibility',
  },
  {
    id: 'minimax-anthropic',
    name: 'MiniMax(Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.minimaxi.com/anthropic',
    note: 'MiniMax 国内开放平台 Anthropic 兼容端点(官方标注推荐)。国际站为 https://api.minimax.io/anthropic,key 与国内不通用。模型 MiniMax-M3(1M 上下文)/M2.x 系列。',
    docs: 'https://platform.minimaxi.com/docs/api-reference/text-anthropic-api',
  },
  {
    id: 'zai-coding-anthropic',
    name: 'Z.ai Coding Plan(套餐,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.z.ai/api/anthropic',
    note: '智谱国际站 Coding Plan 官方给 Claude Code 的端点,需套餐 key。国内套餐对应端点见「智谱 GLM(Anthropic 协议)」。',
    docs: 'https://docs.z.ai/devpack/quick-start',
  },
  {
    id: 'qwen-dashscope-anthropic',
    name: '通义千问 Qwen(百炼,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://dashscope.aliyuncs.com/apps/anthropic',
    note: '阿里云百炼按量付费的 Anthropic 兼容端点(官方给 Claude Code 的北京地域地址;新加坡为 https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/apps/anthropic)。用百炼 API Key。模型如 qwen3.7-max/qwen3.6-flash。该端点仅提供 /v1/messages,无模型列表端点,「获取模型」不可用需手填。',
    docs: 'https://help.aliyun.com/zh/model-studio/claude-code',
  },
  {
    id: 'qwen-coding-anthropic',
    name: '通义 Qwen Coding Plan(套餐,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
    note: '阿里百炼 Coding Plan 套餐官方给 Claude Code 的端点,需套餐专用 key(与按量付费不通用;按量付费的 Anthropic 端点见「通义千问 Qwen(百炼,Anthropic 协议)」条目)。模型如 qwen3.7-max/qwen3-coder-next。官方未提供 Coding Plan 的 OpenAI 兼容端点。',
    docs: 'https://help.aliyun.com/zh/model-studio/claude-code',
  },
  {
    id: '302ai-anthropic',
    name: '302.AI(聚合,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://api.302.ai',
    note: '302.AI 的 Anthropic 兼容端点(CLI 会拼 /v1/messages),官方给 Claude Code 的 ANTHROPIC_BASE_URL 即此地址。',
    docs: 'https://doc.302.ai/',
  },
  {
    id: 'aihubmix-anthropic',
    name: 'AiHubMix(聚合,Anthropic 协议)',
    type: 'anthropic',
    baseURL: 'https://aihubmix.com',
    note: 'AiHubMix 的 Anthropic 兼容端点(/v1/messages,官方标注 Beta),可用 Anthropic 协议调用平台全部模型。',
    docs: 'https://docs.aihubmix.com/cn/api/Anthropic-Compatible',
  },
  // ─── 国内套餐与按量/国际站补缺（Anthropic 协议） ───
  {
    id: 'minimax-tokenplan-anthropic',
    name: 'MiniMax Token Plan（套餐，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.minimax.cn/anthropic',
    note: 'MiniMax 国内 Token Plan 套餐官方给 Claude Code 的 Anthropic 兼容端点，需套餐专用 API Key。',
    docs: 'https://platform.minimaxi.com/docs/coding-plan/claude-code',
  },
  {
    id: 'volc-coding-anthropic',
    name: '豆包火山方舟 Coding Plan（套餐，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://ark.cn-beijing.volces.com/api/coding',
    note: '火山方舟 Coding Plan 套餐官方给 Claude Code 的 Anthropic 兼容端点，需套餐专用 API Key。',
    docs: 'https://www.volcengine.com/docs/82379/1925114',
  },
  {
    id: 'tencent-tokenhub-coding-anthropic',
    name: '腾讯云 TokenHub Coding Plan（套餐，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.lkeap.cloud.tencent.com/coding/anthropic',
    note: '腾讯云 TokenHub Coding Plan 套餐官方给 Claude Code 的 Anthropic 兼容端点，需套餐专用 API Key。',
    docs: 'https://cloud.tencent.com/document/product/1772/128947',
  },
  {
    id: 'qianfan-coding-anthropic',
    name: '百度千帆 Coding Plan（套餐，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://qianfan.baidubce.com/anthropic/coding',
    note: '百度智能云千帆 Coding Plan 套餐官方给 Claude Code 的 Anthropic 兼容端点，需套餐专用 API Key。',
    docs: 'https://cloud.baidu.com/doc/qianfan/s/wmm334890',
  },
  {
    id: 'qianfan-tokenplan-anthropic',
    name: '百度千帆 Token Plan 个人版（套餐，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://qianfan.baidubce.com/anthropic/tokenplan/personal',
    note: '百度智能云千帆 Token Plan 个人版套餐官方给 Claude Code 的 Anthropic 兼容端点，需套餐专用 API Key。',
    docs: 'https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya',
  },
  {
    id: 'mimo-payg-anthropic',
    name: '小米 MiMo（按量，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.xiaomimimo.com/anthropic',
    note: '小米 MiMo 按量付费 Anthropic 兼容端点（与 Token Plan 套餐端点 token-plan-cn.xiaomimimo.com/anthropic 不同 host）。',
    docs: 'https://platform.xiaomimimo.com/',
  },
  {
    id: 'moonshot-anthropic',
    name: 'Moonshot Kimi（Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.moonshot.cn/anthropic',
    note: 'Moonshot Kimi 国内开放平台按量付费的 Anthropic 兼容端点（与 Kimi Code 会员套餐 api.kimi.com/coding 不同）。',
    docs: 'https://platform.moonshot.cn/docs/guide/agent-support',
  },
  {
    id: 'moonshot-intl-anthropic',
    name: 'Moonshot Kimi 国际站（Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.moonshot.ai/anthropic',
    note: 'Moonshot Kimi 国际站按量付费的 Anthropic 兼容端点（USD 计价，API Key 与国内站不通用）。',
    docs: 'https://platform.moonshot.ai/docs/guide/agent-support',
  },
  {
    id: 'minimax-intl-anthropic',
    name: 'MiniMax 国际站（Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.minimax.io/anthropic',
    note: 'MiniMax 国际站 Anthropic 兼容端点（USD 计价，API Key 与国内站不通用）。',
    docs: 'https://platform.minimax.io/docs/api-reference/text-anthropic-api',
  },
  {
    id: 'ernie-qianfan-anthropic',
    name: '百度文心 ERNIE（千帆，Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://qianfan.baidubce.com/anthropic',
    note: '百度智能云千帆按量付费的 Anthropic 兼容端点（套餐端点见千帆 Coding Plan / Token Plan 条目）。',
    docs: 'https://cloud.baidu.com/doc/qianfan/s/wmh4sv6ya',
  },
  {
    id: 'hunyuan-anthropic',
    name: '腾讯混元 Hunyuan（Anthropic 协议）',
    type: 'anthropic',
    baseURL: 'https://api.hunyuan.cloud.tencent.com/anthropic',
    note: '腾讯混元开放平台按量付费的 Anthropic 兼容端点。',
    docs: 'https://cloud.tencent.com/document/product/1729/111007',
  },
];

export function findBuiltin(id) {
  return BUILTIN_PROVIDERS.find((p) => p.id === id) || null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(host);
}

function normalizePathname(pathname) {
  const trimmed = String(pathname || '').replace(/\/+$/, '');
  return trimmed || '/';
}

// baseURL → { host, port, pathname }。只认 http:/https: 协议;URL 自己会折叠大小写、
// 丢掉默认端口,末尾点它不管(`open.bigmodel.cn.` 的 hostname 就带点)→ 归一后不比出两个身份。
// 非 http(s) 协议或无 host(非法 URL / ws: / ftp: / file: / 空串)返回 null,调用方据此判"未命中"。
function parseURLParts(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    return { host, port: u.port, pathname: normalizePathname(u.pathname) };
  } catch { return null; }
}

// 路径段边界前缀匹配:输入路径等于预设路径,或以 `${presetPath}/` 开头。
// 根路径 '/' 仅作兜底不视作精确路径前缀,避免抢占具体子路径预设。
function pathPrefixScore(inputPath, presetPath) {
  if (!presetPath || presetPath === '/') return -1;
  if (inputPath === presetPath || inputPath.startsWith(`${presetPath}/`)) return presetPath.length;
  return -1;
}

/**
 * 把用户填的 baseURL 对到内置预设上 —— **全产品唯一一份"这是不是某家官方入口"的口径**
 * (D 项:额度候选按预设身份挂;E 项:保存时提示跳转。两处共用,不许各写一份 host 判据)。
 *
 * 比对规则:
 * - 公网 host:**逐字相等**(同一家的任意协议入口是同 host 的不同 path,天然都命中;不做子域近似)。
 * - 回环地址(`127.0.0.1`/`localhost`/`::1`/`[::1]`):统一视为本地回环,必须同时校验**显式端口相等**
 *   (11434 仅命中 ollama-local,1234 仅命中 lmstudio-local;其余端口或无端口一律未命中,绝不误撞自建本地服务)。
 *
 * @param {unknown} baseURL 用户填的 Base URL
 * @param {{type?: 'openai'|'anthropic'|'gemini'|null}} [opts] 表单当前协议(多命中时用于挑建议目标)
 * @returns {{matched:false} | {matched:true, host:string, preset:object, candidates:object[]}}
 *   非法输入一律 {matched:false},**不抛**;preset = 建议目标(同 type 且最长路径前缀精确命中 >
 *   同 type > 预设表声明顺序第一条);candidates = 全部命中预设(**声明顺序**,含 preset 自己)。
 */
export function matchPresetByBaseURL(baseURL, opts) {
  const parsed = parseURLParts(baseURL);
  if (!parsed) return { matched: false };
  const loopback = isLoopbackHost(parsed.host);
  if (loopback && !parsed.port) return { matched: false };

  const candidates = BUILTIN_PROVIDERS.filter((p) => {
    const pp = parseURLParts(p.baseURL);
    if (!pp) return false;
    if (loopback) return isLoopbackHost(pp.host) && pp.port === parsed.port;
    return pp.host === parsed.host;
  });
  if (!candidates.length) return { matched: false };

  const type = opts?.type;
  let preset = candidates[0];
  if (type) {
    const sameType = candidates.filter((p) => p.type === type);
    if (sameType.length) {
      let best = sameType[0];
      let bestScore = -1;
      for (const p of sameType) {
        const pp = parseURLParts(p.baseURL);
        const score = pp ? pathPrefixScore(parsed.pathname, pp.pathname) : -1;
        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
      preset = best;
    }
  }
  return { matched: true, host: parsed.host, preset, candidates };
}
