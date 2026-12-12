---
title: 单点登录（OIDC）与用户同步（SCIM）
description: 使用标准 OIDC 和 SCIM 2.0 连接企业身份平台。
---

DaMail 是 OpenID Connect 接入方（RP），由组织的身份源（IdP）负责认证用户。这与邮箱授权 OAuth、供 MCP 客户端使用的 OAuth 授权服务器是三条独立链路。

管理员在 **设置 → 单点登录** 和 **用户同步（SCIM）** 配置全部选项，不需要新增环境变量。Client Secret 由现有 `MASTER_KEY` 加密，身份源令牌在处理完登录后丢弃；SCIM 令牌只显示一次，数据库只保存 SHA-256 摘要。没有启用身份源时，密码登录保持原有行为。

## 应急访问

DaMail 允许多位管理员，应急管理员也计入最后一位管理员保护。应急访问分为两层：

- **服务器命令行救援**始终可用，不需要提前标记账户，也不依赖 SSO。能访问服务器的运维人员可以创建或恢复管理员。
- **应急管理员标记**是可选的账户保护。它防止身份平台和其他网页管理员停用、降级、删除或重设应急账户密码。应急账户只使用本地密码登录，不受成员密码登录限制；原有 SSO 绑定保留，但保护期间 SSO 登录、身份绑定变更和 SCIM 写操作均被拒绝，启用保护时已有网页会话失效。

在服务器上的官方 Compose 文件所在目录运行：

```sh
docker compose exec app node dist/index.js admin list
docker compose exec app node dist/index.js admin recover rescue-admin
docker compose exec app node dist/index.js admin protect rescue-admin
docker compose exec app node dist/index.js admin unprotect rescue-admin
```

`list` 显示管理员用户名、停用状态、应急标记和 SSO 绑定状态。`recover` 会把已有账户提升为管理员并解除停用，或新建管理员；它生成高强度临时密码，仅在当前终端显示一次，不接受密码参数。旧会话立即失效，登录后必须先改密。默认吊销 API Key 和 OAuth 授权；确需保留时使用：

```sh
docker compose exec app node dist/index.js admin recover rescue-admin --keep-credentials
```

保留的凭据在完成改密前不可用。救援不会自动设置或解除应急标记。数据库可用时，账户操作和列表查询会写入审计（操作者为 `cli`），运行时只执行数据库迁移与账户操作，不启动 HTTP 或同步引擎。救援或在网页上重新启用账户后，运行中的 DaMail 服务会自动恢复已启用邮箱的同步。未开启应急保护的账户，完成临时密码修改后可继续使用已绑定的身份源登录。

在「设置 → 成员」中，管理员可以为自己的账户设置或解除应急保护，两项操作都需要确认当前本地密码。纯 SSO 账户先通过 `admin recover` 建立本地密码。服务器运维人员可通过 `admin protect` 和 `admin unprotect` 设置或解除应急保护。

建议保留 **1–2 个应急管理员**，日常不使用，最终密码离线保管。各管理员在「通知渠道」订阅「应急管理员登录」；每次成功登录都会向订阅渠道推送安全事件，成功和失败尝试均记录 `auth.break_glass_login` 审计。通知发送状态可在推送记录中查看。

DaMail 不提供带默认密码的预置账户：共享的默认凭据容易被遗忘或猜中，会成为所有实例共有的攻击入口。应急账户由部署方按需创建并自行保管密码，无需新增环境变量。未标记任何账户时，原有登录与单人使用方式保持不变。


## 地址与配置

地址基于现有 `PUBLIC_URL`。假设身份源 URL 标识为 `company`：

| 用途 | 地址 |
| --- | --- |
| 回调 / Redirect URI | `https://mail.example.com/api/auth/sso/company/callback` |
| Back-channel logout | `https://mail.example.com/api/auth/sso/company/backchannel-logout` |
| 登出返回地址 | `https://mail.example.com/` |
| SCIM 基础 URL | `https://mail.example.com/scim/v2` |

设置页展示回调与登出地址，支持复制。请在身份平台登记完整地址；修改 URL 标识会改变这些地址。「测试连接」只获取 discovery 和 JWKS，不验证 Client Secret。开启成员密码限制前，请使用测试成员完成一次真实登录。

Discovery 地址为 `<issuer>/.well-known/openid-configuration`，返回的 issuer 必须与配置精确一致，包括末尾斜杠。登录使用 Authorization Code + PKCE S256、state 和 nonce。ID Token 支持 RS256、ES256、PS256，拒绝无签名和 HMAC 签名。Discovery/JWKS 缓存五分钟，遇到未知 kid 自动刷新 JWKS。

DaMail 根据 discovery 公布的方式向令牌端点认证客户端。配置了密钥时优先使用 `client_secret_basic`，discovery 未提供 `token_endpoint_auth_methods_supported` 时也默认使用 Basic。每个请求使用一种方式。

| 方式 | 客户端信息的发送位置 |
| --- | --- |
| `client_secret_basic` | Client ID 和 Secret 只放在 HTTP `Authorization: Basic` 请求头。 |
| `client_secret_post` | 表单中发送 `client_id` 和 `client_secret`。 |
| `none` | 公共客户端留空密钥，表单中只发送 `client_id`。 |

新建公共客户端时留空密钥即可。编辑已有密钥的身份源时，留空会保留密钥。要切换到公共客户端，请选择「清除已保存的密钥，改用公共客户端」。更改 Issuer 或 Client ID 时，须重新填写密钥或明确清除已有密钥。

只有管理员可以配置身份端点。请求使用项目已有的限时、限响应大小 HTTP 客户端，并明确允许访问内网身份源。除本机/内网 IP、单段服务名及 `.local` 域名外，要求 HTTPS。内网 DNS 名称也可使用 HTTPS。请求不跟随重定向。配置身份源意味着信任该源提供的内网端点，请使用可信 IdP。

## SSO 会话有效期

在「设置 → 单点登录」中，可为每个身份源设置 **SSO 会话有效期**。默认 30 天，管理 API 接受 300 至 2,592,000 之间的整数秒数。新设置从下次登录起生效，已有会话按原时间到期。

在 SSO 会话中修改本地密码会保留原会话的到期时间。会话到期时，邮件事件流和助手对话流会断开。MCP 使用网页会话时受同一期限约束，独立签发的 API Key 和 OAuth 令牌按各自的规则校验。

DaMail 会话到期后，用户需通过身份源重新登录。如果身份源会话仍然有效，通常可以无感完成。身份源不支持 Back-Channel Logout 时，建议使用较短的有效期，例如 8 到 12 小时。

## Scope、Claim 和角色

默认请求 `openid profile email`。用户名、邮箱、姓名、群组 claim 默认分别为 `preferred_username`、`email`、`name`、`groups`。支持 `profile.groups` 这样的点分嵌套路径，同名完整 claim 优先。用户 subject 始终使用校验后的 ID Token `sub`，不可改成邮箱或其他 claim。

缺少必要资料时调用 UserInfo，并要求返回的 `sub` 与 ID Token 一致。两者重叠时以 ID Token 为准。默认要求邮箱已验证：必须有布尔值 `email_verified: true`；身份源不提供该属性时，需要管理员明确决定是否关闭这一要求。邮箱域名限制要求验证邮箱，登录和绑定时按完整域名匹配。

如果身份源的 `email_verified` 始终返回 `false`，请在身份源侧通过应用授权控制准入，并在 DaMail 关闭「要求邮箱已验证」、留空「允许的邮箱域名」。DaMail 按身份源和 subject 匹配已有账户，仅声明相同邮箱无法自动绑定并接管已有账户。

JIT 默认创建 member。默认角色只影响新建的 JIT 用户。配置了管理员群组时，每次 SSO 登录都同步角色：命中为 admin，未命中为 member；群组列表为空则保留已有角色。若同步会降级最后一个可用管理员，本次登录被拒绝。主动绑定身份不会改变当前账户角色。

「禁止成员使用密码登录」同时约束普通登录与 MCP OAuth 的密码登录。管理员始终保留密码应急入口，但不会自动给纯 SSO 管理员创建密码：请保留一个拥有已知密码的本地管理员。

支持密码登录的账户可由管理员[重设密码](/zh/docs/teams/#重设成员密码)。重设会撤销原有会话、API Key 和 AI 授权。管理员设置的初始密码和临时密码均须在登录后修改。SCIM 或 JIT 创建的纯 SSO 账户通过身份源恢复访问。

## 用户匹配与绑定

匹配键是 `(provider, sub)`。**绝不只凭相同邮箱绑定已有本地账户。** 邮箱可能被重新分配，也可能由身份源错误声明；按邮箱自动绑定会导致账户接管。

- 已有用户在 **账户设置 → SSO 身份** 主动发起绑定，并在身份平台完成认证。
- 管理员在 **成员** 页填入精确 subject，预绑定身份。
- 找不到绑定时，开启 JIT 才会创建独立账户；忽略大小写后重名或命中保留名时自动加后缀，密码使用不可登录的随机标记。
- 解绑后必须仍有可用密码或另一已启用的身份源；解绑会撤销旧会话，并阻止 JIT 重新使用该 subject。管理员可显式重新绑定。删除身份源时也对所有受影响用户检查剩余登录方式。
- 已绑定身份或签发 SCIM 令牌后，身份源 Issuer 和 Client ID 固定；切换身份命名空间应新建身份源。

管理员只能为已停用的成员，或从未登录且名下没有邮箱的新预配置账户绑定身份。其他成员在「账户设置 → SSO 身份」自行绑定。管理员绑定和解绑都会写入成员的安全记录。应急管理员须先解除保护才能修改身份。

SCIM 新增 subject 或更改、清除 `externalId` 也须满足上述条件，否则返回 `409 identity_bind_requires_unclaimed`。已绑定的 subject 仍不可通过 SCIM 替换。账户管理、SCIM、登录时的分组降级、停用或删除身份源及解绑身份，都须保留至少一位已启用且能登录的管理员。可用方式包括本地密码，或绑定到已启用身份源的身份。

## JIT 和 SCIM 如何选择

首次登录时才需要开户，选择 **JIT**。需要由人事或平台提前开户、及时停用离职员工，选择 **SCIM**。两者可以同时启用；若成员资格必须由平台统一控制，请关闭 JIT。

创建 SCIM 令牌时指定身份源。请求使用 `Authorization: Bearer <token>` 与 `Content-Type: application/scim+json`。令牌只能管理所属身份源已同步的账户，轮换令牌后仍能管理同一批用户；不能按用户名/邮箱收编本地账户，不能修改管理员角色，也不能管理其他源的用户。吊销后后续请求立即被拒绝。

支持的最小子集：

| 资源 | 操作 |
| --- | --- |
| `ServiceProviderConfig`、`ResourceTypes`、`Schemas` | GET |
| `Users` | GET 列表、POST |
| `Users/{id}` | GET、PUT、PATCH、DELETE |

列表支持 `userName eq "alice"`（大小写不敏感）、`externalId eq "staff-42"`，以及从 1 开始的 `startIndex`、最大 200 的 `count`。`count=0` 只返回总数。PATCH 支持已实现资料属性的 add/replace/remove、替换 active/userName/name/emails、无 path 的对象值、`name.givenName` 和 `emails[type eq "work"].value` 等路径，兼容字符串布尔值与不区分大小写的 op。不实现 Groups、bulk、排序、ETag 或改密码。Groups 返回 501，也不在 ResourceTypes 中声明。

预建账户要在首次 SSO 时匹配，需携带精确 OIDC subject 扩展，或由管理员提前绑定：

```json
{
  "schemas": [
    "urn:ietf:params:scim:schemas:core:2.0:User",
    "urn:damail:params:scim:schemas:extension:oidc:2.0:User"
  ],
  "userName": "alice",
  "externalId": "staff-42",
  "active": true,
  "emails": [{ "value": "alice@example.com", "primary": true }],
  "urn:damail:params:scim:schemas:extension:oidc:2.0:User": {
    "subject": "the-exact-oidc-sub-for-this-client"
  }
}
```

`externalId` 单独保存，不会被当作 subject。扩展绑定到当前令牌所属的身份源；已绑定的 subject 不能通过 SCIM 改写，纠错应使用身份管理。

### SCIM curl 示例

在 Bash 中使用专用测试令牌。基础地址以「设置 → 用户同步（SCIM）」显示的值为准。请求头通过标准输入传给 curl，命令参数里不会出现令牌。

```bash
set -euo pipefail
set +x
SCIM_BASE=https://mail.example.com/scim/v2
read -rsp 'SCIM 令牌：' SCIM_TOKEN
printf '\n'
scim() {
  curl --disable --silent --show-error --fail-with-body \
    --header @- --header 'Content-Type: application/scim+json' \
    --write-out '\nHTTP %{http_code}\n' "$@" <<< "Authorization: Bearer $SCIM_TOKEN"
}

scim --request POST "$SCIM_BASE/Users" --data-binary '{
  "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
  "userName": "scim-test-alice", "externalId": "scim-test-42", "active": true
}'

scim --get "$SCIM_BASE/Users" --data-urlencode 'filter=userName eq "scim-test-alice"'

read -rp '请输入 POST 或 GET 返回的用户 id：' SCIM_USER_ID
scim --request PATCH "$SCIM_BASE/Users/$SCIM_USER_ID" --data-binary '{
  "schemas": ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
  "Operations": [{"op": "replace", "path": "active", "value": false}]
}'
unset SCIM_TOKEN
```

POST 返回 `201` 和用户对象，`id` 为字符串。筛选 GET 返回 `200`，`totalResults` 为 `1`，`Resources` 包含该用户。PATCH 返回 `200` 和 `active: false`。如需让用户通过 SSO 登录，创建时加上前述 OIDC subject 扩展。

遇到 `401` 时检查令牌和基础地址。若收到 `409` 且 `scimType` 为 `uniqueness`，先查询用户再重试创建。遇到 `404` 时确认该 ID 属于令牌所绑定身份源预配的用户。SCIM 错误 JSON 包含字符串 `status`、`detail` 和可选的 `scimType`。

## 停用、删除与登出

`active=false` 设置 `disabled_at`，撤销浏览器会话，阻断 API Key 和 OAuth 访问，撤销 OAuth 授权，并停止邮箱同步。邮件数据保留。重新启用后可重新登录，但旧浏览器会话、已撤销 OAuth 授权不会恢复；API Key 在重新启用后恢复可用，沿用成员管理语义。

DELETE 默认只停用成员。开启「SCIM DELETE 物理删除用户」后，只有名下没有邮箱的成员才能被永久删除。仍有邮箱时返回 SCIM 错误 `409 member_has_accounts`，请先在「设置 → 成员」移交邮箱。两种模式都不能停用或删除最后一位可用管理员。

如果当前会话来自 SSO 且 discovery 提供 `end_session_endpoint`，退出时可选择同时退出身份源。仅退出 DaMail 也会撤销 DaMail 会话。请在身份源登记登出返回地址。DaMail 使用 `client_id` 发起身份源登出，请确认身份源支持并能让用户确认。

Back-channel logout 验证签名、issuer、audience、近期 `iat`、有效的 `exp`、唯一 `jti`、标准 logout event，以及 `sub` 或 `sid`。带有 nonce 或重复 `jti` 的令牌会被拒绝。DaMail 退出该身份源下匹配的会话。有 `sid` 时，范围限定为该 IdP 会话。密码会话和其他身份源的会话继续有效。

## Keycloak 配置示例

在目标 realm 创建 OpenID Connect 客户端，开启授权码流程和客户端认证，要求 PKCE S256，登记精确回调与登出返回地址。将 realm issuer、Client ID、Secret 填入 DaMail。需要角色同步时添加 groups mapper，并配置客户端 Backchannel Logout URL。要求邮箱已验证前，应确认用户已完成邮箱验证。具体界面见 [Keycloak 管理指南](https://www.keycloak.org/docs/latest/server_admin/)。

Issuer 示例为 `https://identity.example.com/realms/company`。群组路径必须匹配该 realm 实际输出。如使用独立的 SCIM 同步服务或适配器，请确保它提交的 subject 与 Keycloak 向该客户端签发的 `sub` 一致。

## Microsoft Entra ID 配置示例

创建单租户 Web 应用注册，添加 DaMail 回调地址并创建客户端密钥。在应用注册的「终结点」中打开该租户的 OpenID Connect 元数据文档，将其中的 `issuer` 原样填入 DaMail，Client ID 使用 Application (client) ID。选择租户专属的 v2.0 终结点，避开 `common` 和 `organizations`。请求 `openid profile email`，并配置租户实际提供的属性。参考 [Microsoft OIDC 文档](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc)。

先检查真实 ID Token，再启用邮箱和群组规则。租户未提供 `email_verified` 时，可以通过可信身份代理补充已验证声明，或明确关闭该身份源的验证要求。若 groups 返回对象 ID，请填对象 ID。DaMail 不会向 Microsoft Graph 查询群组超限结果，请提供完整 groups，或关闭角色同步。

在企业应用的 SCIM 预配配置中，将 Tenant URL 填为 SCIM 基础地址（例如 `https://mail.example.com/scim/v2`），Secret Token 填为 DaMail 生成的令牌。只映射支持的用户属性，关闭群组同步。参考 [Microsoft SCIM 配置指南](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups) 和 [属性映射](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/customize-application-attributes)。

**不能默认把 Entra `objectId`/`oid` 当作 OIDC `sub`。** 目录对象 ID 可写入 `externalId`。只有与 `sub` 实际一致才可映射到 subject 扩展，否则需可信集成/身份代理提供此客户端的真实 subject，或管理员预绑定。SCIM 无法从邮箱或目录对象 ID 推导应用专属 subject。未绑定 subject 时请关闭 JIT，避免生成另一个独立账户。

## 身份源对接清单

1. 发布精确 issuer、discovery 和 JWKS；签名使用 RS256、ES256 或 PS256，轮换时新旧密钥重叠发布。
2. 登记回调和登出地址；支持授权码、PKCE S256、nonce 和 state，提供稳定的客户端 subject、正确 aud、iat、exp。
3. 提供配置的资料 claim；启用相应策略时提供真实邮箱验证状态与完整群组。UserInfo 与 ID Token 的 sub 必须一致。
4. 决定 JIT、SCIM 或二者共同负责开户；SCIM 使用专用、可轮换且归属于指定身份源的令牌。
5. 员工编号映射为 externalId；真实 OIDC sub 另写 subject 扩展，不按邮箱推断身份。
6. 用测试成员验证开户、过滤查询、改名、资料 PATCH、停用、重新启用与删除；检查停用后访问被拒绝且同步停止。
7. 配置签名 back-channel logout，验证重放被拒绝；需要时提供 RP-initiated logout。
8. 保留本地密码管理员应急。启用成员纯 SSO 登录前，验证未配置身份源时的原有行为。

参阅 [OAuth 2.0](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1)、[OIDC Discovery](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata)、[OIDC Core](https://openid.net/specs/openid-connect-core-1_0.html)、[OIDC Back-Channel Logout](https://openid.net/specs/openid-connect-backchannel-1_0.html)、[SCIM 协议](https://www.rfc-editor.org/rfc/rfc7644)。
