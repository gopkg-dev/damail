import { timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { config } from '../config.js';
import { audit } from '../lib/audit.js';
import { sha256 } from '../lib/crypto.js';
import { finishMemberRemoval, refreshMemberAccess, removeMemberInTransaction, setMemberAccess } from './lifecycle.js';
import { SsoError } from './oidc.js';
import { scimTokens, scimUsers, userIdentities } from './schema.js';
import { applyScimPatch, identitySchema, pagination, parseFilter, parseScimUser, SCIM_ERROR, SCIM_IDENTITY, SCIM_LIST, SCIM_USER, ScimError, userSchema, type ScimInput } from './scim-protocol.js';
import { getSsoPolicy } from './settings.js';
import { initializeMember } from '../services/member-defaults.js';
import { recordSecurityEvent } from '../services/security-events.js';
import { assertPrebindAllowed, bindIdentity, protectLastAdmin, unusablePassword, userLock, type Tx } from './users.js';
type ScimPrincipal = { id: number; providerId: number };
type ScimEnv = { Variables: { scim: ScimPrincipal } };

async function lockScimToken(tx: Tx, token: ScimPrincipal) {
  // 吊销与写操作按令牌行锁排序，已吊销的令牌不能继续提交写入。
  const result = await tx.execute(sql`SELECT 1 FROM scim_tokens WHERE id = ${token.id} AND revoked_at IS NULL FOR UPDATE`);
  if (!result.rows.length) throw new ScimError(401, 'Invalid SCIM credential');
}
const location = (id: number) => `${config.publicUrl}/scim/v2/Users/${id}`;
const list = (Resources: unknown[], totalResults = Resources.length, startIndex = 1) => ({ schemas: [SCIM_LIST], totalResults, startIndex, itemsPerPage: Resources.length, Resources });
const resourceType = { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: SCIM_USER, schemaExtensions: [{ schema: SCIM_IDENTITY, required: false }], meta: { resourceType: 'ResourceType', location: `${config.publicUrl}/scim/v2/ResourceTypes/User` } };
const baseQuery = (providerId: number) => db.select({ profile: scimUsers, user: users }).from(scimUsers).innerJoin(users, eq(users.id, scimUsers.userId)).where(eq(scimUsers.providerId, providerId));
type Row = Awaited<ReturnType<typeof baseQuery>>[number];
async function serialize(row: Row) {
  const [identity] = await db.select({ subject: userIdentities.subject }).from(userIdentities).where(and(eq(userIdentities.providerId, row.profile.providerId), eq(userIdentities.userId, row.user.id))).limit(1);
  return { schemas: [SCIM_USER, ...(identity ? [SCIM_IDENTITY] : [])], id: String(row.user.id), userName: row.user.username, ...(row.profile.externalId ? { externalId: row.profile.externalId } : {}), active: !row.user.disabledAt, name: row.profile.name, emails: row.profile.emails,
    ...(identity ? { [SCIM_IDENTITY]: { subject: identity.subject } } : {}), meta: { resourceType: 'User', created: row.profile.createdAt.toISOString(), lastModified: row.profile.updatedAt.toISOString(), location: location(row.user.id) } };
}
function userId(raw: string) { if (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2_147_483_647) throw new ScimError(404, 'User not found'); return Number(raw); }
async function findUser(providerId: number, id: number) {
  const [row] = await db.select({ profile: scimUsers, user: users }).from(scimUsers).innerJoin(users, eq(users.id, scimUsers.userId)).where(and(eq(scimUsers.providerId, providerId), eq(scimUsers.userId, id)));
  if (!row) throw new ScimError(404, 'User not found');
  return row;
}
async function owned(tx: Tx, providerId: number, id: number) {
  const [row] = await tx.select().from(scimUsers).where(and(eq(scimUsers.providerId, providerId), eq(scimUsers.userId, id)));
  if (!row) throw new ScimError(404, 'User not found');
  return row;
}
async function applySubject(tx: Tx, token: ScimPrincipal, id: number, input: ScimInput, role: 'admin' | 'member' = 'member') {
  const { providerId } = token;
  const subject = input[SCIM_IDENTITY]?.subject;
  if (!subject) return;
  const [current] = await tx.select().from(userIdentities).where(and(eq(userIdentities.providerId, providerId), eq(userIdentities.userId, id)));
  if (current && current.subject !== subject) throw new ScimError(409, 'OIDC subject is immutable; use identity management', 'mutability');
  if (!current && role === 'admin') throw new ScimError(403, 'An administrator must bind this identity');
  if (current) return;
  await assertPrebindAllowed(tx, id);
  await recordSecurityEvent(tx, id, `scim:${token.id}`, 'identity_bound');
  await bindIdentity(tx, id, providerId, subject, input.emails.find((e) => e.primary)?.value ?? input.emails[0]?.value);
}
async function updateUser(token: ScimPrincipal, id: number, body: unknown, patch: boolean) {
  const { providerId } = token;
  const result = await db.transaction(async (tx) => {
    await userLock(tx);
    await lockScimToken(tx, token);
    const profile = await owned(tx, providerId, id);
    const user = await tx.query.users.findFirst({ where: eq(users.id, id) });
    if (!user) throw new ScimError(404, 'User not found');
    if (user.breakGlass) throw new ScimError(409, 'break_glass_protected', 'mutability');
    const current: ScimInput = { userName: user.username, ...(profile.externalId ? { externalId: profile.externalId } : {}), active: !user.disabledAt, name: profile.name, emails: profile.emails };
    const input = patch ? applyScimPatch(current, body) : parseScimUser(body, current.active);
    if ((input.externalId ?? null) !== profile.externalId) await assertPrebindAllowed(tx, id);
    const changed = input.active !== current.active;
    if (changed && !input.active) await protectLastAdmin(tx, user);
    if (await tx.$count(users, sql`lower(${users.username}) = lower(${input.userName}) AND ${users.id} <> ${id}`)) throw new ScimError(409, 'userName already exists', 'uniqueness');
    await tx.update(users).set({ username: input.userName }).where(eq(users.id, id));
    await tx.update(scimUsers).set({ externalId: input.externalId ?? null, name: input.name, emails: input.emails, updatedAt: new Date() }).where(eq(scimUsers.id, profile.id));
    await applySubject(tx, token, id, input, user.role);
    if (!changed) return;
    const updated = await setMemberAccess(tx, id, { disabled: !input.active }, `scim:${token.id}`);
    await recordSecurityEvent(tx, id, `scim:${token.id}`, input.active ? 'enabled' : 'disabled');
    return updated;
  });
  if (result) await refreshMemberAccess(result, Boolean(result.disabledAt));
  return serialize(await findUser(providerId, id));
}
export const scimRoutes = new Hono<ScimEnv>()
  .use('*', async (c, next) => {
    c.header('Content-Type', 'application/scim+json; charset=utf-8'); c.header('Cache-Control', 'no-store');
    const match = /^Bearer (scim_[A-Za-z0-9_-]{43})$/i.exec(c.req.header('authorization') ?? '');
    const candidates = match ? await db.select().from(scimTokens).where(and(eq(scimTokens.prefix, match[1]!.slice(0, 12)), isNull(scimTokens.revokedAt))) : [];
    const digest = Buffer.from(sha256(match?.[1] ?? ''), 'hex');
    let token: ScimPrincipal | undefined;
    for (const candidate of candidates) {
      const stored = Buffer.from(candidate.tokenHash, 'hex');
      if (stored.length === digest.length && timingSafeEqual(stored, digest)) token = { id: candidate.id, providerId: candidate.providerId };
    }
    if (!token) { c.header('WWW-Authenticate', 'Bearer'); audit('anonymous', 'scim.auth_failed'); throw new ScimError(401, 'Invalid SCIM credential'); }
    const [active] = await db.update(scimTokens).set({ lastUsedAt: new Date() })
      .where(and(eq(scimTokens.id, token.id), isNull(scimTokens.revokedAt))).returning({ id: scimTokens.id });
    if (!active) throw new ScimError(401, 'Invalid SCIM credential');
    c.set('scim', token);
    await next();
    c.header('Content-Type', 'application/scim+json; charset=utf-8');
    audit(`scim:${token.id}`, `scim.${c.req.method.toLowerCase()}`, { target: c.req.path, detail: { providerId: token.providerId, status: c.res.status } });
  })
  .onError((error, c) => {
    const e = error instanceof ScimError ? error : error instanceof SsoError ? new ScimError(error.status === 502 ? 500 : error.status, error.code) :
      (error as { cause?: { code?: string } }).cause?.code === '23505' ? new ScimError(409, 'User or externalId already exists', 'uniqueness') : error instanceof SyntaxError ? new ScimError(400, 'Invalid JSON', 'invalidSyntax') : new ScimError(500, 'SCIM operation failed');
    return c.json({ schemas: [SCIM_ERROR], status: String(e.status), detail: e.message, ...(e.scimType ? { scimType: e.scimType } : {}) }, e.status, { 'Content-Type': 'application/scim+json; charset=utf-8' });
  })
  .get('/ServiceProviderConfig', (c) => c.json({ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'], patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false }, authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'Admin-issued SCIM token', primary: true }] }))
  .get('/ResourceTypes', (c) => c.json(list([resourceType])))
  .get('/ResourceTypes/User', (c) => c.json(resourceType))
  .get('/Schemas', (c) => c.json(list([userSchema, identitySchema])))
  .get('/Schemas/:id', (c) => { const schema = [userSchema, identitySchema].find((s) => s.id === c.req.param('id')); if (!schema) throw new ScimError(404, 'Schema not found'); return c.json(schema); })
  .get('/Users', async (c) => {
    const filter = parseFilter(c.req.query('filter'));
    const page = pagination(c.req.query('startIndex'), c.req.query('count'));
    const where = and(eq(scimUsers.providerId, c.var.scim.providerId), filter ? (filter.field === 'username' ? sql`lower(${users.username}) = lower(${filter.value})` : eq(scimUsers.externalId, filter.value)) : undefined);
    const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(scimUsers).innerJoin(users, eq(users.id, scimUsers.userId)).where(where);
    const rows = page.count && page.startIndex <= count ? await db.select({ profile: scimUsers, user: users }).from(scimUsers).innerJoin(users, eq(users.id, scimUsers.userId)).where(where).orderBy(users.id).offset(page.startIndex - 1).limit(page.count) : [];
    return c.json(list(await Promise.all(rows.map(serialize)), count, page.startIndex));
  })
  .get('/Users/:id', async (c) => c.json(await serialize(await findUser(c.var.scim.providerId, userId(c.req.param('id'))))))
  .post('/Users', async (c) => {
    const input = parseScimUser(await c.req.json());
    const providerId = c.var.scim.providerId;
    const user = await db.transaction(async (tx) => {
      await userLock(tx);
      await lockScimToken(tx, c.var.scim);
      if (await tx.$count(users, sql`lower(${users.username}) = lower(${input.userName})`)) throw new ScimError(409, 'userName already exists', 'uniqueness');
      const [created] = await tx.insert(users).values({ unclaimed: true, username: input.userName, passwordHash: unusablePassword(), role: 'member', disabledAt: input.active ? null : new Date() }).returning();
      await tx.insert(scimUsers).values({ userId: created!.id, providerId, externalId: input.externalId, name: input.name, emails: input.emails });
      await initializeMember(tx, created!.id);
      await applySubject(tx, c.var.scim, created!.id, input);
      return created!;
    });
    c.header('Location', location(user.id));
    return c.json(await serialize(await findUser(providerId, user.id)), 201);
  })
  .put('/Users/:id', async (c) => c.json(await updateUser(c.var.scim, userId(c.req.param('id')), await c.req.json(), false)))
  .patch('/Users/:id', async (c) => c.json(await updateUser(c.var.scim, userId(c.req.param('id')), await c.req.json(), true)))
  .delete('/Users/:id', async (c) => {
    const id = userId(c.req.param('id'));
    const result = await db.transaction(async (tx) => {
      await userLock(tx);
      await lockScimToken(tx, c.var.scim);
      await owned(tx, c.var.scim.providerId, id);
      const user = await tx.query.users.findFirst({ where: eq(users.id, id) });
      if (!user) throw new ScimError(404, 'User not found');
      if (user.breakGlass) throw new ScimError(409, 'break_glass_protected', 'mutability');
      await protectLastAdmin(tx, user);
      if ((await getSsoPolicy(tx)).scimHardDelete) {
        const result = await removeMemberInTransaction(tx, id, `scim:${c.var.scim.id}`);
        if (result.blocked) throw new ScimError(409, 'member_has_accounts', 'mutability');
        return { removed: result.removed };
      }
      if (user.disabledAt) return { disabled: user };
      const disabled = await setMemberAccess(tx, id, { disabled: true }, `scim:${c.var.scim.id}`);
      await recordSecurityEvent(tx, id, `scim:${c.var.scim.id}`, 'disabled');
      return { disabled };
    });
    if (result.removed) await finishMemberRemoval(id, result.removed);
    else if (result.disabled) await refreshMemberAccess(result.disabled, true);
    return c.body(null, 204);
  })
  .all('/Groups', () => { throw new ScimError(501, 'Groups are not supported'); })
  .all('/Groups/*', () => { throw new ScimError(501, 'Groups are not supported'); })
  .all('*', () => { throw new ScimError(404, 'Resource not found'); });
