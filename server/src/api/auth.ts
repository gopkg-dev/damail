import { recordBreakGlassLogin } from '../services/break-glass-login.js';
import { ssoLogoutUrl } from '../sso/routes.js';
import { passwordLoginAllowed } from '../sso/settings.js';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { clearSession, disconnectUserStreams, issueSession, reissueSession, passwordChangeRequired, readSession, requireSession, revokeSessions, verifiedSessionUser, type AppEnv } from '../auth/index.js';
import { db } from '../db/index.js';
import { securityEvents, users } from '../db/schema.js';
import { audit } from '../lib/audit.js';
import { attemptKeys, attemptSucceeded, tryBeginAttempt } from '../auth/password-attempts.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { isLocale, normalizeLocale, rememberUserLocale, t, type Locale } from '../i18n/index.js';
import { claimLegacy } from '../services/claim-legacy.js';
import { resolveScope } from '../services/tenancy.js';
import { syncEngine } from '../sync/engine.js';

export const credentials = z.object({
  username: z.string().trim().min(1).max(64),
  password: z
    .string()
    .min(8, { error: () => t().common.auth.passwordMin })
    .max(200),
  // 初始化时网页带上当前界面语言
  locale: z.string().optional(),
});

// 登录只校验非空，密码强度只在创建时检查
const loginCredentials = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(200),
});

const accountUpdate = z.object({
  currentPassword: z
    .string()
    .min(1, { error: () => t().common.auth.currentPasswordRequired })
    .max(200),
  username: z
    .string()
    .trim()
    .min(1, { error: () => t().common.auth.usernameRequired })
    .max(64)
    .optional(),
  newPassword: z
    .string()
    .min(8, { error: () => t().common.auth.newPasswordMin })
    .max(200)
    .optional(),
});

export const publicUser = (u: { id: number; username: string; locale: string; role: string }) => ({ id: u.id, username: u.username, locale: u.locale, role: u.role });

/** 敏感管理操作复用密码尝试限流；不能凭已登录会话无限猜测当前密码。 */
export async function confirmCurrentPassword(c: Context, user: { id: number; passwordHash: string }, password: string) {
  const keys = attemptKeys(c, { userId: user.id });
  if (!tryBeginAttempt(keys)) return c.json({ error: t().common.auth.tooManyAttempts }, 429);
  if (!(await verifyPassword(password, user.passwordHash))) return c.json({ error: t().common.auth.wrongCurrentPassword }, 400);
  attemptSucceeded(keys);
}

export const authRoutes = new Hono<AppEnv>()
  .get('/security-events', requireSession(), async (c) => {
    c.header('Cache-Control', 'no-store');
    const { before, unread } = z.object({ before: z.coerce.number().int().positive().optional(), unread: z.literal('1').optional() }).parse(c.req.query());
    const items = await db.select().from(securityEvents).where(and(
      eq(securityEvents.userId, c.var.auth.userId), before ? lt(securityEvents.id, before) : undefined,
      unread ? isNull(securityEvents.readAt) : undefined,
    )).orderBy(desc(securityEvents.id)).limit(50);
    return c.json({ items });
  })
  .post('/security-events/:id/read', requireSession(), async (c) => {
    const id = z.coerce.number().int().positive().max(2147483647).parse(c.req.param('id'));
    const [row] = await db.update(securityEvents).set({ readAt: sql`coalesce(${securityEvents.readAt}, now())` })
      .where(and(eq(securityEvents.id, id), eq(securityEvents.userId, c.var.auth.userId))).returning({ id: securityEvents.id });
    return row ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  })
  .get('/status', async (c) => {
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(users);
    const uid = await readSession(c);
    const user = uid ? verifiedSessionUser(c) : null;
    c.header('Cache-Control', 'no-store');
    return c.json({ needsSetup: count === 0, multiUser: count > 1, user: user ? publicUser(user) : null, ...(user?.mustChangePassword ? { mustChangePassword: true } : {}) });
  })
  .post('/setup', async (c) => {
    const body = credentials.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues[0]?.message }, 400);
    // 已经初始化过就直接拒绝，不白算哈希；哈希比较慢，放在锁外面算
    if (await db.$count(users)) return c.json({ error: t().common.auth.alreadySetup }, 409);
    const passwordHash = await hashPassword(body.data.password);
    const created = await db.transaction(async (tx) => {
      // 事务级咨询锁让并发的初始化请求排队：否则两个请求都看到 0 个用户，会各建一个管理员
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:setup'))`);
      const [{ count }] = await tx.select({ count: sql<number>`count(*)::int` }).from(users);
      if (count > 0) return null;
      const [u] = await tx
        .insert(users)
        .values({ username: body.data.username, passwordHash, role: 'admin', locale: normalizeLocale(body.data.locale) ?? 'zh-CN' })
        .returning();
      await claimLegacy(tx, u!.id);
      return u;
    });
    if (!created) return c.json({ error: t().common.auth.alreadySetup }, 409);
    await issueSession(c, created);
    await rememberUserLocale(created.id, created.locale as Locale);
    // 旧库没有用户时，认领到的已启用邮箱在初始化后立即开始同步。
    void resolveScope(created.id).then((scope) => syncEngine.syncAll(scope)).catch((err) => console.warn('[sync] 初始化后启动同步失败', err));
    audit(`user:${created.id}`, 'auth.setup', { detail: { username: created.username } });
    return c.json(publicUser(created));
  })
  .post('/login', async (c) => {
    const raw = await c.req.json().catch(() => ({})) as { username?: unknown } | null;
    const body = loginCredentials.safeParse(raw);
    const attempted = typeof raw?.username === 'string' && raw.username.trim().length <= 64 ? raw.username.trim() : undefined;
    const user = attempted ? await db.query.users.findFirst({ where: eq(users.username, attempted) }) : null;
    const keys = attemptKeys(c, user ? { userId: user.id } : { username: attempted });
    if (!tryBeginAttempt(keys)) {
      await recordBreakGlassLogin(user, c, false, 'rate_limited');
      audit('anonymous', 'auth.login_blocked', { detail: { username: attempted } });
      return c.json({ error: t().common.auth.tooManyAttempts }, 429);
    }
    if (!user || user.disabledAt || !(await passwordLoginAllowed(user)) || !body.success || !(await verifyPassword(body.data.password, user.passwordHash))) {
      await recordBreakGlassLogin(user, c, false, 'invalid_credentials');
      audit('anonymous', 'auth.login_failed', { detail: { username: attempted } });
      return c.json({ error: t().common.auth.wrongCredentials }, 401);
    }
    attemptSucceeded(keys);
    // 校验期间密码被改了：校验过的是旧密码，不签发
    if (!(await issueSession(c, user, 'password'))) {
      await recordBreakGlassLogin(user, c, false, 'session_changed');
      return c.json({ error: t().common.auth.wrongCredentials }, 401);
    }
    await recordBreakGlassLogin(user, c, true);
    audit(`user:${user.id}`, 'auth.login');
    return c.json(publicUser(user));
  })
  // 修改用户名 / 密码，都要验证当前密码；改密码后其他设备的登录失效，当前设备重新签发会话
  .put('/account', requireSession(), async (c) => {
    const body = accountUpdate.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.issues[0]?.message }, 400);
    const { currentPassword, username, newPassword } = body.data;
    const user = verifiedSessionUser(c);
    if (!user) return c.json({ error: 'unauthorized' }, 401);
    if (user.mustChangePassword) {
      if (!newPassword || username !== undefined) return passwordChangeRequired(c);
      if (newPassword === currentPassword) return c.json({ error: 'password_unchanged' }, 400);
    }
    // 检查和计数紧挨着密码校验，中间没有 await，并发请求不能一起越过限额
    const keys = attemptKeys(c, { userId: user.id });
    if (!tryBeginAttempt(keys)) return c.json({ error: t().common.auth.tooManyAttempts }, 429);
    if (!(await verifyPassword(currentPassword, user.passwordHash))) return c.json({ error: t().common.auth.wrongCurrentPassword }, 400);
    attemptSucceeded(keys);
    const renamed = username !== undefined && username !== user.username;
    if (!renamed && !newPassword) return c.json(publicUser(user));
    if (renamed) {
      const taken = await db.query.users.findFirst({ where: eq(users.username, username) });
      if (taken) return c.json({ error: t().common.auth.usernameTaken }, 409);
    }
    const [updated] = await db
      .update(users)
      // 改密码时纪元也加一：其他设备的会话失效，并保证「纪元相同 = 密码哈希相同」，会话缓存只需比较纪元
      .set({ ...(renamed ? { username } : {}), ...(newPassword ? { passwordHash: await hashPassword(newPassword), mustChangePassword: false, sessionEpoch: sql`${users.sessionEpoch} + 1` } : {}) })
      .where(and(eq(users.id, user.id), eq(users.sessionEpoch, user.sessionEpoch), isNull(users.disabledAt)))
      .returning();
    if (!updated) return c.json({ error: 'unauthorized' }, 401);
    if (newPassword) {
      disconnectUserStreams(user.id, 'sessions');
      if (user.mustChangePassword) audit(`user:${user.id}`, 'user.password_changed_after_reset', { target: `user:${user.id}` });
      if (!(await reissueSession(c, updated))) return c.json({ error: 'unauthorized' }, 401);
    }
    audit(`user:${user.id}`, 'user.update', { detail: { username: renamed ? username : undefined, password: Boolean(newPassword) } });
    return c.json(publicUser(updated));
  })
  // 界面语言：跟账号走，换设备也一样；通知、报告、AI 回答也按它生成
  .put('/locale', requireSession(), async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { locale?: unknown };
    if (!isLocale(body.locale)) return c.json({ error: t().common.auth.unsupportedLocale }, 400);
    const user = verifiedSessionUser(c)!;
    const [updated] = await db.update(users).set({ locale: body.locale })
      .where(and(eq(users.id, user.id), eq(users.sessionEpoch, user.sessionEpoch), isNull(users.disabledAt))).returning();
    if (!updated) return c.json({ error: 'unauthorized' }, 401);
    await rememberUserLocale(updated.id, body.locale);
    return c.json(publicUser(updated));
  })
  .post('/logout', async (c) => {
    // 和其他写请求一样要求 x-damail 头：退出会让所有设备下线，不能被同站的其他页面伪造请求触发
    if (c.req.header('x-damail') !== '1') return c.json({ error: 'missing x-damail header' }, 403);
    const uid = await readSession(c);
    const logoutUrl = c.req.query('sso') === '1' ? await ssoLogoutUrl(c).catch(() => undefined) : undefined;
    if (uid && await revokeSessions(c, uid)) audit(`user:${uid}`, 'auth.logout');
    clearSession(c);
    return c.json({ ok: true, ...(logoutUrl ? { logoutUrl } : {}) });
  });
