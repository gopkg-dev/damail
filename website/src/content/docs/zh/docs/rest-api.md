---
title: REST API
description: REST API、收信规则格式和 Webhook
---

开放的 `/api/v1` 接口使用 `Authorization: Bearer <API Key>` 或网页登录态，具体要求以各接口为准。权限要求和 [MCP](/zh/docs/mcp/#权限) 一致，括号里标注了需要的权限。

邮件详情、附件和原始 `.eml` 接口会按需补齐被后台截断的邮件，再返回完整内容；首次读取大邮件可能较慢，后续读取使用本地缓存。失败时返回错误，客户端可以重试。

## 邮件

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/accounts` | 邮箱列表、状态、未读数 |
| GET | `/api/v1/folders?account=` | 文件夹 |
| GET | `/api/v1/threads?view=&account=&folder=&q=&cursor=` | 会话列表，`view` 为 `inbox` `important` `unread` `starred` `sent` `junk` `all` |
| GET | `/api/v1/threads/:threadId` | 会话详情 |
| GET | `/api/v1/messages?q=&account=&cursor=&limit=` | 扁平邮件搜索 |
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
| POST | `/api/v1/drafts/:id/send` | 放入发送队列 `{delaySec?, sendAt?, revision?}`（send），网页审批须提供当前版本 |
| POST | `/api/v1/drafts/:id/cancel` | 撤销发送（draft） |
| POST | `/api/v1/drafts/:id/reject` | 拒绝待审批邮件（仅网页登录态） |

## 共享与委派

以下接口仅允许网页登录态，写入请求须携带 `X-DaMail: 1`。创建邮箱时可传 `teamMailbox: true` 标明用途。管理委派的权限始终归持有人。`GET /api/v1/accounts` 在受委派的邮箱上返回 `permissions`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sharing/accounts/:id/grants` | 持有人查看授权成员与权限 |
| PUT | `/api/sharing/accounts/:id/grants` | 添加或替换委派，如 `{"username":"bob","scopes":["read","draft"]}`。必选 `read`，可选 `organize`、`draft`、`send`，其中 `send` 依赖 `draft` |
| DELETE | `/api/sharing/accounts/:id/grants/:userId` | 撤销委派并收回该邮箱的凭证访问权 |
| PUT / DELETE | `/api/sharing/messages/:id/claim` | 认领或解除认领。重复认领返回 409 |
| POST | `/api/v1/drafts/:id/review` | 传 `{"revision":3}` 确认已审阅他人的 `pending` 草稿，版本冲突返回 409，不投递邮件 |
| GET / PUT | `/api/sharing/outbound` | 成员读取审计状态。仅管理员可写入 `{"enabled":true}` 或 `{"enabled":false}` |
| GET | `/api/sharing/outbound/records?before=<id>` | 仅管理员可查，按 ID 倒序返回最多 50 条 `items`。关闭审计时返回 404 |

## 收信规则

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/api/v1/rules` | 规则列表 / 创建（automation） |
| GET / PATCH / DELETE | `/api/v1/rules/:id` | 规则详情 / 修改 / 删除（automation） |
| POST | `/api/v1/rules/test` | 试运行，返回会命中的邮件，不执行动作（automation） |
| POST | `/api/v1/rules/reorder` | `{ids}` 调整执行顺序（automation） |
| GET | `/api/v1/channels` | 通知渠道列表，不含配置（automation） |

忽略名单接口需要 `automation` 权限和当前 DaMail 账户的「全部邮箱」范围：

- `GET /api/v1/ignored-senders`：列出忽略名单
- `POST /api/v1/ignored-senders`：添加 `{pattern}`，如 `{"pattern":"@example.com"}`
- `DELETE /api/v1/ignored-senders/:pattern`：删除忽略项，路径参数需 URL 编码

忽略名单属于当前 DaMail 账户。限定到指定邮箱的 Key 不能读取或修改。添加时会清除本账户内匹配发件人的已有 AI 分析，与 MCP 工具一致。请在网页管理邮箱接入、凭据等设置。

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

请求中的 `accountIds`（MCP 为 `account_ids`）传 `[]` 或 `null` 都表示全部邮箱，保存为 `null`。更新时省略该字段会保留原范围。过户使规则失去最后一个指定邮箱时，规则会停用，返回的 `accountIds: []` 表示不匹配任何邮箱。此时只传 `{"enabled":true}` 会返回 400。请在启用时显式指定范围，例如 `{"enabled":true,"accountIds":[7]}`。

- `field`：`from` `to` `subject` `body` `any`（`op`：`contains` `not_contains` `equals` `regex`）；`category` `priority` `has_attachment` `unread` `needs_reply` `has_code`（`op`：`is` `is_not`）
- `type`：`notify`（`channelId`）`mark_read` `star` `archive` `move`（`folderId`）`junk` `trash` `ai_reply`（`instruction`）

## 个人安全记录与邮箱范围

以下两个接口只接受本人网页会话。管理员无法指定其他用户。写请求须带 `x-damail: 1`。

- `GET /api/auth/security-events` 按 ID 倒序返回 `{items}`，每页最多 50 条。`unread=1` 只列未读，`before=<id>` 查询更早记录。每条包含 `id`、`userId`、`createdAt`、`actor`、`event`、`email` 和 `readAt`。委派与过户事件包含邮箱地址，未读时间为 null。
- `POST /api/auth/security-events/:id/read` 标记已读，返回 `{ok:true}`。记录不存在或属于他人时返回 404。

事件类型为 `grant_added`、`grant_changed`、`grant_removed`、`transfer_out`、`transfer_in`、`password_reset`、`identity_bound`、`identity_unbound`、`disabled`、`enabled`。操作者为操作时的用户名，自动化操作使用 `scim:<id>` 或 `cli`。

`POST /api/v1/messages/:id/reanalyze` 只在发起时与执行时均有权限的邮箱内同步副本。批量会话操作和规则排序中任一 ID 越界，整批返回 404。查询其他成员的标签引用、过户后写入原成员的草稿或重新授权邮箱也返回 404。

个人通知渠道可订阅 `security.account`。通过 `GET /api/admin/ai/analysis` 查看自动分析开关、邮箱范围和 `ai.channelName`、`ai.provider`、`ai.hostname`。此处 `accountIds: []` 表示没有指定邮箱，自动分析关闭。只有 null 表示全部邮箱。

## 成员与身份管理接口

`canPrebind` 表示当前能否由管理员预绑定。仅限已停用的账户或从未登录且没有邮箱的新预配置账户，应急管理员除外。其他成员在个人身份页自行绑定。

以下接口需要管理员网页登录态的 `dm_session` Cookie。仅通过 Bearer API Key、OAuth 访问令牌或 SCIM 令牌访问时，会收到 `401 {"error":"unauthorized"}`。程序化开户请使用 [SCIM](/zh/docs/sso-scim/#scim-curl-示例)。写请求须带 `x-damail: 1`，发送 JSON 时也须带 `Content-Type: application/json`。

通用错误包括 `403 admin_required`（成员会话）、`403 password_change_required`（须先修改临时密码）和 `403 missing x-damail header`（写请求缺少该请求头）。错误体为 `{"error":"..."}`。字段校验失败返回 HTTP 400，内容可能是可读提示。`/api/admin/sso` 路由遇到意外错误时返回 `500 identity_management_failed`。

`Member` 包含 `id`、`username`、`role`、`locale`、`disabled`、`canPrebind`、`breakGlass`、`createdAt`、`accountCount`。`role` 为 `member` 或 `admin`。创建和重设的本地密码为 8–200 个字符，下次登录后须先修改。`:id` 和 `:identityId` 为正整数。

| 方法 | 路径 | 鉴权 | JSON 请求体 | 成功响应 | 接口错误 |
|---|---|---|---|---|---|
| GET | `/api/admin/users` | 管理员会话 | — | `200 {items: Member[]}`，每项带 `canResetPassword` | — |
| POST | `/api/admin/users` | 管理员会话 | `{username, password, role?}`，用户名去除首尾空白后为 1–64 字符，默认角色为 `member` | `201 Member` | `409 username_taken` |
| PATCH | `/api/admin/users/:id` | 管理员会话 | `{role?, disabled?}`，至少传一项 | `200 Member` | `404 not found`，`409 last_admin`、`cannot_modify_self`、`break_glass_protected` |
| POST | `/api/admin/users/:id/reset-password` | 管理员会话 | `{password}` | `200 {ok:true}` | `404 not found`，`409 cannot_modify_self`、`break_glass_protected`、`password_login_disabled` |
| POST | `/api/admin/users/:id/break-glass` | 管理员会话 | `{enabled, currentPassword}` | `200 Member`，首次启用保护时换发当前会话 Cookie | `403 break_glass_self_required`，`404 user_not_found`，`409 break_glass_password_required`，`400` 密码错误，`429` 限流 |
| GET | `/api/admin/users/:id/accounts` | 管理员会话 | — | `200 {items:[{id,email}]}` | `404 not found` |
| POST | `/api/admin/accounts/:id/transfer` | 管理员会话 | `{toUserId}`，接手成员的正整数 ID | `200 {id,email,userId}` | `404 account_not_found`、`target_user_not_found`，`409 account_sending`、`source_member_active`、`same_owner`、`target_user_disabled` |
| DELETE | `/api/admin/users/:id` | 管理员会话 | 无邮箱时可省略。有邮箱时二选一，`{transferAccountsTo: userId}` 或 `{deleteAccounts:true}` | `200 {ok:true}` | `404 not found`、`target_user_not_found`，`409 member_has_accounts`、`source_member_active`、`same_owner`、`target_user_disabled`、`last_admin`、`cannot_modify_self`、`break_glass_protected` |
| GET | `/api/admin/sso/providers` | 管理员会话 | — | `200 {items: Provider[]}` | — |
| GET | `/api/admin/sso/providers/:id` | 管理员会话 | — | `200 Provider` | `404 provider_not_found` |
| POST | `/api/admin/sso/providers` | 管理员会话 | `ProviderInput` | `201 Provider` | `400 invalid_session_max_age`，`409 already_exists` |
| PUT | `/api/admin/sso/providers/:id` | 管理员会话 | `ProviderInput`，传 `clientSecret: ""` 清除密钥 | `200 Provider` | `400 invalid_session_max_age`，`400 client_secret_decision_required`，`404 provider_not_found`，`409 provider_identity_immutable`、`last_login_method`、`already_exists` |
| POST | `/api/admin/sso/providers/:id/test` | 管理员会话 | — | `200 {ok:true, issuer, signingKeys, callbackUrl, backchannelLogoutUrl, rpLogout}` | `404 provider_not_found`，`400 issuer_mismatch`、`invalid_discovery`、`invalid_jwks`，`502 idp_request_failed`、`invalid_idp_response` |
| DELETE | `/api/admin/sso/providers/:id` | 管理员会话 | — | `200 {ok:true}` | `404 provider_not_found`，`409 last_login_method`、`break_glass_protected` |
| GET | `/api/admin/sso/policy` | 管理员会话 | — | `200 {disableMemberPassword, scimHardDelete}` | — |
| PUT | `/api/admin/sso/policy` | 管理员会话 | `{disableMemberPassword?, scimHardDelete?}`，省略的布尔字段默认为 `false` | `200 {disableMemberPassword, scimHardDelete}` | — |
| GET | `/api/admin/sso/identities` | 管理员会话 | — | `200 {items: Identity[]}`，每项带身份源 `name` 和 `slug` | — |
| GET | `/api/admin/sso/users/:id/identities` | 管理员会话 | — | `200 {items: Identity[]}` | — |
| POST | `/api/admin/sso/users/:id/identities` | 管理员会话 | `{providerId, subject, email?}` | `201 Identity` | `404 user_not_found`、`provider_not_found`，`409 identity_bind_requires_unclaimed`、`identity_already_bound`、`break_glass_protected` |
| DELETE | `/api/admin/sso/users/:id/identities/:identityId` | 管理员会话 | — | `200 {ok:true}` | `404 identity_not_found`、`user_not_found`，`409 last_login_method`、`break_glass_protected` |
| GET | `/api/admin/sso/tokens` | 管理员会话 | — | `200 {baseUrl, items: ScimToken[]}` | — |
| POST | `/api/admin/sso/tokens` | 管理员会话 | `{name, providerId}` | `201 ScimToken`，附带仅显示一次的 `token` | `404 provider_not_found` |
| DELETE | `/api/admin/sso/tokens/:id` | 管理员会话 | — | `200 {ok:true}` | `404 token_not_found` |

离职交接先调用 `PATCH /api/admin/users/:id` 并传 `{"disabled":true}`。停用会结束成员会话，防止管理员悄悄接管在用邮箱。单个过户和带 `transferAccountsTo` 的删除都会在事务中检查原成员状态。若原成员仍在职或已重新启用，接口返回 `409 {"error":"source_member_active"}`。单个过户后原成员保持停用。在职成员可由持有人通过[共享与委派](/zh/docs/teams/#共享与委派)协作，邮箱所有权保持不变。

邮箱清单和过户接口只返回元数据。接手人必须存在、未停用且不是当前所有者。有邮箱时，未指定有效的唯一处置方式会返回 `409 {"error":"member_has_accounts","accounts":[{"id":7,"email":"sales@example.com"}]}`。核对清单后，传 `{"transferAccountsTo":3}` 在同一事务中移交所有邮箱并删除原成员，或传 `{"deleteAccounts":true}` 永久删除该成员和全部邮件。永久删除无须先停用。详见[成员离职与邮箱过户](/zh/docs/teams/#成员离职与邮箱过户)。

`ProviderInput` 必填 `slug`、`name`、`issuer`、`clientId`。可选字段为 `type`（`oidc`）、`clientSecret`、`scopes`、`claims`（`username`、`email`、`name`、`groups`）、`allowedEmailDomains`、`jitProvisioning`、`defaultRole`、`adminGroups`、`requireEmailVerified`、`sessionMaxAgeSec`、`enabled`。PUT 时省略 `clientSecret` 或 `sessionMaxAgeSec` 会保留原值。更改 Issuer 或 Client ID 时，已有密钥须显式替换或清空。其他设置如需保留，请提交其现有值。行为与默认值见 [OIDC 配置](/zh/docs/sso-scim/)。

`sessionMaxAgeSec` 取 300 至 2,592,000 之间的整数秒数（含两端）。创建时省略或传 `null` 使用默认的 30 天，更新时传 `null` 恢复默认值。仅新登录使用新期限。

`Provider` 包含保存后的配置（密钥除外），以及 `id`、`hasClientSecret`、`callbackUrl`、`backchannelLogoutUrl`、`createdAt` 和 `updatedAt`。`Identity` 包含 `id`、`userId`、`providerId`、`subject`、`email` 和 `lastLoginAt`。按用户查看或绑定身份时，每项还包含 `createdAt`。`ScimToken` 包含 `id`、`name`、`prefix`、`providerId`、`createdAt`、`lastUsedAt` 和 `revokedAt`。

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
