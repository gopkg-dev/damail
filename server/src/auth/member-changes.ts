import type { Context } from 'hono';
import { eq } from 'drizzle-orm';
import { users } from '../db/schema.js';
import { ActionError } from '../services/actions.js';
import { userLock, type Tx } from '../services/member-lock.js';
import { lockVerifiedSession, type AppEnv } from './index.js';

/** 与成员和身份变更串行，等待期间角色或会话可能已失效。 */
export async function lockMemberChanges(tx: Tx, c: Context<AppEnv>) {
  await userLock(tx);
  if (!(await lockVerifiedSession(c, tx))) throw new ActionError('admin_required', 403);
  const actor = await tx.query.users.findFirst({ where: eq(users.id, c.var.auth.userId), columns: { role: true, username: true } });
  if (actor?.role !== 'admin') throw new ActionError('admin_required', 403);
  return actor.username;
}
