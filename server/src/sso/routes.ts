import { randomBytes } from 'node:crypto';
import { and, eq, gt, lt } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { disconnectUserStreams, issueSession, reissueSession, lockVerifiedSession, readSession, readSsoSessionId, requireSession, SESSION_TTL, type AppEnv } from '../auth/index.js';
import { L } from '../i18n/index.js';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { audit } from '../lib/audit.js';
import { decryptSecret, encryptSecret, sha256, signSession, verifySession } from '../lib/crypto.js';
import { callbackUrl, discovery, exchangeCode, MAX_LOGOUT_AGE, pkceChallenge, redirectPath, SsoError, verifyIdpToken } from './oidc.js';
import { identityProviders, ssoChallenges, ssoLogoutReplays, ssoSessions, userIdentities, type IdentityProvider } from './schema.js';
import { getSsoPolicy, hasPassword } from './settings.js';
import { resolveSsoUser, unlinkIdentity, userLock } from './users.js';
import { users } from '../db/schema.js';

// HTTPS 下禁止同站其他子域通过 Domain 设入同名登录流程 cookie。
const SECURE_FLOW = config.cookieSecure || new URL(config.publicUrl).protocol === 'https:';
const COOKIE = SECURE_FLOW ? '__Host-dm_sso_flow' : 'dm_sso_flow';
const COOKIE_PATH = SECURE_FLOW ? '/' : '/api/auth/sso';
type Flow = { purpose: 'oidc'; providerId: number; revision: number; state: string; nonce: string; verifier: string; exp: number; redirect: string; linkUserId?: number; sessionDigest?: string };
const random = () => randomBytes(32).toString('base64url');
async function provider(slug: string) {
  const [p] = await db.select().from(identityProviders).where(and(eq(identityProviders.slug, slug), eq(identityProviders.enabled, true)));
  if (!p) throw new SsoError('provider_not_found', 404);
  return p;
}
async function start(c: Context<AppEnv>, p: IdentityProvider, linkUserId?: number) {
  const redirect = redirectPath(c.req.query('redirect'));
  const d = await discovery(p);
  const flow: Flow = { purpose: 'oidc', providerId: p.id, revision: p.updatedAt.getTime(), state: random(), nonce: random(), verifier: random(), exp: Math.floor(Date.now() / 1000) + 600,
    redirect, ...(linkUserId ? { linkUserId, sessionDigest: sha256(getCookie(c, 'dm_session') ?? '') } : {}) };
  // 清理过期状态，不让未完成的登录长期累积。
  await db.delete(ssoChallenges).where(lt(ssoChallenges.expiresAt, new Date()));
  await db.insert(ssoChallenges).values({ digest: sha256(flow.state), expiresAt: new Date(flow.exp * 1000) });
  // 签名机制复用现有会话；加密后避免浏览器之外的日志误收集 verifier。
  setCookie(c, COOKIE, signSession({ sealed: encryptSecret(JSON.stringify(flow)) }), { httpOnly: true, sameSite: 'Lax', secure: SECURE_FLOW, path: COOKIE_PATH, maxAge: 600 });
  const url = new URL(d.authorization_endpoint);
  for (const [k, v] of Object.entries({ response_type: 'code', client_id: p.clientId, redirect_uri: callbackUrl(p), scope: p.scopes, state: flow.state, nonce: flow.nonce, code_challenge: pkceChallenge(flow.verifier), code_challenge_method: 'S256', ...(linkUserId ? { prompt: 'login' } : {}) })) url.searchParams.set(k, v);
  return url.toString();
}
export async function ssoLogoutUrl(c: Context) {
  const id = await readSsoSessionId(c);
  if (!id) return undefined;
  const [row] = await db.select({ session: ssoSessions, provider: identityProviders }).from(ssoSessions)
    .innerJoin(identityProviders, eq(identityProviders.id, ssoSessions.providerId)).where(and(eq(ssoSessions.id, id), gt(ssoSessions.expiresAt, new Date())));
  if (!row || !row.provider.enabled) return undefined;
  const d = await discovery(row.provider);
  if (!d.end_session_endpoint) return undefined;
  const url = new URL(d.end_session_endpoint);
  // 使用 RP 的 client_id 发起登出，不把 IdP 签发的令牌交给浏览器。
  url.searchParams.delete('id_token_hint');
  url.searchParams.set('client_id', row.provider.clientId);
  url.searchParams.set('post_logout_redirect_uri', `${config.publicUrl}/`);
  return url.toString();
}

export const ssoRoutes = new Hono<AppEnv>()
  .use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); c.header('Referrer-Policy', 'no-referrer'); await next(); })
  .onError((error, c) => {
    const code = error instanceof SsoError ? error.code : 'sso_failed';
    audit('anonymous', 'auth.sso_failed', { detail: { reason: code, provider: c.req.param('slug') } });
    const status = error instanceof SsoError ? error.status : 400;
    if (c.req.path.endsWith('/callback') && c.req.header('accept')?.includes('text/html')) {
      const title = L('单点登录失败', 'Single sign-on failed');
      const tip = L('请重新登录。若问题持续，请将错误码提供给管理员。', 'Try signing in again. If this continues, share the error code with your administrator.');
      const safeCode = /^[a-z_]+$/.test(code) ? code : 'sso_failed';
      return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
        <main><h1>${title}</h1><p>${tip}</p><p><code>${safeCode}</code></p><a href="/">${L('返回首页', 'Return home')}</a></main>`, status);
    }
    return c.json({ error: code }, status);
  })
  .get('/providers', async (c) => c.json(await db.select({ slug: identityProviders.slug, name: identityProviders.name }).from(identityProviders).where(eq(identityProviders.enabled, true))))
  .get('/policy', async (c) => c.json({ disableMemberPassword: (await getSsoPolicy()).disableMemberPassword }))
  .get('/identities', requireSession(), async (c) => {
    const items = await db.select({ id: userIdentities.id, providerId: userIdentities.providerId, subject: userIdentities.subject, email: userIdentities.email, name: identityProviders.name, slug: identityProviders.slug, lastLoginAt: userIdentities.lastLoginAt })
      .from(userIdentities).innerJoin(identityProviders, eq(identityProviders.id, userIdentities.providerId)).where(eq(userIdentities.userId, c.var.auth.userId));
    const user = await db.query.users.findFirst({ where: eq(users.id, c.var.auth.userId) });
    return c.json({ items, breakGlass: !!user?.breakGlass, hasPassword: user ? hasPassword(user) : false });
  })
  .delete('/identities/:id', requireSession(), async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('id'));
    const { identity, user } = await unlinkIdentity(id, c.var.auth.userId, (tx) => lockVerifiedSession(c, tx));
    audit(`user:${user.id}`, 'auth.sso_unlink', { target: `identity:${id}`, detail: { providerId: identity.providerId } });
    // 保留当前会话的登录方式。若本次解绑已撤销当前 SSO 会话，则重新登录。
    await reissueSession(c, user);
    return c.json({ ok: true });
  })
  .get('/logout', requireSession(), async (c) => c.json({ available: Boolean(await ssoLogoutUrl(c).catch(() => undefined)) }))
  .get('/:slug/start', async (c) => c.redirect(await start(c, await provider(c.req.param('slug')))))
  .post('/:slug/link/start', requireSession(), async (c) => c.json({ url: await start(c, await provider(c.req.param('slug')), c.var.auth.userId) }))
  .get('/:slug/callback', async (c) => {
    const cookie = getCookie(c, COOKIE);
    deleteCookie(c, COOKIE, { path: COOKIE_PATH, secure: SECURE_FLOW });
    const signed = cookie ? verifySession<{ sealed: string }>(cookie) : null;
    let flow: Flow;
    try { flow = JSON.parse(decryptSecret(signed!.sealed)) as Flow; } catch { throw new SsoError('invalid_state'); }
    const p = await provider(c.req.param('slug'));
    const state = c.req.query('state');
    if (flow.purpose !== 'oidc' || flow.exp <= Date.now() / 1000 || flow.providerId !== p.id || flow.revision !== p.updatedAt.getTime() || !state || state !== flow.state) throw new SsoError('invalid_state');
    const [consumed] = await db.delete(ssoChallenges).where(and(eq(ssoChallenges.digest, sha256(state)), gt(ssoChallenges.expiresAt, new Date()))).returning();
    if (!consumed) throw new SsoError('replayed_state');
    if (flow.linkUserId && (await readSession(c) !== flow.linkUserId || flow.sessionDigest !== sha256(getCookie(c, 'dm_session') ?? ''))) throw new SsoError('link_session_changed', 403);
    const code = c.req.query('code');
    if (c.req.query('error') || !code || code.length > 8192) throw new SsoError('authorization_failed');
    const result = await exchangeCode(p, code, flow.verifier, flow.nonce);
    const id = random();
    const user = await resolveSsoUser(p, result.claims, flow.linkUserId
      ? { link: { userId: flow.linkUserId, verify: (tx) => lockVerifiedSession(c, tx) } }
      : { session: { id, sid: result.idClaims.sid, expiresAt: new Date(Date.now() + (p.sessionMaxAgeSec ?? SESSION_TTL) * 1000) } });
    if (!flow.linkUserId && !(await issueSession(c, user, { ssoSessionId: id }))) throw new SsoError('user_unavailable', 403);
    audit(`user:${user.id}`, flow.linkUserId ? 'auth.sso_link' : 'auth.sso_login', { detail: { providerId: p.id } });
    return c.redirect(redirectPath(flow.redirect), 303);
  })
  .post('/:slug/backchannel-logout', async (c) => {
    const p = await provider(c.req.param('slug'));
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      throw new SsoError('invalid_logout_token');
    }
    const form = await c.req.parseBody({ all: true });
    if (typeof form.logout_token !== 'string') throw new SsoError('invalid_logout_token');
    const claims = await verifyIdpToken(p, form.logout_token, { logout: true });
    const sessions = await db.transaction(async (tx) => {
      await userLock(tx);
      const current = await tx.query.identityProviders.findFirst({ where: eq(identityProviders.id, p.id) });
      if (!current?.enabled || current.updatedAt.getTime() !== p.updatedAt.getTime()) throw new SsoError('provider_changed');
      await tx.delete(ssoLogoutReplays).where(lt(ssoLogoutReplays.expiresAt, new Date()));
      const [entry] = await tx.insert(ssoLogoutReplays).values({
        providerId: p.id, jtiHash: sha256(String(claims.jti)),
        expiresAt: new Date((claims.iat + MAX_LOGOUT_AGE + 60) * 1000),
      }).onConflictDoNothing().returning();
      if (!entry) throw new SsoError('replayed_logout_token');
      return tx.delete(ssoSessions).where(and(eq(ssoSessions.providerId, p.id),
        typeof claims.sub === 'string' ? eq(ssoSessions.subject, claims.sub) : undefined,
        typeof claims.sid === 'string' ? eq(ssoSessions.sid, claims.sid) : undefined,
      )).returning({ id: ssoSessions.id, userId: ssoSessions.userId });
    });
    const sessionIds = new Set(sessions.map((session) => session.id));
    for (const id of new Set(sessions.map((session) => session.userId))) disconnectUserStreams(id, sessionIds);
    audit('sso', 'auth.sso_backchannel_logout', { detail: { providerId: p.id, count: sessions.length } });
    return c.body(null, 200);
  });
