import { eq, sql } from 'drizzle-orm';
import { users } from '../db/schema.js';
import { ssoSessions } from '../sso/schema.js';
import { hasPassword } from '../sso/settings.js';
import { publishMemberEvent } from '../services/member-events.js';
import type { Tx } from '../services/member-lock.js';

export class AdminOperationError extends Error {
  constructor(message: string, public readonly status: 404 | 409 = 409) { super(message); }
}

/** 调用方持有成员变更锁；数据库约束同时保证应急账户始终为管理员。 */
export async function setBreakGlass(tx: Tx, id: number, enabled: boolean) {
  await tx.execute(sql`SELECT 1 FROM users WHERE id = ${id} FOR UPDATE`);
  const user = await tx.query.users.findFirst({ where: eq(users.id, id) });
  if (!user) throw new AdminOperationError('user_not_found', 404);
  if (enabled && user.role !== 'admin') throw new AdminOperationError('break_glass_admin_required');
  if (enabled && (user.disabledAt || !hasPassword(user))) throw new AdminOperationError('break_glass_password_required');
  const protecting = enabled && !user.breakGlass;
  // 旧版解绑流程签发的会话可能没有 SSO 标识，启用时一起撤销。
  const [updated] = await tx.update(users).set({
    breakGlass: enabled,
    sessionEpoch: protecting ? sql`${users.sessionEpoch} + 1` : undefined,
  }).where(eq(users.id, id)).returning();
  if (protecting) {
    await tx.delete(ssoSessions).where(eq(ssoSessions.userId, id));
    await publishMemberEvent(tx, 'protect', id);
  }
  return updated!;
}
