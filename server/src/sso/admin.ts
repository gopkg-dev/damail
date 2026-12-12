import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { actorOf, requireAdmin, requireSession, disconnectUserStreams, SESSION_TTL, type AppEnv } from '../auth/index.js';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { lockMemberChanges } from '../auth/member-changes.js';
import { ActionError } from '../services/actions.js';
import { recordSecurityEvent } from '../services/security-events.js';
import { audit } from '../lib/audit.js';
import { encryptSecret, sha256 } from '../lib/crypto.js';
import { assertIdpUrl, backchannelUrl, callbackUrl, clearOidcCache, discovery, jwks, SsoError } from './oidc.js';
import { identityProviders, scimTokens, ssoRevokedSubjects, ssoSessions, userIdentities, type IdentityProvider } from './schema.js';
import { getSsoPolicy, saveSsoPolicy } from './settings.js';
import { assertCanUnlink, assertPrebindAllowed, bindIdentity, hasAvailableAdmin, unlinkIdentity, type Tx } from './users.js';

function adminWrite<T>(c: Context<AppEnv>, action: (tx: Tx, actor: string) => Promise<T>) {
  return db.transaction(async (tx) => action(tx, await lockMemberChanges(tx, c)));
}

const id = z.coerce.number().int().positive();
const claim = z.string().trim().min(1).max(200);
const providerInput = z.object({
  slug: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/).refine((v) => !['providers', 'policy', 'identities', 'logout'].includes(v)),
  name: z.string().trim().min(1).max(100), type: z.literal('oidc').default('oidc'),
  issuer: z.string().url('invalid_idp_url').max(2000).refine((v) => { try { const u = assertIdpUrl(v); return !u.search; } catch { return false; } }, 'invalid_idp_url'),
  clientId: z.string().trim().min(1).max(1000), clientSecret: z.string().max(8000).optional(),
  scopes: z.string().trim().max(1000).default('openid profile email').refine((v) => v.split(/\s+/).includes('openid'), 'openid_scope_required'),
  claims: z.object({ username: claim, email: claim, name: claim, groups: claim }).default({ username: 'preferred_username', email: 'email', name: 'name', groups: 'groups' }),
  allowedEmailDomains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/)).max(100).default([]),
  jitProvisioning: z.boolean().default(false), defaultRole: z.enum(['admin', 'member']).default('member'),
  adminGroups: z.array(z.string().min(1).max(200)).max(100).default([]),
  requireEmailVerified: z.boolean().default(true), enabled: z.boolean().default(false),
  sessionMaxAgeSec: z.number('invalid_session_max_age').int('invalid_session_max_age')
    .min(300, 'invalid_session_max_age').max(SESSION_TTL, 'invalid_session_max_age').nullable().optional(),
});
function publicProvider(p: IdentityProvider) {
  const { clientSecretEnc, ...rest } = p;
  return { ...rest, hasClientSecret: Boolean(clientSecretEnc), callbackUrl: callbackUrl(p), backchannelLogoutUrl: backchannelUrl(p) };
}
async function existingProvider(providerId: number, client: typeof db | Tx = db) {
  const [p] = await client.select().from(identityProviders).where(eq(identityProviders.id, providerId));
  if (!p) throw new SsoError('provider_not_found', 404);
  return p;
}
function endProviderStreams(sessions: { id: string; userId: number }[]) {
  const ids = new Set(sessions.map((session) => session.id));
  for (const userId of new Set(sessions.map((session) => session.userId))) disconnectUserStreams(userId, ids);
}
const safeTokens = { id: scimTokens.id, name: scimTokens.name, prefix: scimTokens.prefix, providerId: scimTokens.providerId, createdAt: scimTokens.createdAt, lastUsedAt: scimTokens.lastUsedAt, revokedAt: scimTokens.revokedAt };
export const ssoAdminRoutes = new Hono<AppEnv>()
  .use('*', requireSession(), requireAdmin())
  .use('*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); })
  .onError((error, c) => {
    if (error instanceof ActionError) return c.json({ error: error.message }, error.status);
    if (error instanceof SsoError) return c.json({ error: error.code }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: error.issues[0]?.message ?? 'invalid_request' }, 400);
    // 只返回稳定错误码；数据库错误可能包含 client_secret_enc 或用户属性。
    if ((error as { cause?: { code?: string } }).cause?.code === '23505') return c.json({ error: 'already_exists' }, 409);
    return c.json({ error: 'identity_management_failed' }, 500);
  })
  .get('/providers', async (c) => c.json({ items: (await db.select().from(identityProviders).orderBy(identityProviders.id)).map(publicProvider) }))
  .get('/providers/:id', async (c) => c.json(publicProvider(await existingProvider(id.parse(c.req.param('id'))))))
  .post('/providers', async (c) => {
    const { clientSecret, ...data } = providerInput.parse(await c.req.json());
    const [p] = await adminWrite(c, (tx) => tx.insert(identityProviders).values({ ...data, clientSecretEnc: clientSecret ? encryptSecret(clientSecret) : null }).returning());
    audit(actorOf(c.var.auth), 'sso.provider_create', { target: `provider:${p!.id}` });
    return c.json(publicProvider(p!), 201);
  })
  .put('/providers/:id', async (c) => {
    const providerId = id.parse(c.req.param('id'));
    const { clientSecret, ...data } = providerInput.parse(await c.req.json());
    const { p, sessions } = await adminWrite(c, async (tx) => {
      const before = await existingProvider(providerId, tx);
      // 已建立绑定或同步的命名空间不能被另一个身份源接管。
      const clientChanged = before.issuer !== data.issuer || before.clientId !== data.clientId;
      if (clientChanged &&
        (await tx.$count(userIdentities, eq(userIdentities.providerId, providerId))
          || await tx.$count(ssoRevokedSubjects, eq(ssoRevokedSubjects.providerId, providerId))
          || await tx.$count(scimTokens, eq(scimTokens.providerId, providerId)))) {
        throw new SsoError('provider_identity_immutable', 409);
      }
      // 不能把旧客户端的密钥隐式发送给新身份源。公共客户端需明确清空密钥。
      if (clientChanged && before.clientSecretEnc && clientSecret === undefined) throw new SsoError('client_secret_decision_required');
      if (before.enabled && !data.enabled) {
        if (!await hasAvailableAdmin(tx, { providerId })) throw new SsoError('last_login_method', 409);
      }
      const [updated] = await tx.update(identityProviders).set({
        ...data, ...(clientSecret !== undefined ? { clientSecretEnc: clientSecret ? encryptSecret(clientSecret) : null } : {}),
        updatedAt: new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1)),
      }).where(eq(identityProviders.id, providerId)).returning();
      const sessions = data.enabled ? [] : await tx.delete(ssoSessions).where(eq(ssoSessions.providerId, providerId))
        .returning({ id: ssoSessions.id, userId: ssoSessions.userId });
      return { p: updated!, sessions };
    });
    endProviderStreams(sessions);
    clearOidcCache();
    audit(actorOf(c.var.auth), 'sso.provider_update', { target: `provider:${providerId}` });
    return c.json(publicProvider(p));
  })
  .delete('/providers/:id', async (c) => {
    const providerId = id.parse(c.req.param('id'));
    const sessions = await adminWrite(c, async (tx, actor) => {
      await existingProvider(providerId, tx);
      const rows = await tx.select().from(userIdentities).where(eq(userIdentities.providerId, providerId));
      for (const uid of new Set(rows.map((r) => r.userId))) await assertCanUnlink(tx, uid, { providerId });
      const removed = await tx.delete(ssoSessions).where(eq(ssoSessions.providerId, providerId))
        .returning({ id: ssoSessions.id, userId: ssoSessions.userId });
      for (const row of rows) await recordSecurityEvent(tx, row.userId, actor, 'identity_unbound');
      await tx.delete(identityProviders).where(eq(identityProviders.id, providerId));
      return removed;
    });
    endProviderStreams(sessions);
    clearOidcCache();
    audit(actorOf(c.var.auth), 'sso.provider_delete', { target: `provider:${providerId}` });
    return c.json({ ok: true });
  })
  .post('/providers/:id/test', async (c) => {
    const p = await adminWrite(c, (tx) => existingProvider(id.parse(c.req.param('id')), tx));
    const d = await discovery(p, true);
    const keys = await jwks(d.jwks_uri, true);
    audit(actorOf(c.var.auth), 'sso.provider_test', { target: `provider:${p.id}` });
    return c.json({ ok: true, issuer: d.issuer, signingKeys: keys.length, callbackUrl: callbackUrl(p), backchannelLogoutUrl: backchannelUrl(p), rpLogout: Boolean(d.end_session_endpoint) });
  })
  .get('/policy', async (c) => c.json(await getSsoPolicy()))
  .put('/policy', async (c) => {
    const input = await c.req.json();
    const policy = await adminWrite(c, (tx) => saveSsoPolicy(input, tx));
    audit(actorOf(c.var.auth), 'sso.policy_update', { detail: policy });
    return c.json(policy);
  })
  .get('/identities', async (c) => c.json({ items: await db.select({ id: userIdentities.id, userId: userIdentities.userId, providerId: userIdentities.providerId, subject: userIdentities.subject, email: userIdentities.email, name: identityProviders.name, slug: identityProviders.slug, lastLoginAt: userIdentities.lastLoginAt }).from(userIdentities).innerJoin(identityProviders, eq(identityProviders.id, userIdentities.providerId)) }))
  .get('/users/:id/identities', async (c) => c.json({ items: await db.select().from(userIdentities).where(eq(userIdentities.userId, id.parse(c.req.param('id')))) }))
  .post('/users/:id/identities', async (c) => {
    const userId = id.parse(c.req.param('id'));
    const data = z.object({ providerId: id, subject: z.string().min(1).max(512), email: z.string().email().optional() }).parse(await c.req.json());
    const identity = await adminWrite(c, async (tx, actor) => {
      await assertPrebindAllowed(tx, userId);
      await existingProvider(data.providerId, tx);
      await recordSecurityEvent(tx, userId, actor, 'identity_bound');
      return bindIdentity(tx, userId, data.providerId, data.subject, data.email, true);
    });
    audit(actorOf(c.var.auth), 'sso.identity_bind', { target: `user:${userId}`, detail: { providerId: data.providerId } });
    return c.json(identity, 201);
  })
  .delete('/users/:id/identities/:identityId', async (c) => {
    await unlinkIdentity(id.parse(c.req.param('identityId')), id.parse(c.req.param('id')), (tx) => lockMemberChanges(tx, c));
    audit(actorOf(c.var.auth), 'sso.identity_unbind', { target: `user:${c.req.param('id')}` });
    return c.json({ ok: true });
  })
  .get('/tokens', async (c) => c.json({ baseUrl: `${config.publicUrl}/scim/v2`, items: await db.select(safeTokens).from(scimTokens).orderBy(scimTokens.id) }))
  .post('/tokens', async (c) => {
    const data = z.object({ name: z.string().trim().min(1).max(100), providerId: id }).parse(await c.req.json());
    const token = `scim_${randomBytes(32).toString('base64url')}`;
    const [row] = await adminWrite(c, async (tx) => {
      await existingProvider(data.providerId, tx);
      return tx.insert(scimTokens).values({ ...data, tokenHash: sha256(token), prefix: token.slice(0, 12) }).returning(safeTokens);
    });
    audit(actorOf(c.var.auth), 'scim.token_create', { target: `scim:${row!.id}`, detail: { providerId: data.providerId } });
    return c.json({ ...row, token }, 201);
  })
  .delete('/tokens/:id', async (c) => {
    const tokenId = id.parse(c.req.param('id'));
    const [row] = await adminWrite(c, (tx) => tx.update(scimTokens).set({ revokedAt: new Date() }).where(eq(scimTokens.id, tokenId)).returning({ id: scimTokens.id }));
    if (!row) throw new SsoError('token_not_found', 404);
    audit(actorOf(c.var.auth), 'scim.token_revoke', { target: `scim:${tokenId}` });
    return c.json({ ok: true });
  });
