---
title: Mail analysis
description: Categorize new mail, set priority, summarize and extract codes, bills and to-dos automatically
---

Automatic analysis produces structured results for new mail in the selected mailboxes. Inbox tags, the Important and Awaiting reply views, AI conditions in inbox rules, reports and the AI assistant all build on them.

Set up a default model and enable AI under [Models](/docs/ai/models/). Then go to **AI → Mail analysis**.

## What you get

| Result | Description |
|---|---|
| Category | Important, work, personal, finance, verification, shipping, notification, social, marketing or spam — every message gets one |
| Labels | Labels you accepted or created under [Categories & labels](/docs/ai/labels/); a message can have several |
| Priority | High / normal / low; high-priority mail shows up in **Important** |
| Needs reply | Messages that need a reply get a **Reply** tag; you can also search with `is:needs-reply` |
| Summary | One sentence on what the message is about and what you need to do |
| Extracted info | Verification codes, amounts, due dates, tracking numbers, to-dos |

Where to see it:

- **Message list**: a category tag on each message; click it to see similar mail
- **Message view**: the **AI summary** card at the top, with the summary, extracted details and the model that produced it
- **Search**: syntax such as `category:finance`, `priority:high`, `is:needs-reply` and `has:code` filters on analysis results — see [Search syntax](/docs/search/)

### Mark as no reply needed

If the AI says a message needs a reply but you don't plan to send one, click **No reply needed** on the AI summary card, or mark it from the right-click menu or under **Needs reply** on the overview. It no longer counts as needing a reply or appears as such in reports, and re-analyzing the message keeps your choice. Click **Restore** to change it back.

## Settings

| Setting | Description |
|---|---|
| Analyze new mail | Turn off automatic analysis of new mail and keep existing results. Manual analysis and other AI features remain available |
| Scope | Only analyze new mail in the selected mailboxes (all by default) |
| Ignored senders | Skip analysis of their messages and leave them out of reports and the overview. Managed in **Contacts**, whole domains supported |
| Default analysis model | Used by all mailboxes unless you choose a custom model |

## Choose a model for a mailbox

Under **Analysis model by mailbox**, click **Change** next to the mailbox. Choose **Custom**, select a channel and one of its saved models, then click **Save**. For Anthropic you can also set reasoning effort. To add a missing model, sync it or enter its name in the channel’s model list under [Models](/docs/ai/models/). Choose **Use default** and save to remove an override.

Automatic analysis, manual re-analysis and backfill use the mailbox setting for classification, labels, summaries and extraction. The automatic scope stays separate. The assistant, translation and reports keep their own settings. Requests still count toward the global budget and the selected channel’s concurrency limit.

If a selected channel or model is removed, the mailbox shows an error. Restore it or select another model. DaMail won't switch to the default channel on its own. Changing settings keeps existing results and never starts a backfill.

Mailboxes using the default can share analysis and AI labels for duplicate messages. Mailboxes with a custom model analyze each copy independently. Returning to the default keeps past custom results separate until you re-analyze the message.

## When analysis runs

Only **new mail arriving in the inbox or junk folder** (dated within the last 3 days) is analyzed automatically. These do **not** trigger it, so you don't burn through credits at once:

- The initial backfill after adding a mailbox
- Folder rebuilds and resyncs
- Moving old mail back to the inbox

[Inbox rules](/docs/automation/rules/) and [notifications](/docs/automation/notifications/) run after analysis finishes, so rules can use the AI results.

Verification codes often land in junk, so new junk mail is analyzed too, but only to push codes (`message.verification`): no inbox rules run, and no received or important notifications go out. The Verification category in the sidebar also counts and lists junk mail; other categories don't.

## Analyze past mail

Mail received before you turned analysis on is not analyzed automatically. Under **Analyze past mail**, choose how many and click **Start**:

- Processes newest first, with progress shown at the top of the page
- **Only adds labels and summaries — no inbox rules, no notifications**
- Already analyzed mail is skipped
- If a mailbox in the batch has an invalid selection, DaMail names it and queues nothing. Fix that selection or narrow the scope before trying again.

## Tuning

- Categories are built in and can't be changed; use [labels](/docs/ai/labels/) for finer distinctions
- Read the prompts sent to the model under **AI → Prompts**
- Too much marketing? Archive it with an inbox rule, or unsubscribe in [Subscriptions](/docs/subscriptions/)
