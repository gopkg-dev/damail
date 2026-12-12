import { and, eq, inArray } from 'drizzle-orm';
import { accounts, userSettings } from '../db/schema.js';
import type { db } from '../db/index.js';
import type { Tx } from './member-lock.js';

/** 显式空范围保持为空且关闭自动分析，只有 null 表示全部邮箱。 */
export async function filterAnalysisScope(client: Tx | typeof db, userId: number, value: Record<string, unknown>) {
  if (!Array.isArray(value.accountIds)) return value;
  const ids = value.accountIds.filter((id): id is number => Number.isSafeInteger(id));
  const owned = await client.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.userId, userId), inArray(accounts.id, ids)));
  const valid = new Set(owned.map((a) => a.id));
  const accountIds = ids.filter((id) => valid.has(id));
  return { ...value, accountIds, ...(!accountIds.length ? { analysisEnabled: false } : {}) };
}

/** 调用方已删除或移交邮箱，锁住个人设置后按最新归属清理。 */
export async function pruneAnalysisScope(tx: Tx, userId: number) {
  const where = and(eq(userSettings.userId, userId), eq(userSettings.key, 'ai'));
  const [row] = await tx.select().from(userSettings).where(where).for('update');
  if (!row || !Array.isArray(row.value.accountIds)) return;
  const value = await filterAnalysisScope(tx, userId, row.value);
  await tx.update(userSettings).set({ value, updatedAt: new Date() }).where(where);
}
