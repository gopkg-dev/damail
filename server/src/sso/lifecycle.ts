import { deleteOAuthPayloads, revokeMemberCredentials } from '../services/member-credentials.js';
export { revokeMemberCredentials } from '../services/member-credentials.js';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, aiRequests, auditLogs, drafts, jobs, users } from '../db/schema.js';
import { disconnectUserStreams, forgetSessions, remember } from '../auth/index.js';
import { syncEngine } from '../sync/engine.js';
import { closeAccountImapWriter } from '../sync/imap-writer.js';
import { invalidateAccounts } from '../services/tenancy.js';
import { removeAccountRaw } from '../services/raw-gc.js';
import { removeDraftFiles } from '../services/drafts.js';
import { removeSenderIcons } from '../services/sender-icons.js';
import { clearSharing } from '../services/sharing.js';
import { ssoRevokedSubjects, userIdentities } from './schema.js';
import { sha256 } from '../lib/crypto.js';
import { transferAccounts } from '../services/account-transfer.js';
import type { Tx } from './users.js';

export async function refreshMemberAccess(user: typeof users.$inferSelect, disabled?: boolean) {
  remember(user.id, user);
  if (disabled) disconnectUserStreams(user.id);
  invalidateAccounts(user.id);
  if (disabled !== undefined) return reconcileMemberSync(user.id);
  return db.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, user.id));
}

const syncChanges = new Map<number, Promise<{ id: number }[]>>();

/** 网页、SCIM 和 CLI 共用当前数据库状态，避免较晚完成的停用覆盖恢复操作。 */
export async function reconcileMemberSync(userId: number) {
  const before = syncChanges.get(userId);
  const next = (async () => {
    await before?.catch(() => {});
    const owned = await db.select({ id: accounts.id, enabled: accounts.enabled, disabledAt: users.disabledAt })
      .from(accounts).innerJoin(users, eq(users.id, accounts.userId)).where(eq(accounts.userId, userId));
    await Promise.all(owned.map(async (account) => {
      if (account.disabledAt) await Promise.all([syncEngine.stopAccount(account.id), closeAccountImapWriter(account.id)]);
      else if (account.enabled) syncEngine.startAccount(account.id);
    }));
    return owned;
  })();
  syncChanges.set(userId, next);
  try { return await next; }
  finally { if (syncChanges.get(userId) === next) syncChanges.delete(userId); }
}

/** 调用方持有成员变更锁并完成角色与最后管理员检查。 */
export async function setMemberAccess(tx: Tx, id: number, change: { disabled?: boolean; role?: 'admin' | 'member' }, actor = 'system') {
  const [updated] = await tx.update(users).set({
    role: change.role,
    disabledAt: change.disabled === undefined ? undefined : change.disabled ? new Date() : null,
    sessionEpoch: change.disabled ? sql`${users.sessionEpoch} + 1` : undefined,
  }).where(eq(users.id, id)).returning();
  if (change.disabled) {
    await clearSharing(tx, actor, { member: id });
    await revokeMemberCredentials(tx, id, 'user_disabled');
  }
  return updated!;
}

type RemovalChoice = { transferAccountsTo: number } | { deleteAccounts: true };
type RemovedResources = { owned: { id: number }[]; attachments: { id: number }[] };

export async function removeMemberInTransaction(tx: Tx, id: number, actor: string, choice?: RemovalChoice) {
  // 锁住级联父行，清点后不会再插入新邮箱或草稿附件。
  await tx.execute(sql`SELECT 1 FROM users WHERE id = ${id} FOR UPDATE`);
  const owned = (await tx.execute<{ id: number; email: string }>(sql`SELECT id, email FROM accounts WHERE user_id = ${id} ORDER BY id FOR UPDATE`)).rows;
  if (owned.length && !choice) return { blocked: owned };
  await clearSharing(tx, actor, { member: id });
  const transfers = choice && 'transferAccountsTo' in choice
    ? await transferAccounts(tx, owned, id, choice.transferAccountsTo, actor) : [];
  const attachments = await tx.select({ id: drafts.id }).from(drafts).innerJoin(accounts, eq(accounts.id, drafts.accountId)).where(eq(accounts.userId, id));
  const identities = await tx.select().from(userIdentities).where(eq(userIdentities.userId, id));
  if (identities.length) await tx.insert(ssoRevokedSubjects).values(identities.map((identity) => ({
    providerId: identity.providerId, subjectHash: sha256(identity.subject),
  }))).onConflictDoNothing();
  await tx.delete(jobs).where(sql`(${jobs.payload}->>'userId')::int = ${id}`);
  await deleteOAuthPayloads(tx, id);
  await tx.delete(auditLogs).where(eq(auditLogs.userId, id));
  // 保留实例费用，去除可能包含邮件数据的上游错误详情。
  await tx.update(aiRequests).set({ error: null }).where(eq(aiRequests.userId, id));
  await tx.delete(users).where(eq(users.id, id));
  return { removed: { owned: transfers.length ? [] : owned, attachments }, transfers };
}

export async function finishMemberRemoval(id: number, removed: RemovedResources) {
  invalidateAccounts(id);
  forgetSessions(id);
  disconnectUserStreams(id);
  await Promise.all(removed.owned.flatMap((a) => [syncEngine.stopAccount(a.id), closeAccountImapWriter(a.id)]));
  for (const a of removed.owned) await removeAccountRaw(a.id).catch((err) => console.warn('[raw]', err));
  for (const d of removed.attachments) await removeDraftFiles(d.id).catch((err) => console.warn('[uploads]', err));
  await removeSenderIcons(id).catch((err) => console.warn('[sender-icons]', err));
}
