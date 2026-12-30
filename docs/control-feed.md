# 总控下发推送与更新分级提醒（Control Feed）

## 1. 设计边界与零遥测原则

本功能仅通过纯只读静态 HTTPS `GET` 单向拉取一份 JSON 文件，用于在无需重新打包客户端的情况下下发：

- 首页每日金句（`motds`，1–31 条，失败或未配置自动无缝回退内置古诗词）
- 单条高优先级公告（`announcements`，最多 5 条，按级别与版本闭区间筛选后最多展示 1 条）
- 分级更新提醒（`release`，区分 `minor` / `major` / `security` 三档，支持 `minSafeVersion` 紧急安全升级提醒）

**隐私与安全硬边界**：
- 请求头仅含中性 `User-Agent: desktop-feed-reader` 与 `Accept: application/json`，不携带设备 ID、软件版本、会话信息、Cookie 或任何查询参数；
- 默认源为空，未配置数据源或关闭开关时零外发网络请求、零后台定时器；
- 数据源地址必须为公网 `https://`（端口为空或 `443`，禁 `?`/`#`/`@`/空白/控制符/FQDN 尾点/私网及 IP 变形），拉取前解析 DNS 并通过自定义 `lookup` 钉死公网 IP；
- 禁止跟随 `3xx` 重定向；全链路（DNS + 建连 + 响应头 + 读体解压）总超时 5 秒；无压缩声明体 ≤ 64 KiB，含压缩传输声明 ≤ 1 MiB 且流式解压后 UTF-8 字节硬限 64 KiB；
- 全部远程文本均经过控制符与双向文本（Bidi）字符清洗，并以纯文本渲染，禁止 HTML 注入；
- 公网受限访问下所有配置修改、手动刷新与已读写入端点一律返回 `403 LOCAL_ONLY`，只读接口禁用查询参数并脱敏外部地址与链接。

## 2. 作者侧签发与离线校验工具

零第三方依赖，仅使用 Node.js 内置 `node:crypto`（Ed25519）：

```bash
# 1. 生成 Ed25519 密钥对（不覆盖已有文件，拒绝符号链接；输出可直接粘贴到客户端的 Base64 SPKI 公钥）
node scripts/control-feed-tool.mjs keygen --out-dir ./keys

# 2. 校验正文 Schema 并将 feed.json 封装签名输出（总 UTF-8 字节硬限 64 KiB）
node scripts/control-feed-tool.mjs sign \
  --in ./feed.json \
  --key ./keys/private.pem \
  --key-id 2026-main \
  --out ./signed-feed.json

# 3. 离线验证签名信封、Schema、总字节上限与可选单调序号门槛
node scripts/control-feed-tool.mjs verify \
  --in ./signed-feed.json \
  --pub ./keys/public.pem \
  --last-seq 1
```

## 3. 正文示例（明文 Schema v1）

```json
{
  "schemaVersion": 1,
  "seq": 2,
  "generatedAt": "2026-12-30T08:00:00Z",
  "expiresAt": "2027-01-30T08:00:00Z",
  "motds": [
    { "id": "m-1", "date": "2026-12-30", "text": "山重水复疑无路，柳暗花明又一村。", "source": "陆游" }
  ],
  "announcements": [
    {
      "id": "a-1",
      "level": "warn",
      "title": "维护提醒",
      "body": "今晚 23:00 静态源迁移。",
      "url": "https://example.com/notice",
      "publishedAt": "2026-12-30T08:00:00Z",
      "minVersion": "0.2.0",
      "maxVersion": "0.3.0"
    }
  ],
  "release": {
    "version": "0.2.520",
    "level": "security",
    "title": "重要安全更新",
    "summary": "修复一处关键权限校验边界问题，建议尽快升级。",
    "highlights": ["强化本地门禁校验", "优化启动速度"],
    "url": "https://example.com/release",
    "publishedAt": "2026-12-30T08:00:00Z",
    "minSafeVersion": "0.2.515"
  }
}
```
