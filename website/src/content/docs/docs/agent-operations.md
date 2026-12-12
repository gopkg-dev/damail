---
title: Operating DaMail with an AI agent
description: Install, back up, upgrade, roll back, manage members and diagnose DaMail from a terminal or browser.
---

Use Bash on the deployment host with Docker Compose v2 or later, curl 7.76 or later and jq. After installation, run commands from the DaMail directory containing `docker-compose.yml` and `.env`. The official services are `app` and `db`. Run each block in order and stop at the first error. Keep shell tracing off.

Keep `MASTER_KEY`, temporary passwords and tokens out of logs, command history, tickets and conversation transcripts. Enter credentials through a private browser or terminal and use an approved secret store for handoff. Treat the backup directory as sensitive as well: its database and volume contain mail, and its `.env` contains the encryption key.

## Fresh install

From the parent directory for a new installation:

```bash
set -euo pipefail
set +x
docker compose version
docker info >/dev/null
test ! -e damail
installer=$(mktemp)
curl -fsSL https://damail.app/install.sh -o "$installer"
DAMAIL_LANG=en DAMAIL_DIR=damail sh "$installer"
rm -f "$installer"
cd damail
docker compose ps
```

Expect `app` and `db` to be running. Both should become healthy. Wait for the installer to report success. If it fails, check the last 100 lines from `docker compose logs --tail 100 app db` in the install directory. Resolve image pull failures, a port conflict or a database startup failure before continuing.

Run the readiness checks below with `SETUP=true`. Then open <http://localhost:8787> and create the first administrator in the browser. Verify by signing in and repeating the checks with `SETUP=false`. A remote installation needs its own public URL and HTTPS reverse proxy configuration. Follow the [Quick start](/docs/quick-start/) guide for those settings.

### Verify readiness

Set `BASE_URL` to the address you want to verify. Use `SETUP=true` for a fresh database before creating the first admin, and `SETUP=false` for an initialized instance. These requests are anonymous, so `user` is `null`.

```bash
set -euo pipefail
BASE_URL=http://localhost:8787
SETUP=false
curl -fsS --retry 12 --retry-all-errors --retry-delay 2 --max-time 5 \
  "$BASE_URL/healthz" | jq -e '.ok == true'
curl -fsS --max-time 5 "$BASE_URL/api/auth/status" |
  jq -e --argjson setup "$SETUP" '(.needsSetup == $setup) and (.user == null)'
```

Each check prints `true`. `/healthz` checks HTTP availability, while `/api/auth/status` also queries PostgreSQL. If either fails, check the app and database logs. If an upgrade unexpectedly reports `needsSetup: true`, verify the Compose project and database before creating any user.

## Upgrade with a backup

Use one maintenance window for the three backups. Stop `app` before creating them so the database and `/data` agree. Pause other writers, including the admin CLI, until the backup completes. The database service stays up.

### Back up and tag the running image

Run this from the existing Compose project. Keep the printed backup directory path for rollback.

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
printf 'Backup directory: %s\n' "$BACKUP_DIR"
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

Expect a nonzero count of `TABLE DATA` entries, a readable archive, a nonempty private `.env` backup and a local rollback image tag. `pg_restore -l` checks the archive catalog. Restoring to a disposable database is the full restore test. If any backup step fails, diagnose it before updating. If you need to end the maintenance window afterward, `docker compose start app` resumes the old container before any upgrade has run.

### Pull, start and verify

Set `DAMAIL_VERSION` in `.env` to the intended release tag. Keep the same `MASTER_KEY` and PostgreSQL settings. From the same project:

```bash
set -euo pipefail
docker compose config --images
docker compose pull app
docker compose up -d app
docker compose logs --tail 100 app
```

Confirm that `config --images` lists the intended app tag before pulling. In the new container's logs, look for `[db] 迁移完成` (migrations finished) and `[http] DaMail 已启动` (HTTP started). With sync enabled, `[sync] 已启动 N 个账户的同步` reports how many eligible mailbox workers started. Zero is valid for a new install. These startup messages are written in Chinese in all locales. If the messages have not appeared yet, check again after the container starts or inspect the restart loop with `docker compose ps -a`.

Run the readiness checks with `SETUP=false`. Then sign in as an existing user and confirm that their mailboxes and messages are present. A successful start confirms migration execution. The migration query below confirms the recorded version count. If the checks continue to fail after inspecting logs, use the rollback procedure.

### Roll back the image, database and data together

Rollback replaces the current database and `/data` with the selected backup. Writes after the snapshot, including mail state and account changes, will be lost from DaMail. Have the operator confirm the backup and the data loss before proceeding. Use the same Compose project and restore all three backups before starting the old image. The older image needs its matching database schema.

Replace the first path with the one printed during backup. The `.env` backup is restored with the locally tagged image version pinned so later restarts use the same image.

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

`pg_restore --create` recreates the archive’s `damail` database via the `postgres` maintenance database. If it reports active connections, stop those clients and retry the restore. If restoring either archive fails, keep the app stopped and resolve the failure before retrying. After restart, check readiness with `SETUP=false` and verify the login and mailboxes. Compare the migration count with `migrations-before` in the selected backup directory.

## Add members, configure SSO and issue a SCIM token

| Task | Action | Verify and troubleshoot |
|---|---|---|
| Add a member | With member password sign-in enabled, open **Settings → Members → Add member** in an administrator browser session. Enter the username and an initial password of 8–200 characters, select **Member**, and save. For SSO-only members, provision through JIT or SCIM. | The new user appears in the list. In a separate browser session, confirm the local user is prompted to change the password before accessing their own mailboxes. For a duplicate username, find the existing member first. Leave member password sign-in enabled until a manually added user has changed their initial password. |
| Configure SSO | Open **Settings → Single sign-on**. Create an OIDC provider with its issuer, client ID and secret if required. Register the exact callback URL shown by DaMail with the IdP, enable the provider, and choose JIT only if first-login provisioning is intended. | **Test connection** reports a signing-key count. Verify a full sign-in with a test member in a separate session before restricting member password login. If testing fails, check discovery, exact issuer and DaMail’s access to the JWKS endpoint. For sign-in failures, also check the client secret, callback and configured claims. |
| Issue a SCIM token | Open **Settings → User provisioning (SCIM) → Create token**. Name the token, select its provider and save. Copy the one-time token directly into the provisioning client's secret field and use the displayed base URL. | Request `GET /scim/v2/ServiceProviderConfig` with the token. Expect HTTP 200 and `patch.supported: true`. On 401, check the URL, token and revocation status. Issue a replacement if the one-time token was lost. |

To check a SCIM token without changing any users, substitute the displayed base URL and run:

```bash
set -euo pipefail
set +x
SCIM_BASE=https://mail.example.com/scim/v2
read -rsp 'SCIM token: ' SCIM_TOKEN
printf '\n'
curl --disable -fsS --header @- "$SCIM_BASE/ServiceProviderConfig" \
  <<< "Authorization: Bearer $SCIM_TOKEN" | jq -e '.patch.supported == true'
unset SCIM_TOKEN
```

Expect `true`. Use the [SSO and SCIM guide](/docs/sso-scim/) for claims and policy settings. Its [curl examples](/docs/sso-scim/#scim-curl-examples) show how to create a test user, filter by username and disable the user. [Member and identity endpoints](/docs/rest-api/#member-and-identity-management) describe the web session API.

Pre-bind only disabled members or new accounts with no sign-ins or mailboxes. On `409 identity_bind_requires_unclaimed`, ask the member to link their identity. Before disabling a provider, unlinking an identity or changing roles, verify that an active administrator can still sign in. Let new members review the AI provider and host and decide whether to enable automatic analysis.

## Offboard a member

Follow **Disable → Transfer → Delete (optional)**. Disabling ends the member’s sessions and prevents administrators from silently taking over an active mailbox. Handovers between active members are planned through [sharing and delegation (upstream issue #37)](https://github.com/gopkg-dev/damail/issues/37). Administrators cannot perform them on members’ behalf.

Verify the departing member, business mailbox list and active recipients. Review pending approvals and scheduled sends. Back up data according to retention requirements.

1. **Disable** the departing member in **Settings → Members**. Check that the provisioning source will keep the member disabled. SCIM DELETE disables by default.
2. **Transfer** each mailbox with **Transfer mailbox**. If you receive `409 source_member_active`, check the member’s status again. Verify `from`, `to` and `email` in each `account.transfer` audit entry. Have the recipient check past mail, labels, drafts, follow-ups, sync and notification channels. Update provider credentials and authorizations as needed.
3. **Delete (optional)**. The previous owner stays disabled. Confirm the mailbox count is zero before deleting the member or retrying SCIM hard deletion. If you receive `409 member_has_accounts`, transfer the remaining mailboxes first. To transfer all mailboxes to one recipient and remove the member in one transaction, choose **Delete → Transfer to another member** after disabling the owner.

On `409 account_sending`, retry after delivery finishes. Check the administrator audit log and have the recipient review their security history in **Account settings**. Changes recorded during deactivation appear on reactivation. Check personal analysis scopes after transfers or deletions. Removing the last selected mailbox switches off automatic analysis.

## Recover an administrator

List administrators, confirm the exact username, then run recovery in a private terminal. Replace `rescue-admin` with the intended username. An unknown username creates a new administrator. Recovery enables the account and ends old sessions, revoking API keys and OAuth grants by default. Use `--keep-credentials` only if those credentials should survive. They remain blocked until the password change.

```bash
docker compose exec -T app node dist/index.js admin list --json
docker compose exec -T app node dist/index.js admin recover rescue-admin
```

Expect a temporary password shown once. Use it to sign in and set a new password. Verify that **Settings → Members** opens and that a pre-recovery session no longer works. If the application container is down but the database is running, use `docker compose run --rm --no-deps -T app node dist/index.js admin recover rescue-admin`. For an operation error, check database availability, configuration and migration state before retrying. CLI recovery works independently of OIDC and leaves an existing break-glass flag in place.

### CLI output and exit codes

`docker compose exec -T app node dist/index.js admin help` and `admin --help` show usage without accessing PostgreSQL. Add `--json` for automation. In this mode stdout contains one JSON object and human-readable messages go to stderr. Use the exit code and `error` for control flow, since `message` is localized.

| Command with `--json` | Example stdout |
|---|---|
| `admin list --json` | `{"admins":[{"username":"rescue-admin","disabled":false,"breakGlass":false,"sso":false}]}` |
| `admin recover rescue-admin --json` | `{"username":"rescue-admin","created":false,"temporaryPassword":"<one-time value>","credentialsRevoked":true}` |
| `admin protect rescue-admin --json` | `{"username":"rescue-admin","breakGlass":true}` |
| `admin unprotect rescue-admin --json` | `{"username":"rescue-admin","breakGlass":false}` |
| `admin help --json` | `{"usage":"<localized help text>"}` |
| Failure | `{"error":"user_not_found","message":"User not found. Run admin recover first."}` |

| JSON mode exit code | Meaning |
|---|---|
| `0` | Success |
| `1` | Other failure, for example `operation_failed` when connecting to PostgreSQL or running migrations |
| `2` | `invalid_arguments` |
| `3` | `user_not_found` for `protect` or `unprotect` |
| `4` | Protection rule, such as `break_glass_admin_required` or `break_glass_password_required` |

Text mode keeps its original exit behavior with `0` for success and `1` for any failure. The recovery password is sensitive in either format. Capture it only when the tool consuming the result can keep it out of transcripts and logs.

## Troubleshoot

```bash
docker compose ps -a
docker compose logs --tail 200 app db
docker compose exec -T db pg_isready -U damail -d damail
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U damail -d damail \
  -c 'select count(*) from drizzle.__drizzle_migrations;'
docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U damail -d damail \
  -c 'select status, count(*) from accounts group by 1 order by 1;'
```

- **Startup:** Search for `[db] 迁移完成` and `[http] DaMail 已启动`. If they are missing, use the first startup error to check the PostgreSQL service, app configuration or migration. `pg_isready` should report `accepting connections`.
- **Migrations:** Compare the count with the shipped `dist/drizzle/meta/_journal.json` under the app container’s working directory. The journal through `0035_member_security` has 36 entries. If the migration table is missing or the count is low, check that the app is using the intended database and read its migration error. Preserve the journal and backups.
- **Sync:** Search for `[sync]` and check the status counts. The query returns stored mailbox states and can include disabled users’ mailboxes. Compare with connection errors and the relevant owner’s mailbox settings. The startup worker count only includes enabled mailboxes with enabled owners and does not confirm a successful connection.
- **Member recovery:** `[db] 成员变更监听中断，正在重连` indicates an interrupted PostgreSQL listener. Check database connectivity. On reconnect, DaMail closes existing streams and rescans eligible mailboxes. `[sync] 救援后恢复同步失败` indicates that the server could not resume synchronization for a recovered member.
