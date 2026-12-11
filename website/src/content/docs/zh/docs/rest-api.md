---
title: REST API
description: REST API、收信规则格式和 Webhook
---

所有接口都接受 `Authorization: Bearer <API Key>`，也可以用网页登录态访问。权限要求和 [MCP](/zh/docs/mcp/#权限) 一致，括号里标注了需要的权限。

邮件详情、附件和原始 `.eml` 接口会按需补齐被后台截断的邮件，再返回完整内容；首次读取大邮件可能较慢，后续读取使用本地缓存。失败时返回错误，客户端可以重试。

## 邮件

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/me` | 当前凭证的 `kind`（`apiKey` 或 `session`）、`scopes`、`accountIds`（`null` 表示全部邮箱）。API Key 另带审计用的 `keyId` |
| GET | `/api/v1/accounts` | 邮箱列表、状态、未读数和历史同步窗口 `syncSinceDays`（0 表示全部历史） |
| GET | `/api/v1/folders?account=` | 文件夹 |
| GET | `/api/v1/threads?view=&account=&folder=&q=&cursor=` | 会话列表，`view` 为 `inbox` `important` `unread` `starred` `sent` `junk` `all` |
| GET | `/api/v1/threads/:threadId` | 会话详情 |
| GET | `/api/v1/messages?q=&account=&folder=&view=&cursor=&limit=&dedupe=&include=` | 扁平邮件搜索 |
| GET | `/api/v1/messages/:id?format=text` | 邮件详情 |
| GET | `/api/v1/messages/:id/attachments/:index` | 附件下载 |
| GET | `/api/v1/messages/:id/raw` | 原始 .eml |
| POST | `/api/v1/search/semantic` | `{q, limit?}` 自然语言搜索（需启用 AI） |
| POST | `/api/v1/threads/batch` | `{threadIds, action}`，`read` `unread` `star` `unstar` `archive` `trash`（organize） |
| POST | `/api/v1/threads/mark-read` | `{view?, account?, folder?, q?}` 把筛选结果全部标为已读（organize） |
| POST | `/api/v1/messages/batch` | `{ids, action, folderId?}`，另支持 `junk` `inbox` `move`（organize） |
| GET | `/api/v1/stats` | 概况 |
| GET | `/api/v1/analytics?days=7\|30\|90\|365` | 分析看板数据 |
| GET | `/api/v1/reports?kind=daily\|weekly` | 日报 / 周报列表 |
| GET | `/api/v1/reports/:id` | 报告详情 |
| GET | `/api/v1/contacts?q=&page=&pageSize=&sort=&ignored=&people=` | 写信时的地址联想，带 `page` 时分页返回通讯录 |
| GET | `/api/v1/subscriptions?days=&filter=&page=&pageSize=&sort=&order=` | 订阅发件人，分页 |
| GET | `/api/v1/events` | SSE：`messages.new` `messages.updated` `account.status` `drafts.updated` |

### 邮件搜索

`GET /api/v1/messages` 返回 `{items, nextCursor}`。保持筛选条件相同，把 `nextCursor` 作为下一页的 `cursor`，到 `null` 为止。`limit` 默认 30，上限 200。风险邮件带 `risk`（`suspicious` 或 `dangerous`），危险邮件的高优先级会降为普通。

- `dedupe=1` 合并 Message-ID、发件地址和主题相同的邮件。显示日期最新的一封，同日期取 id 最大的一封。`copies` 数组列出筛选范围内的其他副本，每项含 `id`、`accountId` 和 `folder`，没有副本时为 `[]`。只要其中一封未读，整组就算未读。星标取任一封，风险取最高等级。
- `include=attachments,text` 可任选一项或两项。`attachments` 含 `index`、`filename`、`contentType`、`size`、`cid`、`inline`，`text` 为本地纯文本正文，带正文时每页最多 50 封。
- 指定有效的 `include` 时返回 `truncated`。若为 `true`，本地仅有预览，附件列表也可能不全。读取 `GET /api/v1/messages/:id` 可补齐整封邮件。

### 通讯录

仅传 `q` 时返回地址数组，空查询返回 `[]`。传 `page=1` 起按页返回 `{total, items}`，每项含 `address`、`name`、`alias`、`received`、`sent`、`lastDate`、`ignored`。`pageSize` 默认 50，上限 200。`sort` 可用 `count`（默认）、`recent` 或 `sent`。`ignored=1` 只看已忽略地址，`people=1` 筛掉忽略及自动通知地址。限定邮箱的 Key 只看到范围内的联系人，其 `ignored` 状态来自全局忽略名单。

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
