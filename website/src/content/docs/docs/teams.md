---
title: Teams and multiple users
description: Add team members and understand mailbox ownership, shared settings and capacity.
---

Each person signs in to the same DaMail instance with their own username and manages their own mailboxes.

## Emergency access

DaMail supports multiple administrators. Break-glass administrators count toward the last-active-administrator safeguard. Emergency access has two layers:

- **Server CLI recovery** is always available, without a protected account or a working identity provider. A server operator can create or recover an administrator.
- **Break-glass protection** is optional. It prevents identity provisioning and other web administrators from disabling, demoting, deleting or resetting the account's password. Protected accounts use local passwords even when member password sign-in is disabled. Existing SSO bindings are retained, but SSO sign-in, identity binding changes and SCIM writes are rejected while protected; enabling protection ends existing browser sessions.

Run on the server from the directory containing the official Compose file:

```sh
docker compose exec app node dist/index.js admin list
docker compose exec app node dist/index.js admin recover rescue-admin
docker compose exec app node dist/index.js admin protect rescue-admin
docker compose exec app node dist/index.js admin unprotect rescue-admin
```

`list` shows administrator usernames, disabled status, protection and SSO binding status. `recover` promotes and enables an existing account, or creates an administrator. It generates a strong temporary password and displays it once in the current terminal; passwords cannot be supplied as arguments. Old sessions become invalid, and sign-in requires a password change. API keys and OAuth grants are revoked by default. To retain them explicitly:

```sh
docker compose exec app node dist/index.js admin recover rescue-admin --keep-credentials
```

Retained credentials cannot be used until the password is changed. Recovery preserves the existing protection setting. Account operations and list requests are audited with actor `cli` once the database is available. The CLI only runs database migrations and account operations; it does not start HTTP or mailbox synchronization. The running DaMail server automatically restarts enabled mailboxes after recovery or re-enabling an account in Settings. For accounts without break-glass protection, SSO sign-in with a bound identity becomes available after the temporary password is changed.

For automation, see the [CLI JSON output and exit codes](/docs/agent-operations/#cli-output-and-exit-codes).

In **Settings → Members**, each administrator can enable or remove protection on their own account by confirming their current local password. Use `admin recover` first for an SSO-only account. Server operators can enable or remove protection with `admin protect` and `admin unprotect`.

Keep **1–2 break-glass administrators**, avoid daily use, and store their final passwords offline. Each administrator should subscribe to **Break-glass administrator sign-in** in notification channels. Successful logins send a security event to subscribed channels; both successful and failed attempts write an `auth.break_glass_login` audit record. Check delivery history for notification outcomes.

DaMail does not ship a preset account with a default password: shared default credentials can be forgotten or guessed and become an attack path common to every installation. Operators create recovery accounts as needed and retain their own passwords. No new environment variables are required. Existing sign-in and single-user behavior remain unchanged when no account is protected.


## Add a member

1. Sign in as an administrator and go to **Settings → Members → Add member**.
2. Enter a username and initial password. Choose **Member** for everyday use, or **Administrator** for someone who will manage the instance.
3. Share the DaMail address and initial credentials with the member. DaMail prompts them to set a new password at first sign-in before [adding their mailboxes](/docs/mailboxes/).

Administrators can change roles and enable or disable accounts in **Members**. DaMail keeps at least one active administrator and prevents administrators from deleting their own accounts.

## Account security history

Unread changes appear after sign-in. Mark individual entries as read or open **Account settings** to review earlier changes. The history covers deactivation, reactivation, password resets, administrative changes to sign-in identities and mailbox transfers in both directions. Each entry records the time and actor. Transfers include the mailbox address at the time. A transfer out and back leaves both entries visible.

Administrators can verify their management actions in the audit log. Each affected member has a separate, private history. Subscribe to **Account security changes** on a personal notification channel for alerts. Disabled accounts retain their history and receive no alerts. Permanently deleting the member deletes their personal history.

## Offboarding and mailbox transfers

Each mailbox has one owner at a time. When a member leaves, **disable the member before transferring any mailboxes**. Disabling ends existing sessions, preventing an administrator from silently transferring an active member’s mailbox to themselves to read the mail. Handovers between active members are planned as part of [sharing and delegation (upstream issue #37)](https://github.com/gopkg-dev/damail/issues/37). Administrators cannot perform them on members’ behalf.

1. In **Settings → Members**, disable the departing member.
2. Open their action menu and choose **Transfer mailbox**. Select an active recipient for each mailbox. The previous owner stays disabled.
3. Optionally, choose **Delete** after the handover. If one person will receive all mailboxes, you can also choose **Delete → Transfer to another member** after disabling the owner. Review the list and select the recipient. All transfers and the deletion commit together.

Only choose **Permanently delete all mail** if the mail is no longer needed. This option is also available for active members. Enter the username to confirm the irreversible deletion.

- **Mailbox data** includes connection settings, sending aliases, signatures, past mail, originals, attachments, AI analysis, drafts (including those awaiting approval), scheduled mail, follow-ups and unsubscribe records. Review scheduled mail before handover because it remains scheduled.
- **Labels** match by name in any language, ignoring case. Existing recipient labels take precedence. Otherwise DaMail copies the names, color and descriptions. The previous owner's labels remain available for other mailboxes. Suggestions involving transferred mail are discarded in full.
- **Personal data** stays with its owner, including contact notes, ignored senders, rules, notification channels, API keys and MCP OAuth grants. DaMail removes the mailbox from explicit scopes and disables rules or revokes credentials that lose their last mailbox. All-mailbox scopes follow ownership. The recipient’s existing rules, subscriptions and all-mailbox grants apply to incoming mailboxes.
- **Mailbox order** is personal. Transferred mailboxes leave the previous owner’s list and appear at the end of the recipient’s list in their original relative order. The recipient keeps their existing default sender.
- **Audit records** use `account.transfer`. Recipients can subscribe to **Mailbox transfer** notifications. Disabled members receive no channel notifications. Re-enabling the previous owner does not restore access to transferred mailboxes.

## Reset a member’s password

In **Settings → Members**, open the member’s action menu and choose **Reset password**. Share the temporary password securely. The reset immediately signs out every device, ends live connections, and revokes the member’s API keys and AI authorizations. The member must set a new password before using DaMail, then create new keys and reauthorize their AI clients.

Use **Account settings** and your current password to change your own password. Accounts that sign in exclusively through single sign-on recover access through their [identity provider](/docs/sso-scim/).

## What each role can access

- **Personal settings** belong to the signed-in user. These include mailboxes, rules, labels, notification channels, report settings, the analysis switch and which mailboxes it analyzes, API keys, OAuth grants, language, contact notes and ignored senders.
- **Instance settings** are managed by administrators. These include AI providers, models and API credentials, mail security detection, MCP OAuth configuration, update checks and proxy management. Members can select an existing proxy for their own mailbox.
- **Mailbox data** is scoped to its owner, including for users with the Administrator role. Administrators can see mailbox IDs and addresses for handover. Only owners can read their mail.
- **Personal audit records** are available to their owner. Administrators can also view anonymous authentication failures and instance AI usage.

## Upgrade an existing installation

On startup after the upgrade, DaMail's database migration automatically assigns existing personal data, including mailboxes and their mail, to the first administrator. Back up the database and keep the existing `MASTER_KEY` when following the [upgrade guide](/docs/upgrade/).

If you use DaMail on your own, sign in as usual. The **Members** entry in Settings is available if you need to add more users.

## Who needs to be trusted

The application administrator role grants no direct access to another member’s messages. The trust boundary includes server operators with direct access to the database, mail files and AI channel configuration. With the instance’s `MASTER_KEY`, they can decrypt mailbox credentials. Grant instance management and member deletion privileges only to trusted staff.

Instance administrators choose the AI processor. AI features send the data they need to the configured model endpoint. Automatic analysis starts off for new members. They can review the channel, provider and endpoint hostname under **AI → Mail analysis** before opting in.

## Plan capacity

Docker Compose runs one application process per instance. Transfers use PostgreSQL notifications to invalidate both owners’ mailbox permission caches. Keep one application process and one `app` replica per database. CLI recovery or enabling protection uses PostgreSQL `LISTEN/NOTIFY` to close affected live connections. Recovery also restarts synchronization for the user’s enabled mailboxes.

Each active IMAP mailbox uses one long-lived IMAP IDLE connection. A few hundred mailboxes is a reasonable deployment size on a suitably provisioned host. For larger deployments, evaluate concurrent connections, open-file limits, mailbox provider limits, and the workload from synchronization and analysis on the intended host.
