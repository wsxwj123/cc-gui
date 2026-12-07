# r151m · 第三方 provider 下 claude 模型名兜底映射(验收)

规格唯一来源:`.devflow/r151m-model-fallback-接口.md` 第 1–3 节公开入口/映射规则 + 第 5 节行为清单 1–11。
本套件是黑盒验收:只 import 接口文件列出的公开入口,产品代理实现不 import、不读源码。

## 假上游

- OpenAI 形态:`POST /chat/completions`,记录 JSON body;`stream:false` 返回合法 `choices/message/usage`,
  `stream:true` 返回 SSE(`chat.completion.chunk` + `[DONE]`)。
- Anthropic 形态:`POST /v1/messages`,记录 JSON body,返回合法 Anthropic `message` 响应。
- 两种假上游都在本进程内,用 `127.0.0.1:6700–6999` 的端口,不碰外部服务。
