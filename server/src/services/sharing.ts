import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accountGrants, accounts, auditLogs, drafts, messages, replyClaims, users, type GrantScope } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { bus } from '../lib/events.js';
import { ActionError } from './actions.js';
import { userLock, type Tx } from './member-lock.js';
import { recordSecurityEvent } from './security-events.js';

const missing = () => new ActionError('not found', 404);

async function releaseClaims(tx: Tx, accountId: number, userId?: number) {
  await tx.delete(replyClaims).where(and(
    userId === undefined ? undefined : eq(replyClaims.userId, userId),
    inArray(replyClaims.messageId, tx.select({ id: messages.id }).from(messages).where(eq(messages.accountId, accountId))),
  ));
}

/** 撤销后重新授权也不能让旧密钥自动恢复。多邮箱凭证只移除受影响的单个邮箱。 */
async function pruneCredentials(tx: Tx, userId: number, accountId: number) {
  const affected = sql`user_id = ${userId} AND ${accountId} = ANY(account_ids)`;
  const remaining = sql`array_remove(account_ids, ${accountId}::int)`;
  await tx.execute(sql`UPDATE api_keys SET account_ids = ${remaining},
    revoked_at = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoked_at, now()) ELSE revoked_at END,
    key_enc = CASE WHEN cardinality(${remaining}) = 0 THEN NULL ELSE key_enc END WHERE ${affected}`);
  await tx.execute(sql`WITH changed AS (
    UPDATE mcp_authorizations SET account_ids = ${remaining},
      revoked_at = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoked_at, now()) ELSE revoked_at END,
      revoke_reason = CASE WHEN cardinality(${remaining}) = 0 THEN coalesce(revoke_reason, 'grant_revoked') ELSE revoke_reason END
      WHERE ${affected} RETURNING grant_id, revoked_at
    ) DELETE FROM oauth_payloads WHERE grant_id IN (SELECT grant_id FROM changed WHERE revoked_at IS NOT NULL)`);
}

/** 调用方已持有成员变更锁和邮箱行锁。审计、双方通知和权限变更一起提交。 */
async function change(tx: Tx, mailbox: { id: number; userId: number; email: string }, userId: number,
  actor: string, before: GrantScope[] | undefined, scopes?: GrantScope[]) {
  const { id: accountId, userId: owner, email } = mailbox;
  if (scopes) {
    await tx.insert(accountGrants).values({ accountId, userId, grantedBy: owner, scopes })
      .onConflictDoUpdate({ target: [accountGrants.accountId, accountGrants.userId], set: { scopes } });
  } else {
    await tx.delete(accountGrants).where(and(eq(accountGrants.accountId, accountId), eq(accountGrants.userId, userId)));
    await pruneCredentials(tx, userId, accountId);
    // 清除这位受托人的私人标记，避免交接后复用旧关系。
    await tx.execute(sql`DELETE FROM message_labels ml USING messages m, labels l
      WHERE ml.message_id = m.id AND ml.label_id = l.id AND m.account_id = ${accountId} AND l.user_id = ${userId}`);
  }
  if (!scopes?.includes('draft') && !scopes?.includes('organize')) await releaseClaims(tx, accountId, userId);
  if (!scopes?.includes('send')) {
    await tx.update(drafts).set({ status: 'draft', sendAt: null, delegatedSenderId: null, updatedAt: new Date() })
      .where(and(eq(drafts.accountId, accountId), eq(drafts.delegatedSenderId, userId), eq(drafts.status, 'queued')));
  }
  const event = !scopes ? 'grant_removed' : before ? 'grant_changed' : 'grant_added';
  await tx.insert(auditLogs).values({ userId: owner, actor, accountId, action: `account.${event}`,
    target: `user:${userId}`, detail: { email, before: before ?? [], scopes: scopes ?? [] }, source: 'web' });
  await recordSecurityEvent(tx, owner, actor, event, email);
  await recordSecurityEvent(tx, userId, actor, event, email);
}

export async function updateGrant(tx: Tx, actor: { id: number; username: string }, accountId: number, target: string | number, scopes?: GrantScope[]) {
  const owner = actor.id;
  const [mailbox] = await tx.select({ id: accounts.id, userId: accounts.userId, email: accounts.email }).from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.userId, owner))).for('update');
  if (!mailbox) throw missing();
  const [member] = await tx.select({ id: users.id }).from(users).where(typeof target === 'string'
    ? and(eq(users.username, target), isNull(users.disabledAt)) : eq(users.id, target));
  if (!member || member.id === owner) throw new ActionError(L('请填写其他有效成员的用户名', 'Enter another active member’s username'), 404);
  const existing = await tx.query.accountGrants.findFirst({ where: and(eq(accountGrants.accountId, accountId), eq(accountGrants.userId, member.id)) });
  if (!existing && !scopes) throw missing();
  if (existing?.scopes.join() !== scopes?.join()) await change(tx, mailbox, member.id, actor.username, existing?.scopes, scopes);
  return member.id;
}

/** 停用、删除或过户不能把委派带到下一任持有人，也不保留已停用成员的认领。 */
export async function clearSharing(tx: Tx, actor: string, target: { member: number } | { accounts: number[] }) {
  const member = 'member' in target ? target.member : undefined;
  const condition = 'accounts' in target ? inArray(accounts.id, target.accounts)
    : or(eq(accounts.userId, target.member), eq(accountGrants.userId, target.member));
  const rows = await tx.select({ id: accounts.id, userId: accounts.userId, email: accounts.email,
    recipient: accountGrants.userId, scopes: accountGrants.scopes }).from(accounts)
    .innerJoin(accountGrants, eq(accounts.id, accountGrants.accountId)).where(condition)
    .orderBy(accounts.id).for('update', { of: accounts });
  for (const row of rows) await change(tx, row, row.recipient, actor, row.scopes);
  if (member !== undefined) await tx.delete(replyClaims).where(eq(replyClaims.userId, member));
  if ('accounts' in target) for (const id of target.accounts) await releaseClaims(tx, id);
}

/** 每封邮件同一时间只能有一个认领人。持有人可解除卡住的认领。 */
export async function claimReply(userId: number, messageId: number, take: boolean) {
  const result = await db.transaction(async tx => {
    await userLock(tx);
    const [message] = await tx.select({ accountId: messages.accountId, folderId: messages.folderId, owner: accounts.userId,
      team: accounts.teamMailbox }).from(messages).innerJoin(accounts, eq(accounts.id, messages.accountId))
      .where(eq(messages.id, messageId)).for('update', { of: accounts });
    if (!message) throw missing();
    const grants = await tx.select().from(accountGrants).where(eq(accountGrants.accountId, message.accountId));
    const grant = grants.find(g => g.userId === userId && g.grantedBy === message.owner);
    const canClaim = message.owner === userId ? message.team || grants.length > 0 || !take
      : grant?.scopes.some(s => s === 'organize' || s === 'draft');
    if (!canClaim) throw missing();
    if (take) {
      const inserted = await tx.insert(replyClaims).values({ messageId, userId }).onConflictDoNothing().returning();
      if (!inserted.length) throw new ActionError(L('邮件已被认领，请刷新', 'Already claimed. Refresh to see the current assignee.'), 409);
    } else {
      const removed = await tx.delete(replyClaims).where(and(eq(replyClaims.messageId, messageId),
        message.owner === userId ? undefined : eq(replyClaims.userId, userId))).returning();
      if (!removed.length) throw missing();
    }
    return { accountId: message.accountId, folderId: message.folderId };
  });
  bus.publish({ type: 'messages.updated', ...result });
  return result;
}
