import { audit } from '../lib/audit.js';
import { randomBytes } from 'node:crypto';
import { and, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import { disconnectUserStreams } from '../auth/index.js';
import { db } from '../db/index.js';
import { initializeMember } from '../services/member-defaults.js';
import { recordSecurityEvent } from '../services/security-events.js';
import { accounts, users } from '../db/schema.js';
import { identityProviders, ssoRevokedSubjects, ssoSessions, userIdentities, type IdentityProvider } from './schema.js';
import { claimAt, SsoError } from './oidc.js';
import { getSsoPolicy, hasPassword } from './settings.js';
import { sha256 } from '../lib/crypto.js';

import { userLock, type Tx } from '../services/member-lock.js';
export { userLock, type Tx } from '../services/member-lock.js';
export const unusablePassword = () => `sso!${randomBytes(32).toString('base64url')}`;

export async function hasAvailableAdmin(tx: Tx, excluding: { userId?: number; providerId?: number; identityId?: number }) {
  const admins = await tx.select({ passwordHash: users.passwordHash, identity: identityProviders.id, breakGlass: users.breakGlass })
    .from(users).leftJoin(userIdentities, and(eq(userIdentities.userId, users.id),
      excluding.identityId ? ne(userIdentities.id, excluding.identityId) : undefined))
    .leftJoin(identityProviders, and(eq(identityProviders.id, userIdentities.providerId), eq(identityProviders.enabled, true),
      excluding.providerId ? ne(identityProviders.id, excluding.providerId) : undefined))
    .where(and(eq(users.role, 'admin'), isNull(users.disabledAt), excluding.userId ? ne(users.id, excluding.userId) : undefined));
  return admins.some((u) => hasPassword(u) || (!u.breakGlass && u.identity !== null));
}

export async function assertPrebindAllowed(tx: Tx, userId: number) {
  // 与首次登录及邮箱外键插入互斥，避免检查后账户已被认领。
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
  if (!user) throw new SsoError('user_not_found', 404);
  if (user.breakGlass) throw new SsoError('break_glass_protected', 409);
  if (!user.disabledAt && (!user.unclaimed || await tx.$count(accounts, eq(accounts.userId, userId)))) {
    throw new SsoError('identity_bind_requires_unclaimed', 409);
  }
}

export async function protectLastAdmin(tx: Tx, user: typeof users.$inferSelect) {
  if (user.role === 'admin' && !user.disabledAt && !await hasAvailableAdmin(tx, { userId: user.id })) throw new SsoError('last_admin', 409);
}
const revokedSubject = (providerId: number, subject: string) =>
  and(eq(ssoRevokedSubjects.providerId, providerId), eq(ssoRevokedSubjects.subjectHash, sha256(subject)));

export async function bindIdentity(tx: Tx, userId: number, providerId: number, subject: string, email?: string, restore = false) {
  const user = await tx.query.users.findFirst({ where: eq(users.id, userId) });
  if (user?.breakGlass) throw new SsoError('break_glass_protected', 409);
  if (restore) await tx.delete(ssoRevokedSubjects).where(revokedSubject(providerId, subject));
  else if (await tx.$count(ssoRevokedSubjects, revokedSubject(providerId, subject))) throw new SsoError('identity_revoked', 403);
  const exists = await tx.select().from(userIdentities).where(and(eq(userIdentities.providerId, providerId), eq(userIdentities.subject, subject)));
  if (exists[0] && exists[0].userId !== userId) throw new SsoError('identity_already_bound', 409);
  if (exists[0]) return exists[0];
  const [identity] = await tx.insert(userIdentities).values({ userId, providerId, subject, email }).returning();
  return identity!;
}
type SsoFlowEnd = { link: { userId: number; verify: (tx: Tx) => Promise<boolean> } }
  | { session: { id: string; sid?: string; expiresAt: Date } };

const reservedUsernames = new Set(['admin', 'administrator', 'root', 'system', 'anonymous']);

export async function resolveSsoUser(p: IdentityProvider, claims: Record<string, unknown>, flow: SsoFlowEnd) {
  const linkUserId = 'link' in flow ? flow.link.userId : undefined;
  const subject = claims.sub;
  if (typeof subject !== 'string' || !subject || subject.length > 512) throw new SsoError('invalid_subject');
  const rawEmail = claimAt(claims, p.claims.email);
  const email = typeof rawEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : undefined;
  if ((p.requireEmailVerified || p.allowedEmailDomains.length) &&
    (!email || email !== claims.email || claims.email_verified !== true)) throw new SsoError('email_not_verified', 403);
  if (p.allowedEmailDomains.length && (!email || !p.allowedEmailDomains.includes(email.split('@')[1]!.toLowerCase()))) throw new SsoError('email_domain_denied', 403);
  const groups = claimAt(claims, p.claims.groups);
  const mappedRole = p.adminGroups.length ? (Array.isArray(groups) && groups.some((g) => typeof g === 'string' && p.adminGroups.includes(g)) ? 'admin' : 'member') : undefined;
  return db.transaction(async (tx) => {
    await userLock(tx);
    // 编辑或关闭身份源后，已开始的登录流程不能继续使用旧配置。
    const [current] = await tx.select().from(identityProviders).where(eq(identityProviders.id, p.id));
    if (!current?.enabled || current.updatedAt.getTime() !== p.updatedAt.getTime()) throw new SsoError('provider_changed');
    if ('link' in flow && !(await flow.link.verify(tx))) throw new SsoError('link_session_changed', 403);
    if (await tx.$count(ssoRevokedSubjects, revokedSubject(p.id, subject))) throw new SsoError('identity_revoked', 403);
    const [identity] = await tx.select().from(userIdentities).where(and(eq(userIdentities.providerId, p.id), eq(userIdentities.subject, subject)));
    if (linkUserId && identity && identity.userId !== linkUserId) throw new SsoError('identity_already_bound', 409);
    let user = identity || linkUserId ? await tx.query.users.findFirst({ where: eq(users.id, linkUserId ?? identity!.userId) }) : undefined;
    if (!user && (identity || linkUserId)) throw new SsoError('user_unavailable', 403);
    if (!user) {
      if (!p.jitProvisioning) throw new SsoError('identity_not_bound', 403);
      const suggested = claimAt(claims, p.claims.username) ?? claimAt(claims, p.claims.name) ?? email?.split('@')[0];
      const base = (typeof suggested === 'string' ? suggested : 'member').trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 48) || 'member';
      // 绝不按 email 绑定已有账户；同名仅生成后缀。
      for (let attempt = 0; attempt < 20; attempt++) {
        const username = attempt || reservedUsernames.has(base.toLowerCase()) ? `${base}-${randomBytes(4).toString('hex')}` : base;
        if (await tx.$count(users, sql`lower(${users.username}) = lower(${username})`)) continue;
        const [created] = await tx.insert(users).values({ username, passwordHash: unusablePassword(), role: mappedRole ?? p.defaultRole })
          .onConflictDoNothing({ target: users.username }).returning();
        if (created) { await initializeMember(tx, created.id); user = created; break; }
      }
      if (!user) throw new SsoError('username_exhausted', 409);
    }
    if (user.breakGlass) {
      if (!linkUserId) audit('anonymous', 'auth.break_glass_login', { target: `user:${user.id}`, detail: { success: false, method: 'sso', reason: 'break_glass_protected' } });
      throw new SsoError('break_glass_protected', 409);
    }
    if (user.disabledAt) throw new SsoError('user_disabled', 403);
    // 临时密码阶段只允许本地改密，避免分组同步在救援完成前把管理员降级。
    if (user.mustChangePassword) throw new SsoError('password_change_required', 403);
    // 主动绑定不改变当前会话权限；角色在下次实际 SSO 登录时同步。
    if (!linkUserId && mappedRole && mappedRole !== user.role) {
      if (mappedRole === 'member') await protectLastAdmin(tx, user);
      const [updated] = await tx.update(users).set({ role: mappedRole }).where(eq(users.id, user.id)).returning();
      user = updated!;
    }
    const bound = await bindIdentity(tx, user.id, p.id, subject, email);
    await tx.update(userIdentities).set({ email, ...(!linkUserId ? { lastLoginAt: new Date() } : {}) }).where(eq(userIdentities.id, bound.id));
    if ('session' in flow) {
      if (user.unclaimed) await tx.update(users).set({ unclaimed: false }).where(eq(users.id, user.id));
      await tx.delete(ssoSessions).where(lt(ssoSessions.expiresAt, new Date()));
      await tx.insert(ssoSessions).values({ ...flow.session, userId: user.id, providerId: p.id, subject });
    }
    return user;
  });
}

/** 解绑和删除 IdP 共用：必须还存在可用密码或另一个已启用的身份源。 */
export async function assertCanUnlink(tx: Tx, userId: number, excluding: { identityId?: number; providerId?: number }) {
  const user = await tx.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user) throw new SsoError('user_not_found', 404);
  if (user.breakGlass) throw new SsoError('break_glass_protected', 409);
  if (user.role === 'admin' && !user.disabledAt && !await hasAvailableAdmin(tx, excluding)) throw new SsoError('last_admin', 409);
  const policy = await getSsoPolicy(tx);
  if (hasPassword(user) && (user.role === 'admin' || !policy.disableMemberPassword)) return;
  const others = await tx.select({ id: userIdentities.id }).from(userIdentities)
    .innerJoin(identityProviders, eq(identityProviders.id, userIdentities.providerId))
    .where(and(eq(userIdentities.userId, userId), eq(identityProviders.enabled, true),
      excluding.identityId ? ne(userIdentities.id, excluding.identityId) : undefined,
      excluding.providerId ? ne(userIdentities.providerId, excluding.providerId) : undefined));
  if (!others.length) throw new SsoError('last_login_method', 409);
}
export async function unlinkIdentity(id: number, userId: number, verify: (tx: Tx) => Promise<boolean | string>) {
  const result = await db.transaction(async (tx) => {
    await userLock(tx);
    const actor = await verify(tx);
    if (!actor) throw new SsoError('link_session_changed', 403);
    const target = await tx.query.users.findFirst({ where: eq(users.id, userId) });
    if (target?.breakGlass) throw new SsoError('break_glass_protected', 409);
    const [identity] = await tx.select().from(userIdentities).where(and(eq(userIdentities.id, id), eq(userIdentities.userId, userId)));
    if (!identity) throw new SsoError('identity_not_found', 404);
    await assertCanUnlink(tx, identity.userId, { identityId: id });
    await tx.insert(ssoRevokedSubjects).values({ providerId: identity.providerId, subjectHash: sha256(identity.subject) }).onConflictDoNothing();
    await tx.delete(userIdentities).where(eq(userIdentities.id, id));
    await tx.delete(ssoSessions).where(and(eq(ssoSessions.providerId, identity.providerId), eq(ssoSessions.subject, identity.subject)));
    // 解绑之后撤销旧 SSO 会话，不能靠已解绑身份继续访问。
    const [user] = await tx.update(users).set({ sessionEpoch: sql`${users.sessionEpoch} + 1` }).where(eq(users.id, identity.userId)).returning();
    if (typeof actor === 'string') await recordSecurityEvent(tx, userId, actor, 'identity_unbound');
    return { identity, user: user! };
  });
  disconnectUserStreams(userId, 'sessions');
  return result;
}
