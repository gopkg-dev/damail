import { and, eq, inArray, sql } from 'drizzle-orm';
import { disconnectUserStreams } from '../auth/index.js';
import { db } from '../db/index.js';
import { accounts, labels, users, type Label } from '../db/schema.js';
import { audit } from '../lib/audit.js';
import { syncEngine } from '../sync/engine.js';
import { closeAccountImapWriter } from '../sync/imap-writer.js';
import { ActionError } from './actions.js';
import { labelNames } from './labels.js';
import { publishTransfer } from './member-events.js';
import type { Tx } from './member-lock.js';
import { clearSharing } from './sharing.js';
import { transferAccountOrder } from './account-order.js';
import { pruneAnalysisScope } from './analysis-scope.js';
import { recordSecurityEvent } from './security-events.js';
import { emitAccountTransfer } from './notify.js';
import { invalidateAccounts, withAccountOwner } from './tenancy.js';

type Mailbox = { id: number; email: string };
type Transfer = Mailbox & { from: number; to: number };

const names = (label: Label) => Object.values(labelNames(label.i18n)).map((name) => name!.toLowerCase());

async function transferLabels(tx: Tx, ids: number[], from: number, to: number) {
  const mailboxIds = sql`${sql.param(ids)}::int[]`;
  const used = await tx.select().from(labels).where(and(eq(labels.userId, from), sql`EXISTS (
    SELECT 1 FROM message_labels ml JOIN messages m ON m.id = ml.message_id
    WHERE ml.label_id = ${labels.id} AND m.account_id = ANY(${mailboxIds})
  )`)).orderBy(labels.id);
  const targets = await tx.select().from(labels).where(eq(labels.userId, to)).orderBy(labels.id);
  for (const source of used) {
    const aliases = new Set(names(source));
    let target = targets.find((label) => names(label).some((name) => aliases.has(name)));
    if (!target) {
      const { i18n, color, pinned, source: origin } = source;
      const [copy] = await tx.insert(labels).values({ userId: to, i18n, color, pinned, source: origin }).returning();
      target = copy!;
      targets.push(target);
    }
    // 多个原标签可能匹配同一多语言标签。合并时保留可见标记以及手动移除记录。
    await tx.execute(sql`
      WITH moved AS (
        DELETE FROM message_labels ml USING messages m
        WHERE ml.message_id = m.id AND m.account_id = ANY(${mailboxIds}) AND ml.label_id = ${source.id}
        RETURNING ml.*
      )
      INSERT INTO message_labels (message_id, label_id, source, removed, created_at)
      SELECT message_id, ${target.id}, source, removed, created_at FROM moved
      ON CONFLICT (message_id, label_id) DO UPDATE SET removed = message_labels.removed AND excluded.removed
    `);
  }
  // 推荐可能混合多个邮箱的内容，丢弃涉及移交邮件的整条推荐。
  await tx.execute(sql`DELETE FROM label_suggestions s WHERE s.user_id = ${from} AND EXISTS (
    SELECT 1 FROM messages m WHERE m.id = ANY(s.message_ids) AND m.account_id = ANY(${mailboxIds})
  )`);
}

/** 调用方持有成员变更锁和邮箱行锁。一次处理同一成员的全部待交接邮箱。 */
export async function transferAccounts(tx: Tx, owned: Mailbox[], from: number, to: number, actor: string): Promise<Transfer[]> {
  // 获取成员变更锁后重读，防止等待期间原成员已被重新启用。
  const source = await tx.query.users.findFirst({ where: eq(users.id, from), columns: { disabledAt: true } });
  if (!source?.disabledAt) throw new ActionError('source_member_active', 409);
  if (!owned.length) return [];
  if (from === to) throw new ActionError('same_owner', 409);
  const target = await tx.query.users.findFirst({ where: eq(users.id, to), columns: { disabledAt: true } });
  if (!target) throw new ActionError('target_user_not_found', 404);
  if (target.disabledAt) throw new ActionError('target_user_disabled', 409);

  const ids = owned.map((a) => a.id);
  const mailboxIds = sql`${sql.param(ids)}::int[]`;
  // 正在对外发送时不能切换所有者。已排期但尚未开始的邮件随邮箱移交。
  if ((await tx.execute(sql`SELECT 1 FROM drafts WHERE account_id = ANY(${mailboxIds}) AND status = 'sending' LIMIT 1`)).rowCount) {
    throw new ActionError('account_sending', 409);
  }
  await clearSharing(tx, actor, { accounts: ids });
  await transferAccountOrder(tx, from, to, ids);
  await tx.update(accounts).set({ userId: to }).where(and(eq(accounts.userId, from), inArray(accounts.id, ids)));
  await pruneAnalysisScope(tx, from);
  await transferLabels(tx, ids, from, to);

  // 只改动显式包含这些邮箱的范围。空数组绝不能回退到全部邮箱。
  const remaining = sql`ARRAY(SELECT id FROM unnest(account_ids) id WHERE id <> ALL(${mailboxIds}))`;
  const affected = sql`user_id = ${from} AND account_ids && ${mailboxIds}`;
  await tx.execute(sql`UPDATE rules SET account_ids = ${remaining},
    enabled = enabled AND cardinality(${remaining}) > 0 WHERE ${affected}`);
  await tx.execute(sql`UPDATE api_keys SET account_ids = ${remaining},
    revoked_at = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoked_at, now()) ELSE revoked_at END,
    key_enc = CASE WHEN cardinality(${remaining}) = 0 THEN NULL ELSE key_enc END WHERE ${affected}`);
  await tx.execute(sql`
    WITH changed AS (
      UPDATE mcp_authorizations SET account_ids = ${remaining},
        revoked_at = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoked_at, now()) ELSE revoked_at END,
        revoke_reason = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoke_reason, 'account_transfer') ELSE revoke_reason END
      WHERE ${affected} RETURNING grant_id, revoked_at
    )
    DELETE FROM oauth_payloads WHERE grant_id IN (SELECT grant_id FROM changed WHERE revoked_at IS NOT NULL)
  `);
  // 删除成员时会按任务归属清理队列，先保留待处理邮件。通知渠道仍属个人，投递时另行复核。
  await tx.execute(sql`UPDATE jobs j SET payload = jsonb_set(j.payload, '{userId}', to_jsonb(${to}::int))
    FROM messages m WHERE j.type = 'process_message' AND NOT (j.payload ? 'grant') AND NOT (j.payload ? 'analyzeOnly') AND j.status IN ('queued', 'running')
    AND m.id = (j.payload->>'messageId')::bigint AND m.account_id = ANY(${mailboxIds})`);
  for (const { id, email } of owned) {
    await recordSecurityEvent(tx, from, actor, 'transfer_out', email);
    await recordSecurityEvent(tx, to, actor, 'transfer_in', email);
    await publishTransfer(tx, id, from, to);
  }
  return owned.map((a) => ({ ...a, from, to }));
}

export async function transferAccount(tx: Tx, id: number, to: number, actor: string) {
  const [account] = (await tx.execute<Mailbox & { user_id: number }>(sql`
    SELECT id, email, user_id FROM accounts WHERE id = ${id} FOR UPDATE
  `)).rows;
  if (!account) throw new ActionError('account_not_found', 404);
  const [transfer] = await transferAccounts(tx, [{ id, email: account.email }], account.user_id, to, actor);
  return transfer!;
}

export async function refreshTransferredAccount(id: number, from: number, to: number) {
  invalidateAccounts(from);
  invalidateAccounts(to);
  disconnectUserStreams(from);
  disconnectUserStreams(to);
  await Promise.all([syncEngine.stopAccount(id), closeAccountImapWriter(id)]);
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, id), columns: { enabled: true } });
  if (account?.enabled) await withAccountOwner(id, async () => syncEngine.startAccount(id));
}

export async function finishTransfers(transfers: Transfer[], actor: string) {
  await Promise.all(transfers.map(async ({ id, email, from, to }) => {
    audit(actor, 'account.transfer', { accountId: id, target: `account:${id}`, detail: { from, to, email } });
    await refreshTransferredAccount(id, from, to).catch((err) => console.warn('[sync] 过户后重启同步失败', err));
    await emitAccountTransfer(email, from, to).catch((err) => console.warn('[notify] 过户通知失败', err));
  }));
}
