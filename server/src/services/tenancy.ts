import { withTenant, tenantScope, currentUserId, maybeUserId } from './tenant-context.js';
export { withTenant, tenantScope, maybeUserId, currentUserId } from './tenant-context.js';
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import type { Tx } from './member-lock.js';
import { accountGrants, accounts, users, userSettings } from '../db/schema.js';
import { normalizeLocale, withLocale } from '../i18n/index.js';
import type { Scope } from './mail.js';

/** 监听断开期间绕过缓存，重连后重新加载，避免遗漏过户事件。 */
const accountCache = new Map<number, Promise<number[]>>();
let cacheEnabled = true;
export function setAccountCacheEnabled(enabled: boolean) {
  accountCache.clear();
  cacheEnabled = enabled;
}
export const invalidateAccounts = (userId: number) => { accountCache.delete(userId); };
export function ownedAccountIds(userId: number) {
  let pending = accountCache.get(userId);
  if (!pending) {
    pending = db.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, userId)).then((rows) => rows.map((a) => a.id));
    if (cacheEnabled) accountCache.set(userId, pending);
    pending.catch(() => { if (accountCache.get(userId) === pending) accountCache.delete(userId); });
  }
  return pending;
}
/** 普通任务只使用持有人邮箱。会话显式开启委派，外部凭证还须逐个勾选共享邮箱。 */
export async function resolveScope(userId: number, granted: number[] | null = null, includeShared = true): Promise<Scope> {
  const owned = await ownedAccountIds(userId);
  const ids = granted === null ? owned : owned.filter((id) => granted.includes(id));
  const scope: Scope = { userId, accountIds: [...ids], allAccounts: granted === null };
  if (!includeShared) return scope;
  const rows = await delegatedMailboxes(db, userId);
  for (const { id, scopes } of rows) {
    if (granted && !granted.includes(id)) continue;
    (scope.delegated ??= {})[id] = scopes;
    scope.accountIds.push(id);
  }
  return scope;
}

export function delegatedMailboxes(client: Tx | typeof db, userId: number) {
  return client.select({ id: accounts.id, scopes: accountGrants.scopes })
    .from(accountGrants).innerJoin(accounts, and(eq(accounts.id, accountGrants.accountId), eq(accounts.userId, accountGrants.grantedBy)))
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(and(eq(accountGrants.userId, userId), isNull(users.disabledAt)));
}

/** 授权页显示和签发事务使用同一规则，签发前在成员变更锁内复核。 */
export async function selectableMailboxes(client: Tx | typeof db, userId: number) {
  const shared = await delegatedMailboxes(client, userId);
  const rows = await client.select({ id: accounts.id, name: accounts.name, email: accounts.email, owner: accounts.userId })
    .from(accounts).where(or(eq(accounts.userId, userId), inArray(accounts.id, shared.map(a => a.id)))).orderBy(accounts.id);
  return rows.map(({ owner, ...row }) => ({ ...row, shared: owner !== userId }));
}

export function forOperation(scope: Scope, permission: string): Scope {
  if (scope.system || !scope.delegated) return scope;
  return { ...scope, operation: permission, accountIds: scope.accountIds.filter(id => {
    const scopes = scope.delegated![id];
    return !scopes || scopes.some(value => value === permission);
  }) };
}
export function accountScopeSql(column: SQL, scope = tenantScope()) {
  return scope.system ? sql`true` : sql`${column} = ANY(${sql.param(scope.accountIds)}::int[])`;
}
/** 过户提交到缓存失效之间，历史会话链接和副本查询仍须复核当前归属。 */
export function threadAccountSql(column: SQL, scope: Scope) {
  const granted = accountScopeSql(column, scope);
  const userId = scope.userId ?? maybeUserId();
  if (userId === undefined) return granted;
  const shared = scope.delegated ? sql`UNION ALL
    SELECT g.account_id FROM account_grants g JOIN accounts a ON a.id = g.account_id AND a.user_id = g.granted_by
    JOIN users u ON u.id = a.user_id AND u.disabled_at IS NULL
    WHERE g.user_id = ${userId} AND ${scope.operation ?? 'read'} = ANY(g.scopes)` : sql``;
  return sql`(${granted} AND ${column} IN (SELECT id FROM accounts WHERE user_id = ${userId} ${shared}))`;
}
export async function activeUser(userId: number) {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  return user && !user.disabledAt ? user : null;
}
export async function withUser<T>(userId: number, run: () => Promise<T>): Promise<T | undefined> {
  const user = await activeUser(userId);
  if (!user) return undefined;
  return withTenant(await resolveScope(userId, null, false), () => withLocale(normalizeLocale(user.locale) ?? 'zh-CN', run));
}
export async function withAccountOwner<T>(accountId: number, run: () => Promise<T>) {
  const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId), columns: { userId: true } });
  return account?.userId ? withUser(account.userId, run) : undefined;
}
export async function getUserSetting(key: string) {
  return (await db.query.userSettings.findFirst({ where: and(eq(userSettings.userId, currentUserId()), eq(userSettings.key, key)) }))?.value;
}
export async function saveUserSetting(key: string, value: Record<string, unknown>) {
  await db.insert(userSettings).values({ userId: currentUserId(), key, value }).onConflictDoUpdate({
    target: [userSettings.userId, userSettings.key], set: { value, updatedAt: new Date() },
  });
  return value;
}
