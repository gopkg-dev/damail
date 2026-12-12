import { and, desc, eq, lt } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { actorOf, disconnectUserStreams, lockVerifiedSession, requireAdmin, requireSession, verifiedSessionUser, type AppEnv } from '../auth/index.js';
import { db } from '../db/index.js';
import { accountGrants, accounts, grantScopes, outboundAudit, settings, users } from '../db/schema.js';
import { L } from '../i18n/index.js';
import { audit } from '../lib/audit.js';
import { ActionError } from '../services/actions.js';
import { userLock } from '../services/member-lock.js';
import { OUTBOUND_KEY, outboundEnabled } from '../services/outbound-audit.js';
import { claimReply, updateGrant } from '../services/sharing.js';

const id = z.coerce.number().int().positive().max(2147483647);
const input = z.object({ username: z.string().trim().min(1).max(128), scopes: z.array(z.enum(grantScopes)).min(1).max(4) })
  .refine(({ scopes }) => scopes.includes('read') && (!scopes.includes('send') || scopes.includes('draft')),
    { error: () => L('委派需要读取权限，发信还需要草稿权限', 'Delegation requires read access. Sending also requires draft access.') });

export const sharingRoutes = new Hono<AppEnv>()
  .use(requireSession())
  .get('/accounts/:id/grants', async c => {
    const accountId = id.parse(c.req.param('id'));
    const owner = c.var.auth.userId;
    if (!await db.$count(accounts, and(eq(accounts.id, accountId), eq(accounts.userId, owner)))) return c.json({ error: 'not found' }, 404);
    return c.json(await db.select({ userId: users.id, username: users.username, scopes: accountGrants.scopes,
      createdAt: accountGrants.createdAt }).from(accountGrants).innerJoin(users, eq(users.id, accountGrants.userId))
      .where(and(eq(accountGrants.accountId, accountId), eq(accountGrants.grantedBy, owner))).orderBy(users.username));
  })
  .on(['PUT', 'DELETE'], ['/accounts/:id/grants', '/accounts/:id/grants/:userId'], async c => {
    const accountId = id.parse(c.req.param('id'));
    const userId = c.req.param('userId');
    if ((c.req.method === 'DELETE') !== Boolean(userId)) return c.json({ error: 'not found' }, 404);
    const data = userId ? undefined : input.parse(await c.req.json().catch(() => null));
    const recipient = await db.transaction(async tx => {
      await userLock(tx);
      if (!await lockVerifiedSession(c, tx)) throw new ActionError('unauthorized', 403);
      return updateGrant(tx, verifiedSessionUser(c)!, accountId, data?.username ?? id.parse(userId),
        data && grantScopes.filter(s => data.scopes.includes(s)));
    });
    disconnectUserStreams(recipient);
    return c.json({ ok: true });
  })
  .on(['PUT', 'DELETE'], '/messages/:id/claim', async c => {
    const messageId = z.coerce.number().int().positive().parse(c.req.param('id'));
    const take = c.req.method === 'PUT';
    const { accountId } = await claimReply(c.var.auth.userId, messageId, take);
    audit(actorOf(c.var.auth), take ? 'message.claim' : 'message.release', { accountId, target: `message:${messageId}` });
    return c.json({ ok: true });
  })
  .get('/outbound', async c => c.json({ enabled: await outboundEnabled() }))
  .put('/outbound', requireAdmin(), async c => {
    const value = z.object({ enabled: z.boolean() }).parse(await c.req.json().catch(() => null));
    await db.transaction(async tx => {
      await userLock(tx);
      if (!await lockVerifiedSession(c, tx) || !await tx.$count(users, and(eq(users.id, c.var.auth.userId), eq(users.role, 'admin'))))
        throw new ActionError('admin_required', 403);
      await tx.insert(settings).values({ key: OUTBOUND_KEY, value }).onConflictDoUpdate({
        target: settings.key, set: { value, updatedAt: new Date() },
      });
    });
    audit(actorOf(c.var.auth), 'outbound.policy', { detail: value });
    return c.json(value);
  })
  .get('/outbound/records', requireAdmin(), async c => {
    if (!await outboundEnabled()) return c.json({ error: 'not found' }, 404);
    const before = z.coerce.number().int().positive().optional().parse(c.req.query('before'));
    c.header('Cache-Control', 'no-store');
    const items = await db.select({ id: outboundAudit.id, sentAt: outboundAudit.sentAt, sender: outboundAudit.sender,
      recipients: outboundAudit.recipients, subject: outboundAudit.subject }).from(outboundAudit)
      .where(before ? lt(outboundAudit.id, before) : undefined).orderBy(desc(outboundAudit.id)).limit(50);
    audit(actorOf(c.var.auth), 'outbound.view');
    return c.json({ items });
  });
