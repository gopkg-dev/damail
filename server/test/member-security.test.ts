import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let admin: Browser;
let providerId: number;
const api = (browser: Browser, path: string, method = 'GET', body?: unknown) => browser.request(path, {
  method, headers: { 'x-damail': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
async function login(username: string) {
  const browser = new Browser(env.base);
  assert.equal((await api(browser, '/api/auth/login', 'POST', { username, password: PASSWORD })).status, 200);
  return browser;
}
const events = '/api/auth/security-events';
const change = (id: number, disabled: boolean) => api(admin, `/api/admin/users/${id}`, 'PATCH', { disabled });
const bind = (id: number, subject: string) => api(admin, `/api/admin/sso/users/${id}/identities`, 'POST', { providerId, subject });

before(async () => {
  env = await setup();
  admin = await login('alice');
  const [provider] = await env.db.insert(env.schema.identityProviders).values({
    name: 'Test', slug: 'test', issuer: 'https://id.example.test', clientId: 'test',
  }).returning();
  providerId = provider!.id;
});
after(async () => { await env?.close(); });

test('只允许预绑定未认领且无邮箱的账户或已停用账户，首次密码登录即认领', async () => {
  const { id } = await (await api(admin, '/api/admin/users', 'POST', { username: 'new-member', password: PASSWORD })).json();
  const { db, schema: s } = env;
  assert.equal((await db.query.userSettings.findFirst({ where: eq(s.userSettings.userId, id) }))?.value.analysisEnabled, false);
  assert.equal((await bind(id, 'first')).status, 201);
  await login('new-member');
  assert.equal((await bind(id, 'second')).status, 409);
  await db.update(s.users).set({ unclaimed: true }).where(eq(s.users.id, env.users.bob.id));
  await db.update(s.accounts).set({ userId: env.users.bob.id }).where(eq(s.accounts.id, env.accounts.home.id));
  assert.equal((await bind(env.users.bob.id, 'third')).status, 409);
  const callback = await admin.request('/api/auth/sso/test/callback', { headers: { accept: 'text/html' } });
  assert.equal(callback.status, 400);
  assert.match(callback.headers.get('content-type')!, /text\/html/);
  assert.match(await callback.text(), /invalid_state/);
});

test('成员可查停用期间的双向过户及身份变更，管理员不能读取或标记他人的记录', async () => {
  const { db, schema: s, users: { bob }, accounts: { home } } = env;
  const [other] = await db.insert(s.users).values({ username: 'recipient', passwordHash: bob.passwordHash }).returning();
  await db.insert(s.channels).values({ userId: bob.id, name: 'changes', type: 'webhook', configEnc: 'x', events: ['security.account'] });
  const move = (toUserId: number) => api(admin, `/api/admin/accounts/${home.id}/transfer`, 'POST', { toUserId });
  assert.equal((await change(bob.id, true)).status, 200);
  const identity = await bind(bob.id, 'third');
  assert.equal(identity.status, 201);
  const { id } = await identity.json();
  assert.equal((await api(admin, `/api/admin/sso/users/${bob.id}/identities/${id}`, 'DELETE')).status, 200);
  assert.equal((await move(other!.id)).status, 200);
  assert.equal(await db.$count(s.jobs, eq(s.jobs.type, 'notify')), 0);
  assert.equal((await change(bob.id, false)).status, 200);
  assert.equal((await change(other!.id, true)).status, 200);
  assert.equal((await move(bob.id)).status, 200);
  const member = await login('bob');
  const { items } = await (await api(member, events + '?unread=1')).json();
  assert.deepEqual(items.map((e: { event: string }) => e.event), ['transfer_in', 'enabled', 'transfer_out', 'identity_unbound', 'identity_bound', 'disabled']);
  assert.equal(items[0].email, home.email);
  assert.equal(items[2].actor, 'alice');
  assert.deepEqual((await (await api(admin, events)).json()).items, []);
  const read = events + '/' + items[0].id + '/read';
  assert.equal((await api(admin, read, 'POST')).status, 404);
  assert.equal((await api(member, read, 'POST')).status, 200);
  assert.equal((await (await api(member, events + '?unread=1')).json()).items.length, 5);
  assert.ok((await (await api(member, events)).json()).items[0].readAt);
  assert.equal((await api(admin, `/api/admin/users/${bob.id}/reset-password`, 'POST', { password: PASSWORD })).status, 200);
  const notices = await db.select().from(s.jobs).where(eq(s.jobs.type, 'notify'));
  assert.equal(notices.length, 3);
  assert.ok(notices.every((n) => n.payload.userId === bob.id));
  assert.equal(await db.$count(s.securityEvents, eq(s.securityEvents.event, 'password_reset')), 1);
});

test('仅绑定停用身份源的管理员不能作为最后管理员的替代者', async () => {
  const { db, schema: s, users: { alice } } = env;
  const [other] = await db.insert(s.users).values({ username: 'sso-only', passwordHash: 'sso!', role: 'admin' }).returning();
  await db.insert(s.userIdentities).values({ userId: other!.id, providerId, subject: 'admin' });
  const res = await change(alice.id, true);
  assert.equal((await res.json()).error, 'last_admin');
  const { hasAvailableAdmin } = await import('../src/sso/users.js');
  await db.transaction(async (tx) => {
    await tx.update(s.identityProviders).set({ enabled: true }).where(eq(s.identityProviders.id, providerId));
    assert.equal(await hasAvailableAdmin(tx, { userId: alice.id }), true);
    await tx.update(s.users).set({ disabledAt: new Date() }).where(eq(s.users.id, alice.id));
    assert.equal(await hasAvailableAdmin(tx, { providerId }), false);
    await tx.update(s.users).set({ disabledAt: null }).where(eq(s.users.id, alice.id));
  });
});

test('SSO 写入等待成员锁后重新验证会话', async () => {
  const { userLock } = await import('../src/services/member-lock.js');
  let pending!: Promise<Response>;
  await env.db.transaction(async (tx) => {
    await userLock(tx);
    pending = api(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: true });
    const signal = AbortSignal.timeout(5000);
    while (!(await tx.execute(sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
      AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount) await delay(10, undefined, { signal });
    await tx.update(env.schema.users).set({ sessionEpoch: 1 }).where(eq(env.schema.users.id, env.users.alice.id));
  });
  assert.equal((await pending).status, 403);
  assert.equal((await (await api(admin, '/api/auth/sso/policy')).json()).disableMemberPassword, false);
});
