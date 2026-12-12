<div align="center">

<img src="website/public/favicon.svg" width="80" height="80" alt="DaMail logo" />

# DaMail

**All your mailboxes on your own server, ready for AI agents.**

DaMail is a self-hosted mail hub. It syncs every mailbox you own into one place and adds AI triage and automation.<br />
AI agents get scoped, auditable access to it through MCP and a REST API.

<sub>The name sounds like <i>dame</i> (だめ), Japanese for “nope”: no agent sends a single email without your OK, given per email or by granting it <code>send</code>.</sub>

[![Release](https://img.shields.io/github/v/release/gopkg-dev/damail?sort=semver&color=1677ff)](https://github.com/gopkg-dev/damail/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/gopkg-dev/damail/release.yml?label=build)](https://github.com/gopkg-dev/damail/actions/workflows/release.yml)
[![Docker image](https://img.shields.io/badge/ghcr.io-gopkg--dev%2Fdamail-2496ED?logo=docker&logoColor=white)](https://github.com/gopkg-dev/damail/pkgs/container/damail)
[![License: MIT](https://img.shields.io/github/license/gopkg-dev/damail?color=green)](LICENSE)

[Website](https://damail.app/) · [Documentation](https://damail.app/docs/) · [Changelog](https://github.com/gopkg-dev/damail/releases) · [简体中文](README.zh-CN.md)

</div>

---

## Why DaMail

- **One inbox for every account.** DaMail works with Gmail, Outlook, iCloud, QQ Mail, NetEase 163, Tencent and Alibaba business mail, and any IMAP server. Mail syncs in real time and is threaded and searchable. Changes you make are written back to the mail server.
- **AI that works for you.** It can sort mail, set priority, write summaries and pull out codes, bills and to-dos. It uses the model you choose: Claude, OpenAI (Chat Completions or Responses API), any OpenAI-compatible API, or a local model. AI is off by default.
- **Agents get only the access you grant.** Claude Duet, ChatGPT dots, Grok Bot, Meta Muse, Claude Code, Cursor and other agents use credentials issued by DaMail. Each credential covers only the permissions and mailboxes you pick. By default, mail an agent writes waits for your approval.
- **Your data stays with you.** You host it yourself. Mailbox credentials are encrypted with your own master key. HTML mail renders in a sandbox with remote images blocked. No third-party service sits in between.

## Features

| | |
|---|---|
| **Mail** | IMAP IDLE push, Microsoft Graph, threading, cross-folder dedup, CJK-friendly search, rich-text compose, sending aliases, signatures, undo send, scheduled send |
| **Teams** | Separate logins, private mailboxes per user, administrator-managed membership, OIDC/SCIM |
| **Phishing detection (Beta)** | Checks mail offline by default, with optional AI analysis. Review alerts in the Risky view and confirm before opening flagged links. Legitimate mail can trigger warnings. |
| **AI** | Mail analysis (category, priority, needs-reply, summary, extracted info), custom labels suggested from your mail, natural-language search, a chat assistant that cites sources, one-click translation, token usage and cost tracking |
| **Automation** | Inbox rules with AI conditions and dry runs, notifications to Bark, WeCom, DingTalk, Feishu, Telegram or a webhook, daily and weekly reports, mail stats, awaiting-reply tracking, follow-up reminders |
| **Subscriptions** | Find newsletters you rarely open, sorted by open rate, and unsubscribe in one click (RFC 8058) without visiting the sender's site |
| **Open API** | MCP server (Streamable HTTP), REST API, scoped API keys, MCP OAuth for ChatGPT and other clients, HMAC-signed webhooks, audit log |

## Quick start

You need a machine with Docker and Docker Compose. Then run:

```bash
curl -fsSL https://damail.app/install.sh | sh
```

The installer asks which language to use (简体中文 or English). It then creates `damail/`, downloads `docker-compose.yml`, writes a `.env` with a random `MASTER_KEY` and database password, and starts DaMail. Open <http://localhost:8787> to create the admin account and add your first mailbox.

If you already have a domain, pass it in:

```bash
curl -fsSL https://damail.app/install.sh | DAMAIL_PUBLIC_URL=https://mail.example.com sh
```

**Back up `damail/.env`.** Its `MASTER_KEY` encrypts your mailbox credentials. Before upgrading, also back up PostgreSQL and the `/data` volume. DaMail runs migrations on startup. [Backup and rollback steps](https://damail.app/docs/agent-operations/#upgrade-with-a-backup)

The [quick start guide](https://damail.app/docs/quick-start/) covers installer options, manual setup with Docker Compose, HTTPS and reverse proxies.

## Teams & multiple users

Run one DaMail instance with an account for each person. Mailboxes are private by default. Owners can delegate reading, organizing, drafting and review, or sending to individual members. The administrator role grants no additional mail access.

**Single-user installs need no new configuration.** The upgrade assigns existing data to the first administrator automatically. With the existing `MASTER_KEY`, sign-in, API keys and OAuth grants continue to work.

| Area | Administrator | Member |
|---|---|---|
| Mail and personal settings | Own mailboxes, rules, labels, notifications, reports, API keys and OAuth grants | Same, within their own account |
| Members and identity | Add, disable and remove members, assign roles, reset eligible passwords, and configure OIDC and SCIM | Manage their own sign-in and linked identities |
| Instance settings | Manage shared AI models and credentials, mail security, proxies, MCP OAuth and updates | Use shared features and select an existing proxy for their own mailboxes |

| Account creation | When to use it |
|---|---|
| Admin creates accounts in Settings → Members | Small teams or accounts using local passwords. Members change the initial password on first sign-in. |
| OIDC just-in-time (JIT) | Create an account on the first successful SSO sign-in. |
| SCIM | Provision accounts before sign-in and disable them from a directory or HR platform. |

For emergency access, run `docker compose exec app node dist/index.js admin recover <username>` on the server. It displays a temporary password once and requires a password change at sign-in.

The server operator must be trusted. Mailbox credentials share one instance-wide `MASTER_KEY`. Run one `app` process per database. Mailbox scope caching is process-local. PostgreSQL `LISTEN/NOTIFY` tells the app to close affected live connections after CLI recovery or enabling break-glass protection.

[Teams guide](https://damail.app/docs/teams/) · [SSO & SCIM](https://damail.app/docs/sso-scim/)

## Connect an AI agent

On a shared instance, each member creates API keys or grants OAuth access from their own account. Select shared mailboxes explicitly. Agents can only perform actions allowed by both the credential and the current mailbox grant.

1. In DaMail, go to **Settings → API keys** and create a key.
2. Choose its permissions (`read`, `organize`, `draft`, `send`, `automation`) and the mailboxes it can use.
3. Add DaMail to your client as shown below.

**Claude Code**

```bash
claude mcp add --transport http damail https://mail.example.com/mcp \
  --header "Authorization: Bearer dm_xxx"
```

**Claude Desktop, Cursor and other MCP clients**

```json
{
  "mcpServers": {
    "damail": {
      "type": "http",
      "url": "https://mail.example.com/mcp",
      "headers": { "Authorization": "Bearer dm_xxx" }
    }
  }
}
```

**ChatGPT** connects through OAuth. Add `https://mail.example.com/mcp` as a custom connector, sign in to DaMail, and choose permissions and mailboxes on the consent page. Setup details are in [ChatGPT and OAuth](https://damail.app/docs/oauth/).

**AI assistants.** Proactive assistants such as **Claude Duet**, **ChatGPT dots**, **Grok Bot** and **Meta Muse** connect the same way, through their custom connector settings with OAuth. Once connected they can brief you on new mail, flag what needs a reply and draft answers for your approval. Setup for each assistant is in [AI assistants](https://damail.app/docs/assistants/).

API keys only expose tools within their permissions; over OAuth, all OAuth-scoped tools are listed for step-up authorization, and the server checks granted scopes on every call. Here is what happens when an agent sends the same test email with and without `send`:

| | Without `send` | With `send` |
| --- | --- | --- |
| Allowed tools | `request_send` | `request_send` and `send_draft` |
| What happens | The email goes to **Drafts → Awaiting approval** and is sent only after you approve it on the web | The email is sent after `SEND_DELAY_SEC` seconds (10 by default), with no approval step |
| How you stop it | Edit, approve or reject it | Undo it within the delay window |
| Limits | None needed | Over OAuth, each authorization can send at most 10 emails per hour (adjustable in settings, 0 turns direct sending off). API keys have no hourly cap |

Even with `send`, the MCP instructions tell agents to use `request_send` unless you explicitly ask them to send directly.

## Documentation

The full documentation, in English and Chinese, is at **[damail.app](https://damail.app/docs/)**.

Agents can use the [documentation index](https://damail.app/llms.txt) or download the [complete Markdown documentation](https://damail.app/llms-full.txt).

| Topic | Pages |
|---|---|
| Getting started | [Introduction](https://damail.app/docs/) · [Quick start](https://damail.app/docs/quick-start/) · [Configuration](https://damail.app/docs/configuration/) · [Proxies](https://damail.app/docs/proxies/) · [Upgrading](https://damail.app/docs/upgrade/) |
| Using DaMail | [Mailboxes](https://damail.app/docs/mailboxes/) · [Teams](https://damail.app/docs/teams/) · [SSO & SCIM](https://damail.app/docs/sso-scim/) · [Reading & sending](https://damail.app/docs/mail/) · [Subscriptions](https://damail.app/docs/subscriptions/) · [Search syntax](https://damail.app/docs/search/) |
| AI features | [Models](https://damail.app/docs/ai/models/) · [Mail analysis](https://damail.app/docs/ai/analysis/) · [Labels](https://damail.app/docs/ai/labels/) · [AI search](https://damail.app/docs/ai/search/) · [Assistant](https://damail.app/docs/ai/assistant/) · [Translation](https://damail.app/docs/ai/translate/) · [Usage & cost](https://damail.app/docs/ai/usage/) |
| Automation | [Inbox rules](https://damail.app/docs/automation/rules/) · [Notifications](https://damail.app/docs/automation/notifications/) · [Reports & stats](https://damail.app/docs/automation/reports/) · [Follow-ups](https://damail.app/docs/automation/follow-ups/) |
| AI agents | [AI assistants](https://damail.app/docs/assistants/) · [MCP](https://damail.app/docs/mcp/) · [ChatGPT and OAuth](https://damail.app/docs/oauth/) · [REST API](https://damail.app/docs/rest-api/) · [Agent operations guide](https://damail.app/docs/agent-operations/) |
| Contributing | [Development](https://damail.app/docs/development/) · [Releasing](https://damail.app/docs/releasing/) |

## How it works

```mermaid
flowchart LR
  subgraph Providers
    IMAP[IMAP / SMTP]
    Graph[Microsoft Graph]
  end
  subgraph DaMail
    Sync[Sync & send]
    Jobs[AI analysis · rules · reports]
    API[Web app · MCP · REST API]
  end
  DB[(PostgreSQL)]
  LLM[Model provider<br/>or local model]
  Agents[Claude · ChatGPT · Cursor]
  Notify[Bark · WeCom · DingTalk<br/>Feishu · Telegram · Webhook]

  IMAP <--> Sync
  Graph <--> Sync
  Sync --> DB
  Jobs <--> DB
  Jobs <--> LLM
  Jobs --> Notify
  API <--> DB
  Agents <-->|scoped key / OAuth| API
```

DaMail runs as one Node.js service with PostgreSQL. It ships as a single multi-arch Docker image for `linux/amd64` and `linux/arm64`.

- **Server:** [Hono](https://hono.dev), [Drizzle ORM](https://orm.drizzle.team), [ImapFlow](https://imapflow.com), [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
- **Web app:** React, [Ant Design](https://ant.design), TanStack Query, Vite
- **Storage:** PostgreSQL holds the mail index and settings. A data directory holds raw messages and attachments.

## Development

You need Node.js 22+, pnpm and Docker.

```bash
git clone https://github.com/gopkg-dev/damail.git && cd damail
cp .env.example .env
docker compose -f docker-compose.dev.yml -p damail-dev up -d   # PostgreSQL + GreenMail test mail server
pnpm install
pnpm dev                                                         # API on :8787, web app on :5180
```

```bash
pnpm typecheck   # type-check the server and the web app
pnpm test        # web and server tests (server uses a separate damail_test database)
```

The GreenMail container provides local test accounts, so development never needs a real mailbox. The [development guide](https://damail.app/docs/development/) covers the project layout and test data.

## Contributing

Issues and pull requests are welcome.

- **Bug reports:** include your DaMail version (shown under **About**), your mail provider and the steps to reproduce.
- **Larger changes:** open an issue first so we can agree on the approach.
- **Commits:** follow [Conventional Commits](https://www.conventionalcommits.org), for example `feat(scope): …` or `fix(scope): …`.
- **Docs:** the documentation lives in [`website/`](website/). Doc fixes are as welcome as code.

## Security

Please **do not** report security issues in public issues. Use [GitHub private vulnerability reporting](https://github.com/gopkg-dev/damail/security/advisories/new) instead, and we will reply as soon as we can.

## Community

- [LINUX DO](https://linux.do/)

## License

[MIT](LICENSE)

## Star History

[![Star History Chart](https://api.star-history.com/chart?repos=gopkg-dev/damail&type=date&legend=top-left)](https://www.star-history.com/?repos=gopkg-dev/damail&type=date&legend=top-left)
