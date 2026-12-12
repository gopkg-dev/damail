import { withTenant, tenantScope, currentUserId } from './tenant-context.js';
export { withTenant, tenantScope, maybeUserId, currentUserId } from './tenant-context.js';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, users, userSettings } from '../db/schema.js';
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
export async function resolveScope(userId: number, granted: number[] | null = null): Promise<Scope> {
  const owned = await ownedAccountIds(userId);
  const ids = granted === null ? owned : owned.filter((id) => granted.includes(id));
  return { userId, accountIds: [...ids], allAccounts: granted === null };
}
export function accountScopeSql(column: SQL, scope = tenantScope()) {
  return scope.system ? sql`true` : sql`${column} = ANY(${sql.param(scope.accountIds)}::int[])`;
}
export async function activeUser(userId: number) {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  return user && !user.disabledAt ? user : null;
}
export async function withUser<T>(userId: number, run: () => Promise<T>): Promise<T | undefined> {
  const user = await activeUser(userId);
  if (!user) return undefined;
  return withTenant(await resolveScope(userId), () => withLocale(normalizeLocale(user.locale) ?? 'zh-CN', run));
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
