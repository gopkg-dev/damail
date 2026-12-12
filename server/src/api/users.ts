import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { actorOf, issueSession, requireAdmin, requireSession, disconnectUserStreams, remember, verifiedSessionUser, type AppEnv } from '../auth/index.js';
import { db } from '../db/index.js';
import { accounts, users } from '../db/schema.js';
import { audit } from '../lib/audit.js';
import { hashPassword } from '../lib/crypto.js';
import { finishMemberRemoval, refreshMemberAccess, removeMemberInTransaction, revokeMemberCredentials, setMemberAccess } from '../sso/lifecycle.js';
import { getSsoPolicy, hasPassword, passwordLoginAllowed } from '../sso/settings.js';
import { hasAvailableAdmin } from '../sso/users.js';
import { lockMemberChanges } from '../auth/member-changes.js';
import { recordSecurityEvent } from '../services/security-events.js';
import { initializeMember } from '../services/member-defaults.js';
import { setBreakGlass } from '../admin/operations.js';
import { credentials, confirmCurrentPassword } from './auth.js';
import { finishTransfers, transferAccount } from '../services/account-transfer.js';
import { ActionError } from '../services/actions.js';

const numericId = z.number().int().positive().max(2_147_483_647);
const removalChoice = z.union([
  z.strictObject({ transferAccountsTo: numericId }),
  z.strictObject({ deleteAccounts: z.literal(true) }),
]);
const role = z.enum(['admin', 'member']);
// 角色和停用变更与密码重设使用独立入口。
const patchInput = z.strictObject({ role: role.optional(), disabled: z.boolean().optional() })
  .refine((body) => body.role !== undefined || body.disabled !== undefined);
const publicMember = (u: typeof users.$inferSelect, accountCount = 0) => ({
  id: u.id, username: u.username, role: u.role, locale: u.locale,
  canPrebind: !u.breakGlass && (Boolean(u.disabledAt) || (u.unclaimed && !accountCount)), disabled: Boolean(u.disabledAt), breakGlass: u.breakGlass, createdAt: u.createdAt, accountCount,
});

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function requireAnotherAdmin(tx: Tx, target: typeof users.$inferSelect, actorId: number) {
  if (target.role === 'admin' && !target.disabledAt) {
    if (!await hasAvailableAdmin(tx, { userId: target.id })) throw new ActionError('last_admin', 409);
  }
  if (target.id === actorId) throw new ActionError('cannot_modify_self', 409);
}

export const userRoutes = new Hono<AppEnv>()
  .use('/users', requireSession(), requireAdmin())
  .use('/users/*', requireSession(), requireAdmin())
  .get('/users/:id/accounts', async (c) => {
    const id = numericId.parse(Number(c.req.param('id')));
    if (!await db.$count(users, eq(users.id, id))) throw new ActionError('not found', 404);
    const items = await db.select({ id: accounts.id, email: accounts.email }).from(accounts)
      .where(eq(accounts.userId, id)).orderBy(accounts.id);
    return c.json({ items });
  })
  .post('/accounts/:id/transfer', requireSession(), requireAdmin(), async (c) => {
    const id = numericId.parse(Number(c.req.param('id')));
    const { toUserId } = z.strictObject({ toUserId: numericId }).parse(await c.req.json().catch(() => undefined));
    const transfer = await db.transaction(async (tx) => {
      const actor = await lockMemberChanges(tx, c);
      return transferAccount(tx, id, toUserId, actor);
    });
    await finishTransfers([transfer], actorOf(c.var.auth));
    return c.json({ id, email: transfer.email, userId: toUserId });
  })
  .get('/users', async (c) => {
    const rows = await db.select().from(users).orderBy(users.id);
    const counts = await db.select({ userId: accounts.userId, count: sql<number>`count(*)::int` }).from(accounts).groupBy(accounts.userId);
    const policy = await getSsoPolicy();
    return c.json({ items: rows.map((u) => ({
      ...publicMember(u, counts.find((r) => r.userId === u.id)?.count ?? 0),
      canResetPassword: hasPassword(u) && (u.role === 'admin' || !policy.disableMemberPassword),
    })) });
  })
  .post('/users', async (c) => {
    const body = credentials.pick({ username: true, password: true }).extend({ role: role.default('member') }).parse(await c.req.json());
    const passwordHash = await hashPassword(body.password);
    const [user] = await db.transaction(async (tx) => {
      await lockMemberChanges(tx, c);
      const created = await tx.insert(users).values({ unclaimed: true, username: body.username, passwordHash, role: body.role, mustChangePassword: true })
        .onConflictDoNothing({ target: users.username }).returning();
      if (created[0]) await initializeMember(tx, created[0].id);
      return created;
    });
    if (!user) return c.json({ error: 'username_taken' }, 409);
    audit(actorOf(c.var.auth), 'user.create', { target: `user:${user.id}`, detail: { username: user.username, role: user.role } });
    return c.json(publicMember(user), 201);
  })
  .patch('/users/:id', async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    const body = patchInput.parse(await c.req.json());
    const updated = await db.transaction(async (tx) => {
      const actor = await lockMemberChanges(tx, c);
      const u = await tx.query.users.findFirst({ where: eq(users.id, id) });
      if (!u) throw new ActionError('not found', 404);
      if (u.breakGlass) throw new ActionError('break_glass_protected', 409);
      if (body.disabled || body.role === 'member') await requireAnotherAdmin(tx, u, c.var.auth.userId);
      const changed = await setMemberAccess(tx, id, body, actor);
      if (Boolean(u.disabledAt) !== Boolean(changed.disabledAt)) await recordSecurityEvent(tx, id, actor, changed.disabledAt ? 'disabled' : 'enabled');
      return changed;
    });
    const owned = await refreshMemberAccess(updated, body.disabled);
    audit(actorOf(c.var.auth), body.disabled !== undefined ? 'user.disable' : 'user.update', { target: `user:${id}`, detail: { role: body.role, disabled: body.disabled } });
    return c.json(publicMember(updated, owned.length));
  })
  .post('/users/:id/reset-password', async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    if (id === c.var.auth.userId) throw new ActionError('cannot_modify_self', 409);
    const { password } = credentials.pick({ password: true }).parse(await c.req.json());
    const passwordHash = await hashPassword(password);
    const updated = await db.transaction(async (tx) => {
      const actor = await lockMemberChanges(tx, c);
      const user = await tx.query.users.findFirst({ where: eq(users.id, id) });
      if (!user) throw new ActionError('not found', 404);
      if (user.breakGlass) throw new ActionError('break_glass_protected', 409);
      if (!(await passwordLoginAllowed(user, tx))) throw new ActionError('password_login_disabled', 409);
      const [changed] = await tx.update(users).set({
        passwordHash, mustChangePassword: true, sessionEpoch: sql`${users.sessionEpoch} + 1`,
      }).where(eq(users.id, id)).returning();
      await revokeMemberCredentials(tx, id, 'password_reset');
      await recordSecurityEvent(tx, id, actor, 'password_reset');
      return changed!;
    });
    remember(id, updated);
    disconnectUserStreams(id);
    audit(actorOf(c.var.auth), 'user.reset_password', { target: `user:${id}` });
    return c.json({ ok: true });
  })
  .post('/users/:id/break-glass', async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    const body = z.strictObject({ enabled: z.boolean(), currentPassword: z.string().min(1).max(200) }).parse(await c.req.json());
    // 网页上的标记和解除都需要账户本人确认，服务器 CLI 可代为操作。
    if (id !== c.var.auth.userId) throw new ActionError('break_glass_self_required', 403);
    const actor = verifiedSessionUser(c)!;
    const denied = await confirmCurrentPassword(c, actor, body.currentPassword);
    if (denied) return denied;
    const changed = await db.transaction(async (tx) => {
      await lockMemberChanges(tx, c);
      return setBreakGlass(tx, id, body.enabled);
    });
    if (body.enabled && changed.sessionEpoch !== actor.sessionEpoch) {
      disconnectUserStreams(id, 'sessions');
      await issueSession(c, changed);
    }
    audit(actorOf(c.var.auth), body.enabled ? 'admin.protect' : 'admin.unprotect', { target: `user:${id}` });
    return c.json(publicMember(changed));
  })
  .delete('/users/:id', async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    // 删除后 user:<id> 已无法反查，审计里另记用户名
    let username = '';
    const choice = removalChoice.safeParse(await c.req.json().catch(() => undefined));
    const result = await db.transaction(async (tx) => {
      const actor = await lockMemberChanges(tx, c);
      const u = await tx.query.users.findFirst({ where: eq(users.id, id) });
      if (!u) throw new ActionError('not found', 404);
      username = u.username;
      if (u.breakGlass) throw new ActionError('break_glass_protected', 409);
      await requireAnotherAdmin(tx, u, c.var.auth.userId);
      return removeMemberInTransaction(tx, id, actor, choice.data);
    });
    if (result.blocked) return c.json({ error: 'member_has_accounts', accounts: result.blocked }, 409);
    await finishTransfers(result.transfers, actorOf(c.var.auth));
    await finishMemberRemoval(id, result.removed);
    audit(actorOf(c.var.auth), 'user.delete', { target: `user:${id}`, detail: { username } });
    return c.json({ ok: true });
  });
