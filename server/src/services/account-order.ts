import { and, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { accounts, settings, userSettings } from '../db/schema.js';
import { userLock, type Tx } from './member-lock.js';
import { currentUserId } from './tenancy.js';

const key = 'account-order';

/** 只排列调用方查出的本人邮箱。旧版全局设置可能包含其他成员的邮箱，不能用它扩大范围。 */
export async function accountOrder<T extends { id: number }>(client: Tx | typeof db, userId: number, rows: T[]) {
  const personal = await client.query.userSettings.findFirst({
    where: and(eq(userSettings.userId, userId), eq(userSettings.key, key)),
  });
  const saved = personal ?? await client.query.settings.findFirst({ where: eq(settings.key, `account-order:${userId}`) });
  const ids = saved?.value.ids;
  const remaining = new Map(rows.map(row => [row.id, row]));
  const sender = personal?.value.defaultSenderId;
  const defaultSenderId = typeof sender === 'number' && remaining.has(sender) ? sender : rows[0]?.id;
  const ordered: T[] = [];
  if (Array.isArray(ids)) {
    for (const id of ids) {
      const row = remaining.get(id);
      if (row) ordered.push(row);
      remaining.delete(id);
    }
  }
  // 调用方按添加顺序查询，未排序的邮箱顺次追加。
  return { ordered: ordered.concat([...remaining.values()]), defaultSenderId };
}

async function readOwnedOrder(tx: Tx, userId: number) {
  const rows = await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.userId, userId)).orderBy(accounts.id);
  const { ordered, defaultSenderId } = await accountOrder(tx, userId, rows);
  return { ids: ordered.map(row => row.id), defaultSenderId };
}

async function writeOrder(tx: Tx, userId: number, ids: number[], defaultSenderId?: number) {
  const value = { ids, defaultSenderId };
  await tx.insert(userSettings).values({ userId, key, value }).onConflictDoUpdate({
    target: [userSettings.userId, userSettings.key], set: { value, updatedAt: new Date() },
  });
}

export async function saveAccountOrder(ids: number[]) {
  const userId = currentUserId();
  return db.transaction(async tx => {
    // 与成员过户串行，不能用等待期间已经过期的列表覆盖接收方的顺序。
    await userLock(tx);
    const current = await readOwnedOrder(tx, userId);
    const requested = new Set(ids);
    if (current.ids.length !== ids.length || current.ids.some(id => !requested.has(id))) return false;
    await writeOrder(tx, userId, ids, current.defaultSenderId);
    return true;
  });
}

/** 在归属变更前记录双方的完整顺序，较小的转入 ID 也不能抢占原默认发件人。 */
export async function transferAccountOrder(tx: Tx, from: number, to: number, ids: number[]) {
  const source = await readOwnedOrder(tx, from);
  const target = await readOwnedOrder(tx, to);
  const moved = new Set(ids);
  const remaining = source.ids.filter(id => !moved.has(id));
  const incoming = source.ids.filter(id => moved.has(id));
  await writeOrder(tx, from, remaining, source.defaultSenderId && !moved.has(source.defaultSenderId) ? source.defaultSenderId : undefined);
  await writeOrder(tx, to, [...target.ids, ...incoming], target.defaultSenderId);
}
