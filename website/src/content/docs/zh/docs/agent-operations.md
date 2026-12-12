---
title: 用 AI agent 运维 DaMail
description: 使用命令行或浏览器安装、备份、升级、回滚、管理成员并排查 DaMail。
---

在部署主机上使用 Bash，准备 Docker Compose v2 或更新版本、curl 7.76 或更新版本，以及 jq。安装后，从包含 `docker-compose.yml` 和 `.env` 的 DaMail 目录执行命令。官方 Compose 的服务名为 `app` 和 `db`。按顺序执行各命令块，遇到错误先停下处理，并关闭 shell 跟踪。

请把 `MASTER_KEY`、临时密码和令牌留在受控的私密终端、浏览器或秘密管理工具中，避免写入日志、命令历史、工单或对话记录。备份目录也要按同样的级别保护，数据库和卷内有邮件，`.env` 内有加密密钥。

## 全新安装

从新安装目录的上级目录运行：

```bash
set -euo pipefail
set +x
docker compose version
docker info >/dev/null
test ! -e damail
installer=$(mktemp)
curl -fsSL https://damail.app/install.sh -o "$installer"
DAMAIL_LANG=zh DAMAIL_DIR=damail sh "$installer"
rm -f "$installer"
cd damail
docker compose ps
```

预期 `app` 和 `db` 均运行并进入健康状态。等待安装脚本报告成功。若安装失败，进入安装目录执行 `docker compose logs --tail 100 app db`，先解决镜像拉取、端口冲突或数据库启动问题。

按下节方法以 `SETUP=true` 检查就绪。随后打开 <http://localhost:8787>，在浏览器中创建首位管理员，登录验证后用 `SETUP=false` 再检查一次。远程部署使用自己的对外地址和 HTTPS 反向代理，详见[快速开始](/zh/docs/quick-start/)。

### 检查服务就绪

将 `BASE_URL` 指向要验证的地址。全新数据库在创建首位管理员前用 `SETUP=true`，已初始化实例用 `SETUP=false`。检查请求未登录，`user` 应为 `null`。

```bash
set -euo pipefail
BASE_URL=http://localhost:8787
SETUP=false
curl -fsS --retry 12 --retry-all-errors --retry-delay 2 --max-time 5 \
  "$BASE_URL/healthz" | jq -e '.ok == true'
curl -fsS --max-time 5 "$BASE_URL/api/auth/status" |
  jq -e --argjson setup "$SETUP" '(.needsSetup == $setup) and (.user == null)'
```

两条检查均应输出 `true`。`/healthz` 检查 HTTP 可用性，`/api/auth/status` 还会查询 PostgreSQL。失败时查看应用和数据库日志。若刚升级就出现 `needsSetup: true`，先确认 Compose 项目和数据库，再进行账户操作。

## 带备份的升级

三个备份在同一维护窗口完成。先停止 `app`，使数据库和 `/data` 的快照一致。备份完成前暂停其他写入，包括管理员 CLI。数据库服务保持运行。

### 备份并标记运行中的镜像

在现有 Compose 项目中运行。记下打印的备份目录路径，供回滚使用。

```bash
set -euo pipefail
set +x
umask 077
BACKUP_DIR=$(mktemp -d "$PWD/damail-backup.XXXXXXXX")
app_id=$(docker compose ps -q app)
test -n "$app_id"
old_image=$(docker inspect --format '{{.Image}}' "$app_id")
volume=$(docker inspect --format '{{range .Mounts}}{{if and (eq .Destination "/data") (eq .Type "volume")}}{{.Name}}{{end}}{{end}}' "$app_id")
test -n "$volume"
docker volume inspect "$volume" >/dev/null
rollback_tag="rollback-${BACKUP_DIR##*.}"
docker image tag "$old_image" "ghcr.io/gopkg-dev/damail:$rollback_tag"
printf '%s\n' "$rollback_tag" > "$BACKUP_DIR/image-tag"
printf '%s\n' "$volume" > "$BACKUP_DIR/app-volume"
printf '备份目录：%s\n' "$BACKUP_DIR"
cp .env "$BACKUP_DIR/.env"
test -s "$BACKUP_DIR/.env"
docker compose stop app

docker compose exec -T db pg_dump -U damail -d damail -Fc > "$BACKUP_DIR/backup.dump"
docker compose exec -T db pg_restore -l < "$BACKUP_DIR/backup.dump" > "$BACKUP_DIR/backup.toc"
grep -c 'TABLE DATA' "$BACKUP_DIR/backup.toc"
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U damail -d damail -Atc \
  'select count(*) from drizzle.__drizzle_migrations;' > "$BACKUP_DIR/migrations-before"

docker run --rm -v "$volume:/data:ro" -v "$BACKUP_DIR:/out" \
  alpine tar czf /out/app-data.tgz -C /data .
tar -tzf "$BACKUP_DIR/app-data.tgz" >/dev/null
```

预期 `TABLE DATA` 条目数量大于零，数据卷归档可读，私密的 `.env` 备份非空，且本地存在回滚镜像标签。`pg_restore -l` 校验归档目录，完整恢复验证需将备份还原到一次性测试数据库。任意步骤失败时先修复再升级。如果此时需要结束维护窗口，可在升级前用 `docker compose start app` 恢复旧容器。

### 拉取、启动并验证

将 `.env` 中的 `DAMAIL_VERSION` 设为目标发行标签，保留原来的 `MASTER_KEY` 和 PostgreSQL 设置。在同一个 Compose 项目中运行：

```bash
set -euo pipefail
docker compose config --images
docker compose pull app
docker compose up -d app
docker compose logs --tail 100 app
```

拉取前先确认 `config --images` 显示的应用标签正确。新容器应出现 `[db] 迁移完成` 和 `[http] DaMail 已启动`。启用同步时，`[sync] 已启动 N 个账户的同步` 显示启动的邮箱工作器数量，新实例可能为零。这些启动文案在所有语言环境下均为中文。若日志尚未出现，等容器启动后重查，也可以用 `docker compose ps -a` 检查是否反复重启。

以 `SETUP=false` 检查就绪，再以原有账户登录，确认邮箱和邮件仍在。启动成功表明迁移已执行，可用下文的 SQL 核对迁移记录数量。排查日志后仍无法通过检查时，按下面的步骤回滚。

### 同时回滚镜像、数据库和数据卷

回滚会用所选备份替换当前数据库和 `/data`，快照之后在 DaMail 中的邮件状态、账户等变更会丢失。执行前请让运维人员确认还原点及数据影响。使用同一个 Compose 项目，恢复三项备份后再启动旧镜像。旧镜像需要匹配的数据库结构。

将第一处路径替换为备份步骤打印的路径。恢复 `.env` 时固定为已标记的本地镜像版本，使后续重启继续使用该镜像。

```bash
set -euo pipefail
set +x
umask 077
BACKUP_DIR=/absolute/path/to/damail-backup.XXXXXXXX
rollback_tag=$(cat "$BACKUP_DIR/image-tag")
volume=$(cat "$BACKUP_DIR/app-volume")
test -n "$rollback_tag"
test -n "$volume"
test "$volume" = "$(docker compose config --format json | jq -er '.volumes["app-data"].name')"
test -s "$BACKUP_DIR/.env"
tar -tzf "$BACKUP_DIR/app-data.tgz" >/dev/null
docker image inspect "ghcr.io/gopkg-dev/damail:$rollback_tag" >/dev/null
docker volume inspect "$volume" >/dev/null
docker compose exec -T db pg_restore -l < "$BACKUP_DIR/backup.dump" > /dev/null

docker compose stop app
docker compose exec -T db pg_restore -U damail -d postgres \
  --clean --if-exists --create --exit-on-error < "$BACKUP_DIR/backup.dump"

docker run --rm -v "$volume:/data" -v "$BACKUP_DIR:/in:ro" alpine sh -ec '
  find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar xzf /in/app-data.tgz -C /data
'
awk '!/^[[:space:]]*(export[[:space:]]+)?DAMAIL_VERSION[[:space:]]*=/' \
  "$BACKUP_DIR/.env" > .env.rollback
printf 'DAMAIL_VERSION=%s\n' "$rollback_tag" >> .env.rollback
mv .env.rollback .env
unset DAMAIL_VERSION
docker compose up -d --no-deps --pull never --force-recreate app
docker compose logs --tail 100 app
```

`pg_restore --create` 通过维护数据库 `postgres` 重建归档内的 `damail` 数据库。若报告仍有活跃连接，停止相应客户端后重试。任一归档恢复失败时，保持应用停止，解决原因后重试。重启后以 `SETUP=false` 验证就绪，再检查登录、邮箱，并将迁移记录数量与备份目录内的 `migrations-before` 核对。

## 添加成员、配置 SSO、签发 SCIM 令牌

| 任务 | 操作 | 验证与排障 |
|---|---|---|
| 添加成员 | 确认允许成员使用密码登录，再以管理员打开「设置 → 成员 → 添加成员」。填入用户名和 8–200 字符的初始密码，选择「成员」并保存。仅使用 SSO 的成员通过 JIT 或 SCIM 开户。 | 新账户应出现在成员列表。用独立浏览器会话验证本地用户先改密、再访问自己的邮箱。用户名冲突时先查询现有成员。手动添加的成员完成首次改密前，保持成员密码登录可用。 |
| 配置 SSO | 在「设置 → 单点登录」新增 OIDC 身份源，填写 issuer、Client ID 和需要使用的 Client Secret。在 IdP 注册 DaMail 显示的精确回调地址，启用该身份源，只有需要首次登录自动开户时才开启 JIT。 | 「测试连接」显示签名密钥数量。限制成员密码登录前，用独立会话和测试成员完整登录一次。测试失败时检查 Discovery、issuer 和 DaMail 到 JWKS 的网络。登录失败还应检查 Client Secret、回调和声明配置。 |
| 签发 SCIM 令牌 | 打开「设置 → 用户同步（SCIM）→ 创建令牌」。输入令牌名称，选择关联的身份源后保存。将只展示一次的令牌直接填入同步系统的秘密字段，并使用页面显示的基础地址。 | 用令牌发出 `GET /scim/v2/ServiceProviderConfig`，预期 HTTP 200 和 `patch.supported: true`。遇到 401 时检查地址、令牌及其吊销状态；丢失令牌时签发替代令牌。 |

如只需校验 SCIM 令牌，将基础地址替换为设置页显示的值后运行：

```bash
set -euo pipefail
set +x
SCIM_BASE=https://mail.example.com/scim/v2
read -rsp 'SCIM 令牌：' SCIM_TOKEN
printf '\n'
curl --disable -fsS --header @- "$SCIM_BASE/ServiceProviderConfig" \
  <<< "Authorization: Bearer $SCIM_TOKEN" | jq -e '.patch.supported == true'
unset SCIM_TOKEN
```

预期输出 `true`。OIDC 声明和策略见[单点登录与用户同步](/zh/docs/sso-scim/)。[curl 示例](/zh/docs/sso-scim/#scim-curl-示例)包含创建测试用户、按用户名筛选和停用的命令。网页登录态接口见[成员与身份管理接口](/zh/docs/rest-api/#成员与身份管理接口)。

管理员预绑定仅适用于未登录过且没有邮箱的新账户或已停用成员。收到 `409 identity_bind_requires_unclaimed` 时，请成员自行绑定。停用身份源、解绑或调整角色前，确认仍有一位启用的管理员具备可用登录方式。让新成员核对邮件分析的服务商和接口主机名，自行决定是否开启自动分析。

## 离职交接

按 **停用 → 过户 → 删除（可选）** 的顺序操作。停用会结束成员会话，防止管理员在成员不知情的情况下接管在用邮箱。在职成员之间的交接由后续的[共享与委派设计（上游议题 #37）](https://github.com/gopkg-dev/damail/issues/37)提供，管理员不能代办。

先核实离职成员、业务邮箱清单和已启用的接手人，检查待审批草稿和定时发送计划，按保留要求备份数据。

1. **停用**。在「设置 → 成员」停用原成员，核对同步来源，避免账户被重新启用。SCIM DELETE 默认停用。
2. **过户**。选择「转移邮箱」，为每个邮箱指定接手人。若收到 `409 source_member_active`，请重新核实停用状态。核对每条 `account.transfer` 审计中的 `from`、`to` 和 `email`。请接手人验证历史邮件、标签、草稿、跟进状态、同步和通知渠道。按需更新邮箱服务商凭据和授权。
3. **删除（可选）**。原成员会保持停用。确认其邮箱数为零后再删除或重试 SCIM 物理删除。遇到 `409 member_has_accounts` 时先完成剩余交接。若要一次性移交全部邮箱并删除成员，可在停用后选择「删除 → 转移给其他成员」。

若过户返回 `409 account_sending`，等待正在发送的邮件处理结束后重试。核对管理员审计日志，并提醒接手成员查看「账户设置」的安全记录。原成员停用期间的变更仍会保留，重新启用后可见。过户或删除邮箱后，核对个人自动分析范围。最后一个指定邮箱移除时，自动分析会关闭。

## 应急恢复管理员

先列出管理员，核对确切的用户名，再通过私密终端执行救援。将 `rescue-admin` 替换为目标用户名，用户名不存在时会创建新管理员。救援会启用账户、终止旧会话，并默认吊销 API Key 和 OAuth 授权。确需保留这些凭据时使用 `--keep-credentials`，它们会在用户完成改密后重新可用。

```bash
docker compose exec -T app node dist/index.js admin list --json
docker compose exec -T app node dist/index.js admin recover rescue-admin
```

预期只显示一次临时密码。用它登录并设置新密码，确认能打开「设置 → 成员」，并验证救援前的会话已失效。若应用容器未运行而数据库仍在运行，可执行 `docker compose run --rm --no-deps -T app node dist/index.js admin recover rescue-admin`。操作出错时，先检查数据库可用性、配置和迁移状态再重试。命令行救援独立于 OIDC，并保留已有的应急保护标记。

### CLI 输出与退出码

`docker compose exec -T app node dist/index.js admin help` 和 `admin --help` 都会显示帮助，无需连接 PostgreSQL。自动化请加 `--json`，此时 stdout 只输出一个 JSON 对象，可读提示走 stderr。程序按退出码和 `error` 分支，`message` 会随语言环境变化。

| 命令（带 `--json`） | stdout 示例 |
|---|---|
| `admin list --json` | `{"admins":[{"username":"rescue-admin","disabled":false,"breakGlass":false,"sso":false}]}` |
| `admin recover rescue-admin --json` | `{"username":"rescue-admin","created":false,"temporaryPassword":"<仅显示一次的值>","credentialsRevoked":true}` |
| `admin protect rescue-admin --json` | `{"username":"rescue-admin","breakGlass":true}` |
| `admin unprotect rescue-admin --json` | `{"username":"rescue-admin","breakGlass":false}` |
| `admin help --json` | `{"usage":"<本地化帮助文本>"}` |
| 失败 | `{"error":"user_not_found","message":"用户不存在，请先运行 admin recover。"}` |

| JSON 模式退出码 | 含义 |
|---|---|
| `0` | 成功 |
| `1` | 其他错误，例如数据库连接或迁移失败时的 `operation_failed` |
| `2` | `invalid_arguments`，参数错误 |
| `3` | `protect` 或 `unprotect` 遇到 `user_not_found` |
| `4` | 违反保护规则，例如 `break_glass_admin_required` 或 `break_glass_password_required` |

文本模式沿用原退出码，`0` 成功、`1` 失败。两种格式中的临时密码均为敏感凭据。仅在结果接收工具能让密码留在对话记录和日志之外时采集它。

## 排障

```bash
docker compose ps -a
docker compose logs --tail 200 app db
docker compose exec -T db pg_isready -U damail -d damail
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U damail -d damail \
  -c 'select count(*) from drizzle.__drizzle_migrations;'
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U damail -d damail \
  -c 'select status, count(*) from accounts group by 1 order by 1;'
```

- **启动**。查找 `[db] 迁移完成` 和 `[http] DaMail 已启动`。若没有出现，从首条启动错误排查数据库服务、应用配置或迁移。`pg_isready` 应返回 `accepting connections`。
- **迁移**。将记录数量与应用容器工作目录下的 `dist/drizzle/meta/_journal.json` 核对。截至 `0035_member_security` 的 journal 有 36 条记录。记录少于预期或迁移表不存在时，确认应用连接的是目标库，查看具体迁移报错，保留 journal 和备份。
- **同步**。查找 `[sync]` 并检查各状态数量。SQL 返回存储的状态，可能包含已停用用户的邮箱。结合连接报错和对应所有者的邮箱设置排查。启动的工作器数量只计入启用用户的启用邮箱，连接是否成功需另查。
- **成员救援**。`[db] 成员变更监听中断，正在重连` 表示 PostgreSQL 监听已中断，需检查数据库连通性。重连后 DaMail 会断开存量连接并重扫应同步的邮箱。`[sync] 救援后恢复同步失败` 表示应用未能恢复该成员的邮箱同步。
