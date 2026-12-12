---
title: REST API
description: REST endpoints, the inbox rule format and webhooks
---

The public `/api/v1` endpoints use `Authorization: Bearer <API key>` or a web session, subject to the endpoint's requirements. Permissions match [MCP](/docs/mcp/#permissions) and appear in parentheses.

Message details, attachments and raw `.eml` downloads fetch and cache the complete original if background sync stored a truncated preview. The first read may take longer; later reads use the local cache. Failed downloads return an error and can be retried.

## Mail

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/accounts` | Mailboxes, status and unread counts |
| GET | `/api/v1/folders?account=` | Folders |
| GET | `/api/v1/threads?view=&account=&folder=&q=&cursor=` | Threads; `view` is `inbox` `important` `unread` `starred` `sent` `junk` `all` |
| GET | `/api/v1/threads/:threadId` | Thread detail |
| GET | `/api/v1/messages?q=&account=&cursor=&limit=` | Flat message search |
| GET | `/api/v1/messages/:id?format=text` | Message detail |
| GET | `/api/v1/messages/:id/attachments/:index` | Download an attachment |
| GET | `/api/v1/messages/:id/raw` | Raw .eml |
| POST | `/api/v1/search/semantic` | `{q, limit?}` natural-language search (needs AI) |
| POST | `/api/v1/threads/batch` | `{threadIds, action}`: `read` `unread` `star` `unstar` `archive` `trash` (organize) |
| POST | `/api/v1/threads/mark-read` | `{view?, account?, folder?, q?}` mark everything matching as read (organize) |
| POST | `/api/v1/messages/batch` | `{ids, action, folderId?}`, also `junk` `inbox` `move` (organize) |
| GET | `/api/v1/stats` | Overview |
| GET | `/api/v1/analytics?days=7\|30\|90\|365` | Analytics data |
| GET | `/api/v1/reports?kind=daily\|weekly` | Daily / weekly reports |
| GET | `/api/v1/reports/:id` | Report detail |
| GET | `/api/v1/contacts?q=` | Contacts |
| GET | `/api/v1/subscriptions?days=&filter=&page=&pageSize=&sort=&order=` | Newsletter senders, paginated |
| GET | `/api/v1/events` | SSE: `messages.new` `messages.updated` `account.status` `drafts.updated` |

## Drafts and sending

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/drafts?status=&thread=` | Drafts and outbox |
| GET | `/api/v1/drafts/:id` | Draft detail; `preview` is the final plain text |
| POST | `/api/v1/drafts` | `{mode, sourceMessageId?, accountId?, to, cc, bcc, subject, body, includeQuote}`; `mode` is `new` `reply` `replyAll` `forward` (draft) |
| PATCH / DELETE | `/api/v1/drafts/:id` | Update / delete a draft (draft) |
| POST / DELETE | `/api/v1/drafts/:id/attachments[/:index]` | Upload (multipart field `file`) / remove an attachment (draft) |
| POST | `/api/v1/drafts/:id/submit` | Submit for approval (draft) |
| POST | `/api/v1/drafts/:id/send` | Queue for sending `{delaySec?, sendAt?, revision?}` (send). Web approval requires the current revision |
| POST | `/api/v1/drafts/:id/cancel` | Cancel sending (draft) |
| POST | `/api/v1/drafts/:id/reject` | Reject pending mail (web session only) |

## Sharing and delegation

These endpoints require a web session. Include `X-DaMail: 1` on writes. Set `teamMailbox: true` when creating a team mailbox. Only its owner manages access. `GET /api/v1/accounts` includes `permissions` on delegated mailboxes.

| Method | Path | Description |
|---|---|---|
| GET | `/api/sharing/accounts/:id/grants` | List access grants as the owner |
| PUT | `/api/sharing/accounts/:id/grants` | Add or replace a grant, e.g. `{"username":"bob","scopes":["read","draft"]}`. Include `read` and optionally `organize`, `draft` or `send`. Sending requires `draft` |
| DELETE | `/api/sharing/accounts/:id/grants/:userId` | Revoke access and remove this mailbox from the member’s credentials |
| PUT / DELETE | `/api/sharing/messages/:id/claim` | Claim or release a reply. A duplicate claim returns 409 |
| POST | `/api/v1/drafts/:id/review` | Pass `{"revision":3}` to review another author’s `pending` draft without sending. A stale revision returns 409 |
| GET / PUT | `/api/sharing/outbound` | Any member can read the setting. Only administrators can write `{"enabled":true}` or `{"enabled":false}` |
| GET | `/api/sharing/outbound/records?before=<id>` | Administrators only. Returns up to 50 `items` in descending ID order or 404 when auditing is off |

## Inbox rules

| Method | Path | Description |
|---|---|---|
| GET / POST | `/api/v1/rules` | List / create (automation) |
| GET / PATCH / DELETE | `/api/v1/rules/:id` | Get / update / delete (automation) |
| POST | `/api/v1/rules/test` | Dry-run: returns matching mail without running actions (automation) |
| POST | `/api/v1/rules/reorder` | `{ids}` set the order (automation) |
| GET | `/api/v1/channels` | Notification channels without config (automation) |

Ignore-list endpoints require `automation` permission and the **all mailboxes** scope for the credential’s DaMail account:

- `GET /api/v1/ignored-senders`: list ignored senders
- `POST /api/v1/ignored-senders`: add `{pattern}`, e.g. `{"pattern":"@example.com"}`
- `DELETE /api/v1/ignored-senders/:pattern`: remove a pattern; URL-encode the address or domain

The ignore list is personal to the DaMail account. Keys limited to specific mailboxes cannot read or change it. Adding a pattern removes matching senders' existing AI analysis in that account, matching MCP. Manage mailbox onboarding, credentials and other administrative settings in the web app.

Rule format:

```json
{
  "name": "Push verification codes to my phone",
  "accountIds": null,
  "match": "all",
  "conditions": [{ "field": "has_code", "op": "is", "value": true }],
  "actions": [{ "type": "notify", "channelId": 1 }, { "type": "mark_read" }],
  "stopProcessing": false
}
```

In requests, `accountIds` (MCP `account_ids`) accepts either `[]` or `null` for all mailboxes. Both are stored as `null`. Omit the field on update to preserve the current scope. When a transfer removes the last selected mailbox, the rule is disabled and the response shows `accountIds: []`, meaning it matches no mailboxes. Sending only `{"enabled":true}` then returns 400. Specify the scope explicitly when enabling the rule, for example `{"enabled":true,"accountIds":[7]}`.

- `field`: `from` `to` `subject` `body` `any` (`op`: `contains` `not_contains` `equals` `regex`); `category` `priority` `has_attachment` `unread` `needs_reply` `has_code` (`op`: `is` `is_not`)
- `type`: `notify` (`channelId`) `mark_read` `star` `archive` `move` (`folderId`) `junk` `trash` `ai_reply` (`instruction`)

## Personal security history and mailbox scope

Both endpoints require the member’s browser session. Administrators cannot select another user. Send `x-damail: 1` on writes.

- `GET /api/auth/security-events` returns `{items}` in descending ID order, up to 50 entries. Use `unread=1` for unread entries and `before=<id>` for older entries. Each item contains `id`, `userId`, `createdAt`, `actor`, `event`, `email` and `readAt`. Delegations and transfers include the mailbox address. Unread entries have a null read time.
- `POST /api/auth/security-events/:id/read` marks one entry as read and returns `{ok:true}`. Missing or inaccessible entries return 404.

Event types are `grant_added`, `grant_changed`, `grant_removed`, `transfer_out`, `transfer_in`, `password_reset`, `identity_bound`, `identity_unbound`, `disabled` and `enabled`. The actor is the username at the time of the change, or `scim:<id>` or `cli` for automated operations.

`POST /api/v1/messages/:id/reanalyze` updates copies only in mailboxes accessible both at submission and execution. Batch thread actions and rule reordering reject the entire request with 404 for any inaccessible ID. Looking up another member’s label references, writing a draft or reauthorizing a mailbox after losing ownership also returns 404.

Personal channels can subscribe to `security.account`. Use `GET /api/admin/ai/analysis` to inspect the switch, mailbox selection and `ai.channelName`, `ai.provider` and `ai.hostname`. Here `accountIds: []` means no selected mailboxes with automatic analysis off. Only null means all mailboxes.

## Member and identity management

`canPrebind` indicates whether an administrator can pre-bind an identity. This requires a disabled account or a newly provisioned account without sign-ins or mailboxes. Break-glass accounts are excluded. Other members link their own identities.

These endpoints require an administrator's `dm_session` web cookie. A request authenticated only with a Bearer API key, OAuth access token or SCIM token gets `401 {"error":"unauthorized"}`. Use [SCIM](/docs/sso-scim/#scim-curl-examples) for programmatic provisioning. Send `x-damail: 1` on all writes and `Content-Type: application/json` when sending JSON.

Common errors are `403 admin_required` for member sessions, `403 password_change_required` when the session must change its temporary password, and `403 missing x-damail header` for writes without the required header. Errors use `{"error":"..."}`. Field validation errors use HTTP 400 and may contain a human-readable message. The `/api/admin/sso` routes use `500 identity_management_failed` for unexpected failures.

`Member` contains `id`, `username`, `role`, `locale`, `disabled`, `canPrebind`, `breakGlass`, `createdAt` and `accountCount`. `role` is `member` or `admin`. Local passwords for creation and reset are 8–200 characters and require a change on the next sign-in. `:id` and `:identityId` are positive integers.

| Method | Path | Auth | JSON body | Success | Endpoint errors |
|---|---|---|---|---|---|
| GET | `/api/admin/users` | Admin session | — | `200 {items: Member[]}` with `canResetPassword` per item | — |
| POST | `/api/admin/users` | Admin session | `{username, password, role?}`. Username is trimmed, 1–64 characters. Default role is `member`. | `201 Member` | `409 username_taken` |
| PATCH | `/api/admin/users/:id` | Admin session | `{role?, disabled?}` with at least one field | `200 Member` | `404 not found`, `409 last_admin`, `cannot_modify_self`, `break_glass_protected` |
| POST | `/api/admin/users/:id/reset-password` | Admin session | `{password}` | `200 {ok:true}` | `404 not found`, `409 cannot_modify_self`, `break_glass_protected`, `password_login_disabled` |
| POST | `/api/admin/users/:id/break-glass` | Admin session | `{enabled, currentPassword}` | `200 Member`. Enabling protection on an unprotected account replaces the caller's session cookie. | `403 break_glass_self_required`, `404 user_not_found`, `409 break_glass_password_required`, `400` incorrect password, `429` rate limit |
| GET | `/api/admin/users/:id/accounts` | Admin session | — | `200 {items:[{id,email}]}` | `404 not found` |
| POST | `/api/admin/accounts/:id/transfer` | Admin session | `{toUserId}`, the recipient’s positive integer ID | `200 {id,email,userId}` | `404 account_not_found`, `target_user_not_found`, `409 account_sending`, `source_member_active`, `same_owner`, `target_user_disabled` |
| DELETE | `/api/admin/users/:id` | Admin session | Optional without mailboxes. Otherwise send exactly one of `{transferAccountsTo: userId}` or `{deleteAccounts:true}`. | `200 {ok:true}` | `404 not found`, `target_user_not_found`, `409 member_has_accounts`, `source_member_active`, `same_owner`, `target_user_disabled`, `last_admin`, `cannot_modify_self`, `break_glass_protected` |
| GET | `/api/admin/sso/providers` | Admin session | — | `200 {items: Provider[]}` | — |
| GET | `/api/admin/sso/providers/:id` | Admin session | — | `200 Provider` | `404 provider_not_found` |
| POST | `/api/admin/sso/providers` | Admin session | `ProviderInput` | `201 Provider` | `400 invalid_session_max_age`, `409 already_exists` |
| PUT | `/api/admin/sso/providers/:id` | Admin session | `ProviderInput`. Pass `clientSecret: ""` to clear the secret. | `200 Provider` | `400 invalid_session_max_age`, `400 client_secret_decision_required`, `404 provider_not_found`, `409 provider_identity_immutable`, `last_login_method`, `already_exists` |
| POST | `/api/admin/sso/providers/:id/test` | Admin session | — | `200 {ok:true, issuer, signingKeys, callbackUrl, backchannelLogoutUrl, rpLogout}` | `404 provider_not_found`, `400 issuer_mismatch`, `invalid_discovery`, `invalid_jwks`, `502 idp_request_failed`, `invalid_idp_response` |
| DELETE | `/api/admin/sso/providers/:id` | Admin session | — | `200 {ok:true}` | `404 provider_not_found`, `409 last_login_method`, `break_glass_protected` |
| GET | `/api/admin/sso/policy` | Admin session | — | `200 {disableMemberPassword, scimHardDelete}` | — |
| PUT | `/api/admin/sso/policy` | Admin session | `{disableMemberPassword?, scimHardDelete?}`. Omitted booleans default to `false`. | `200 {disableMemberPassword, scimHardDelete}` | — |
| GET | `/api/admin/sso/identities` | Admin session | — | `200 {items: Identity[]}` with provider `name` and `slug` | — |
| GET | `/api/admin/sso/users/:id/identities` | Admin session | — | `200 {items: Identity[]}` | — |
| POST | `/api/admin/sso/users/:id/identities` | Admin session | `{providerId, subject, email?}` | `201 Identity` | `404 user_not_found`, `provider_not_found`, `409 identity_bind_requires_unclaimed`, `identity_already_bound`, `break_glass_protected` |
| DELETE | `/api/admin/sso/users/:id/identities/:identityId` | Admin session | — | `200 {ok:true}` | `404 identity_not_found`, `user_not_found`, `409 last_login_method`, `break_glass_protected` |
| GET | `/api/admin/sso/tokens` | Admin session | — | `200 {baseUrl, items: ScimToken[]}` | — |
| POST | `/api/admin/sso/tokens` | Admin session | `{name, providerId}` | `201 ScimToken` with one-time `token` | `404 provider_not_found` |
| DELETE | `/api/admin/sso/tokens/:id` | Admin session | — | `200 {ok:true}` | `404 token_not_found` |

For offboarding, first send `PATCH /api/admin/users/:id` with `{"disabled":true}`. This ends the member’s sessions and prevents an administrator from silently taking over an active mailbox. Both single transfers and deletion with `transferAccountsTo` check the owner’s status inside the transaction. An active or re-enabled owner causes `409 {"error":"source_member_active"}`. A single transfer leaves the previous owner disabled. For active members, the owner can [delegate access](/docs/teams/#sharing-and-delegation) while retaining ownership.

Listing and transfer return mailbox metadata only. The recipient must exist, be active and differ from the current owner. If a member owns mailboxes and the request lacks a single valid choice, deletion returns `409 {"error":"member_has_accounts","accounts":[{"id":7,"email":"sales@example.com"}]}`. Review the list, then send `{"transferAccountsTo":3}` to transfer all mailboxes and delete the member in one transaction, or `{"deleteAccounts":true}` to permanently delete the member and all their mail. Permanent deletion is also available for active members. See [Offboarding and mailbox transfers](/docs/teams/#offboarding-and-mailbox-transfers).

`ProviderInput` requires `slug`, `name`, `issuer` and `clientId`. Optional fields are `type` (`oidc`), `clientSecret`, `scopes`, `claims` (`username`, `email`, `name`, `groups`), `allowedEmailDomains`, `jitProvisioning`, `defaultRole`, `adminGroups`, `requireEmailVerified`, `sessionMaxAgeSec` and `enabled`. PUT preserves omitted `clientSecret` and `sessionMaxAgeSec` values. If the issuer or client ID changes, explicitly replace or clear any saved secret. Include existing values for other settings you want to keep. See [OIDC configuration](/docs/sso-scim/#addresses-and-configuration) for behavior and defaults.

`sessionMaxAgeSec` accepts whole seconds from 300 through 2,592,000 inclusive. Omit it on creation or pass `null` to use the 30-day default. On update, `null` restores the default. Only new sign-ins use the updated lifetime.

`Provider` includes the saved settings (excluding the secret), `id`, `hasClientSecret`, `callbackUrl`, `backchannelLogoutUrl`, `createdAt` and `updatedAt`. `Identity` contains `id`, `userId`, `providerId`, `subject`, `email` and `lastLoginAt`. The per-user listing and binding routes also include `createdAt` on each identity. `ScimToken` contains `id`, `name`, `prefix`, `providerId`, `createdAt`, `lastUsedAt` and `revokedAt`.

## Webhook

Custom webhook channels `POST` JSON:

```json
{ "event": "message.verification", "title": "...", "body": "...", "url": "...", "copy": "382916", "data": {}, "timestamp": "2026-11-12T08:00:00.000Z" }
```

Requests carry `x-damail-event`. With a secret set, they also carry `x-damail-signature: sha256=<hex>`; verify it with HMAC-SHA256 over the **raw request body**:

```js
const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-damail-signature']))) reject();
```

See [Notification channels](/docs/automation/notifications/#events) for the events.
