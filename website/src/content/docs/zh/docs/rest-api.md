---
title: REST API
description: REST API、收信规则格式、Webhook 和 Web Push
---

所有接口都接受 `Authorization: Bearer <API Key>`，也可以用网页登录态访问。权限要求和 [MCP](/zh/docs/mcp/#权限) 一致，括号里标注了需要的权限。

邮件详情、附件和原始 `.eml` 接口会按需补齐被后台截断的邮件，再返回完整内容；首次读取大邮件可能较慢，后续读取使用本地缓存。失败时返回错误，客户端可以重试。

## AI 预算

AI 预算用尽后，需要调用模型的语义搜索、翻译和重新分析请求会返回 HTTP `409`，响应头为 `X-DaMail-AI-Budget: exhausted`，错误码为 `ai_budget_exceeded`。仅在用户确认本次操作可能产生额外费用后，带上 `X-DaMail-AI-Budget: confirm` 重发该请求。读取缓存译文无需确认。

## 邮件

列表的 `view` 可选 `inbox`、`important`、`unread`、`starred`、`sent`、`junk`、`risky` 和 `all`。会话接口另支持 `waiting`（等回复）。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/accounts` | 邮箱列表、状态、未读数 |
| GET | `/api/v1/folders?account=` | 文件夹 |
| GET | `/api/v1/threads?view=&account=&folder=&q=&cursor=&group=` | 默认按会话展示。`group=message` 时逐封分页，以 `latestMessageId` 作为行标识。「等回复」按会话展示。 |
| GET | `/api/v1/threads/:threadId` | 会话详情 |
| GET | `/api/v1/messages?q=&account=&cursor=&limit=` | 扁平邮件搜索 |
| GET | `/api/v1/messages/:id?format=text` | 邮件详情 |
| GET | `/api/v1/messages/:id/attachments/:index` | 附件下载 |
| GET | `/api/v1/messages/:id/raw` | 原始 .eml |
| POST | `/api/v1/search/semantic` | `{q, limit?}` 自然语言搜索（需启用 AI） |
| POST | `/api/v1/threads/batch` | `{threadIds, action}`，`read` `unread` `star` `unstar` `archive` `trash`（organize） |
| POST | `/api/v1/threads/mark-read` | `{view?, account?, folder?, q?}` 把筛选结果全部标为已读（organize） |
| POST | `/api/v1/messages/batch` | `{ids, action, folderId?}`，另支持 `junk` `inbox` `move`（organize） |
| POST | `/api/v1/messages/labels` | `{ids, add?, remove?}` 给选定的邮件批量添加或移除标签（organize） |
| GET | `/api/v1/stats` | 概况 |
| GET | `/api/v1/analytics?days=7\|30\|90\|365` | 分析看板数据 |
| GET | `/api/v1/reports?kind=daily\|weekly` | 日报 / 周报列表 |
| GET | `/api/v1/reports/:id` | 报告详情 |
| GET | `/api/v1/contacts?q=` | 联系人 |
| GET | `/api/v1/subscriptions?days=&filter=&page=&pageSize=&sort=&order=` | 订阅发件人，分页 |
| GET | `/api/v1/events` | SSE：`messages.new` `messages.updated` `account.status` `drafts.updated` |

## 草稿与发信

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/drafts?status=&thread=` | 草稿与发件记录 |
| GET | `/api/v1/drafts/:id` | 草稿详情，`preview` 为最终发出的纯文本 |
| POST | `/api/v1/drafts` | `{mode, sourceMessageId?, accountId?, to, cc, bcc, subject, body, includeQuote}`，`mode` 为 `new` `reply` `replyAll` `forward`（draft） |
| PATCH / DELETE | `/api/v1/drafts/:id` | 修改 / 删除草稿（draft） |
| POST / DELETE | `/api/v1/drafts/:id/attachments[/:index]` | 上传（multipart，字段 `file`）/ 删除附件（draft） |
| POST | `/api/v1/drafts/:id/submit` | 提交审批（draft） |
| POST | `/api/v1/drafts/:id/send` | 放入发送队列 `{delaySec?, sendAt?}`（send） |
| POST | `/api/v1/drafts/:id/cancel` | 撤销发送（draft） |
| POST | `/api/v1/drafts/:id/reject` | 拒绝待审批邮件（仅网页登录态） |

## 收信规则

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/v1/rules` | 规则列表 / 创建（automation） |
| GET / PATCH / DELETE | `/api/v1/rules/:id` | 规则详情 / 修改 / 删除（automation） |
| POST | `/api/v1/rules/test` | 试运行，返回会命中的邮件，不执行动作（automation） |
| POST | `/api/v1/rules/reorder` | `{ids}` 调整执行顺序（automation） |
| GET | `/api/v1/channels` | 通知渠道列表，不含配置（automation） |

忽略名单接口（均需 `automation` 权限且能访问全部邮箱）：

- `GET /api/v1/ignored-senders`：列出忽略名单
- `POST /api/v1/ignored-senders`：添加 `{pattern}`，如 `{"pattern":"@example.com"}`
- `DELETE /api/v1/ignored-senders/:pattern`：删除忽略项，路径参数需 URL 编码

名单对全部邮箱生效，限定邮箱的 Key 不能读取或修改；添加时会清除匹配发件人的已有 AI 分析，与 MCP 工具一致。邮箱接入、凭据等管理设置仍通过网页管理。

规则格式：

```json
{
  "name": "验证码推送到手机",
  "accountIds": null,
  "match": "all",
  "conditions": [{ "field": "has_code", "op": "is", "value": true }],
  "actions": [{ "type": "notify", "channelId": 1 }, { "type": "mark_read" }],
  "stopProcessing": false
}
```

- `field`：`from` `to` `subject` `body` `any`（`op`：`contains` `not_contains` `equals` `regex`）；`category` `priority` `has_attachment` `unread` `needs_reply` `has_code`（`op`：`is` `is_not`）
- `type`：`notify`（`channelId`）`mark_read` `star` `archive` `move`（`folderId`）`junk` `trash` `ai_reply`（`instruction`）

## Webhook

自定义 Webhook 渠道以 `POST` 发送 JSON：

```json
{ "event": "message.verification", "title": "...", "body": "...", "url": "...", "copy": "382916", "data": {}, "timestamp": "2026-11-12T08:00:00.000Z" }
```

请求头带 `x-damail-event`。填写了密钥时还会带 `x-damail-signature: sha256=<hex>`，接收方用同一密钥对**原始请求体**做 HMAC-SHA256 校验：

```js
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-damail-signature']))) reject();
```

事件列表见[通知渠道](/zh/docs/automation/notifications/#可订阅的事件)。

## Web Push

给 UnifiedPush 等客户端用的渠道类型 `webpush`，由客户端自己注册。下面的接口**只接受网页登录态**（会话 Cookie），不接受 API Key；写请求要带 `x-damail: 1` 请求头。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/channels/webpush/vapid` | `{"publicKey":"…"}`：实例的 VAPID 公钥（base64url，65 字节未压缩 P-256）。第一次调用时生成密钥对 |
| POST | `/api/admin/channels` | `{name, type: "webpush", config: {endpoint, p256dh, auth}, events, enabled}`，返回 `201` 和渠道 |
| PATCH | `/api/admin/channels/:id` | `{name?, config?, events?, enabled?}`，返回渠道；渠道不存在时 `404` |
| DELETE | `/api/admin/channels/:id` | `{"ok":true}`，`id` 不存在时同样返回 |
| POST | `/api/admin/channels/test` | `{id}` 给已有渠道发一条测试推送，返回 `{ok, error?}` |

判断实例是否支持：看 `GET /api/admin/channels` 返回的 `types` 里有没有 `webpush`。旧版本没有上面的 vapid 接口，而未知的 GET 路径会返回网页（HTML），不要用请求 vapid 接口来试探。

`config` 是订阅信息，和浏览器 `PushSubscription` 的字段一致：

- `endpoint`：推送服务给出的订阅地址（URL）
- `p256dh`：订阅方的 P-256 公钥，未压缩（解码后 65 字节，首字节 `0x04`），base64url
- `auth`：订阅方的认证密钥，解码后 16 字节，base64url

base64url 带不带 `=` 填充都可以，保存时统一去掉。返回的渠道里 `endpoint` 和 `auth` 是遮盖后的值。

推送请求是 `POST` 到 `endpoint`：正文是 [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291) `aes128gcm` 加密后的 [Webhook](#webhook) JSON，请求头带 `Authorization: vapid t=<JWT>, k=<VAPID 公钥>`（[RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)）、`Content-Encoding: aes128gcm` 和 `TTL: 86400`。`Urgency` 对 `message.*`、`rule.matched` 和 `test` 是 `high`，其余是 `normal`。VAPID 的 `sub` 在 `PUBLIC_URL` 是 https 时取它，否则是占位的 `mailto:` 地址。

推送服务返回 `404` 或 `410` 时订阅已失效，渠道会被删除；`429`、`5xx` 和连接失败会重试，其他状态码直接失败。
