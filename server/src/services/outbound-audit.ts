import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { outboundAudit, settings, type Draft } from '../db/schema.js';
import type { Tx } from './member-lock.js';

export const OUTBOUND_KEY = 'outbound-audit';
export async function outboundEnabled(client: Tx | typeof db = db) {
  return (await client.query.settings.findFirst({ where: eq(settings.key, OUTBOUND_KEY) }))?.value.enabled === true;
}

/** 仅由成功投递的事务调用，不从历史草稿补录。 */
export async function recordOutbound(tx: Tx, draft: Draft, sender: string) {
  if (draft.status !== 'sent' || !draft.sentAt || !await outboundEnabled(tx)) return;
  const recipients = [...draft.to, ...draft.cc, ...draft.bcc].flatMap(a => a.address ? [a.address] : []);
  await tx.insert(outboundAudit).values({ accountId: draft.accountId, sentAt: draft.sentAt, sender, recipients, subject: draft.subject });
}
