import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Tx } from './member-lock.js';

export const MEMBER_EVENTS = 'damail_member_events';
export type MemberEvent = 'recover' | 'protect';

/** 与账户变更一起提交，回滚时不会发送通知。载荷只包含操作类型和用户 ID。 */
export async function publishMemberEvent(tx: Tx, event: MemberEvent, userId: number) {
  await tx.execute(sql`SELECT pg_notify(${MEMBER_EVENTS}, ${`${event}:${userId}`})`);
}

// 发起进程在事务返回后直接刷新，避免本机监听器重复重启同一邮箱。
export const transferOrigin = randomUUID();
export async function publishTransfer(tx: Tx, id: number, from: number, to: number) {
  await tx.execute(sql`SELECT pg_notify(${MEMBER_EVENTS}, ${`transfer:${transferOrigin}:${id}:${from}:${to}`})`);
}
