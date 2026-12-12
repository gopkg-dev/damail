import assert from 'node:assert/strict';
import { before, after, test, mock } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, PASSWORD, setup, obtainTokens, mcp, type Env } from './helpers.js';
import { mockIdp } from './sso-mock.js';
import { SCIM_IDENTITY, SCIM_PATCH, SCIM_USER, SCIM_ERROR, applyScimPatch } from '../src/sso/scim-protocol.js';
let env: Env;
let admin: Browser;
let idp: Awaited<ReturnType<typeof mockIdp>>;
let token: string;
let tokenId: number;
let providerId: number;
let userId: string;
const adminRequest = (url: string, method = 'GET', body?: unknown) => admin.request(url, { method, headers: { 'x-damail': '1', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const request = (path: string, method = 'GET', body?: unknown, auth: string | null = token) => fetch(`${env.base}/scim/v2${path}`, { method, headers: { 'content-type': 'application/scim+json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const patch = (Operations: unknown[]) => ({ schemas: [SCIM_PATCH], Operations });
before(async () => {
  env = await setup(); idp = await mockIdp(); admin = new Browser(env.base);
  assert.equal((await adminRequest('/api/auth/login', 'POST', { username: 'alice', password: PASSWORD })).status, 200);
  const p = await (await adminRequest('/api/admin/sso/providers', 'POST', { name: 'SCIM', slug: 'scim-company', issuer: idp.issuer, clientId: 'damail', clientSecret: 'secret', enabled: true })).json(); providerId = p.id;
  const r = await adminRequest('/api/admin/sso/tokens', 'POST', { name: 'HR', providerId }); assert.equal(r.status, 201); const t = await r.json(); token = t.token; tokenId = t.id;
});
after(async () => { await idp?.close(); await env?.close(); });
test('SCIM authentication rejects missing, wrong, API key and session credentials; hashes only', async () => {
  for (const credential of [null, 'wrong', env.apiKey.value, `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`]) {
    const r = await request('/Users', 'GET', undefined, credential); assert.equal(r.status, 401); assert.deepEqual((await r.json()).schemas, [SCIM_ERROR]);
  }
  const row = await env.db.query.scimTokens.findFirst({ where: eq(env.schema.scimTokens.id, tokenId) }); assert.notEqual(row!.tokenHash, token); assert.equal(row!.tokenHash.length, 64);
  const listed = await (await adminRequest('/api/admin/sso/tokens')).json(); assert.equal(listed.items[0].token, undefined); assert.equal(listed.items[0].tokenHash, undefined);
  assert.equal((await admin.request('/scim/v2/Users')).status, 401);
});
test('service metadata advertises subset and no Groups', async () => {
  for (const path of ['/ServiceProviderConfig', '/ResourceTypes', '/ResourceTypes/User', '/Schemas', `/Schemas/${encodeURIComponent(SCIM_USER)}`]) { const r = await request(path); assert.equal(r.status, 200); assert.match(r.headers.get('content-type')!, /application\/scim\+json/); }
  assert.equal((await request('/Groups')).status, 501);
});
test('SCIM creates member with explicit OIDC subject and returns RFC resource', async () => {
  const r = await request('/Users', 'POST', { schemas: [SCIM_USER, SCIM_IDENTITY], userName: 'provisioned', externalId: 'hr-1', active: true, name: { givenName: 'Pat' }, emails: [{ value: 'employee@example.com', primary: true }], [SCIM_IDENTITY]: { subject: 'employee-1' } });
  assert.equal(r.status, 201, await r.clone().text()); const u = await r.json(); userId = u.id; assert.equal(r.headers.get('location'), u.meta.location); assert.equal(u[SCIM_IDENTITY].subject, 'employee-1');
  const row = await env.db.query.users.findFirst({ where: eq(env.schema.users.id, Number(userId)) }); assert.equal(row!.role, 'member'); assert.match(row!.passwordHash, /^sso!/); assert.equal(row!.mustChangePassword, false);
});
test('SCIM preprovisioned account matches first SSO by subject with JIT disabled', async () => {
  const b = new Browser(env.base); const start = await b.request('/api/auth/sso/scim-company/start'); const authorize = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const callback = await b.request(authorize.headers.get('location')!); assert.equal(callback.status, 303, await callback.text());
  const u = (await (await b.request('/api/auth/status')).json()).user; assert.equal(String(u.id), userId);
});
test('首次登录后拒绝改写同步标识，个人自动分析默认关闭', async () => {
  const changed = await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'replace', path: 'externalId', value: 'replacement' }]));
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).detail, 'identity_bind_requires_unclaimed');
  const setting = await env.db.query.userSettings.findFirst({ where: eq(env.schema.userSettings.userId, Number(userId)) });
  assert.equal(setting?.value.analysisEnabled, false);
});
test('GET, pagination, userName/externalId filters and uniqueness', async () => {
  assert.equal((await request(`/Users/${userId}`)).status, 200);
  for (const filter of ['userName eq "PROVISIONED"', 'externalId eq "hr-1"']) { const list = await (await request(`/Users?filter=${encodeURIComponent(filter)}`)).json(); assert.equal(list.totalResults, 1); }
  const none = await (await request('/Users?count=0')).json(); assert.equal(none.totalResults, 1); assert.equal(none.Resources.length, 0);
  const page = await (await request('/Users?startIndex=2&count=10')).json(); assert.equal(page.Resources.length, 0);
  assert.equal((await request('/Users?filter=unsupported')).status, 400);
  const longFilter = encodeURIComponent(`externalId eq "${'x'.repeat(2050)}"`);
  assert.equal((await request(`/Users?filter=${longFilter}`)).status, 400);
  assert.equal((await (await request('/ServiceProviderConfig')).json()).filter.maxResults, 200);
  assert.equal((await request('/Users', 'POST', { userName: 'PROVISIONED' })).status, 409);
  assert.equal((await request('/Users', 'POST', { userName: 'unique-name', externalId: 'hr-1' })).status, 409);
});
test('PUT replaces profile; PATCH handles Okta/Entra object, named and filtered paths', async () => {
  const put = await request(`/Users/${userId}`, 'PUT', { userName: 'renamed', externalId: 'hr-1', name: { familyName: 'Smith' }, emails: [{ value: 'old@example.com', type: 'work' }] }); assert.equal(put.status, 200);
  const r = await request(`/Users/${userId}`, 'PATCH', patch([
    { op: 'Replace', value: { active: 'True', userName: 'provisioned' } },
    { op: 'replace', path: 'name.givenName', value: 'Pat' },
    { op: 'replace', path: 'emails[type eq "work"].value', value: 'new@example.com' },
  ])); assert.equal(r.status, 200, await r.clone().text()); const u = await r.json(); assert.equal(u.name.givenName, 'Pat'); assert.equal(u.emails[0].value, 'new@example.com');
  assert.equal((await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'replace', path: 'emails', value: [{ value: 'employee@example.com', primary: true }] }]))).status, 200);
  assert.equal((await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'replace', path: 'roles', value: ['admin'] }]))).status, 400);
  assert.equal((await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'remove', path: 'userName' }]))).status, 400);
  assert.equal((await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'replace', path: 'password', value: 'different password' }]))).status, 400);
});
test('provider-scoped tokens cannot read or modify another provider or a local account', async () => {
  const p = await (await adminRequest('/api/admin/sso/providers', 'POST', { name: 'Other', slug: 'other', issuer: idp.issuer, clientId: 'other' })).json();
  const other = await (await adminRequest('/api/admin/sso/tokens', 'POST', { name: 'Other HR', providerId: p.id })).json();
  assert.equal((await request(`/Users/${userId}`, 'GET', undefined, other.token)).status, 404);
  assert.equal((await request(`/Users/${userId}`, 'PATCH', patch([{ op: 'replace', path: 'active', value: false }]), other.token)).status, 404);
  assert.equal((await request(`/Users/${env.users.alice.id}`, 'DELETE')).status, 404);
  assert.equal((await request('/Users', 'POST', { userName: 'alice' })).status, 409);
});
test('active=false invalidates credentials and closes both IMAP connections', async (t) => {
  // 将已有的完整凭证测试成员纳入本身份源，以验证核心认证与停用的联动。
  await env.db.insert(env.schema.scimUsers).values({ providerId, userId: env.users.bob.id, externalId: 'bob-hr' });
  const b = new Browser(env.base); const login = await b.request('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'bob', password: PASSWORD }) }); assert.equal(login.status, 200);
  const { encryptSecret, generateApiKey, sha256 } = await import('../src/lib/crypto.js'); const key = generateApiKey(); await env.db.insert(env.schema.apiKeys).values({ userId: env.users.bob.id, name: 'Bob key', prefix: key.slice(0, 8), keyHash: sha256(key), scopes: ['read'] });
  const tokens = await obtainTokens(env, { user: 'bob' });
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 200);
  assert.equal((await request('/Users', 'GET', undefined, key)).status, 401);
  await env.db.update(env.schema.accounts).set({
    userId: env.users.bob.id, secretEnc: encryptSecret('mailbox password fixture'),
  }).where(eq(env.schema.accounts.id, env.accounts.home.id));
  const attempted = await request(`/Users/${env.users.bob.id}`, 'PATCH', patch([
    { op: 'add', path: `${SCIM_IDENTITY}:subject`, value: 'replacement' },
  ]));
  assert.equal(attempted.status, 409);
  assert.equal((await attempted.json()).detail, 'identity_bind_requires_unclaimed');
  const { ImapFlow } = await import('imapflow');
  const { withImapWriter } = await import('../src/sync/imap-writer.js');
  t.mock.method(ImapFlow.prototype, 'connect', async () => {});
  const close = t.mock.method(ImapFlow.prototype, 'close', () => {});
  await withImapWriter(env.accounts.home.id, async () => {});

  const { syncEngine } = await import('../src/sync/engine.js');
  const stop = mock.method(syncEngine, 'stopAccount', async () => {});
  const [grant] = await env.db.insert(env.schema.mcpAuthorizations).values({ userId: env.users.bob.id, grantId: 'bob-grant', clientId: 'test', scopes: ['mail:read'], resource: `${env.base}/mcp` }).returning();
  const r = await request(`/Users/${env.users.bob.id}`, 'PATCH', patch([{ op: 'Replace', path: 'active', value: 'False' }])); assert.equal(r.status, 200, await r.clone().text());
  assert.equal((await (await b.request('/api/auth/status')).json()).user, null);
  assert.equal((await fetch(`${env.base}/api/v1/accounts`, { headers: { authorization: `Bearer ${key}` } })).status, 401);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);
  assert.ok(stop.mock.calls.some((call) => call.arguments[0] === env.accounts.home.id));
  assert.equal(close.mock.callCount(), 1);
  stop.mock.restore();
  const g = await env.db.query.mcpAuthorizations.findFirst({ where: eq(env.schema.mcpAuthorizations.id, grant!.id) }); assert.ok(g!.revokedAt);
  assert.equal((await request(`/Users/${env.users.bob.id}`, 'PATCH', patch([{ op: 'replace', path: 'active', value: true }]))).status, 200);
  assert.equal((await (await b.request('/api/auth/status')).json()).user, null);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);
});
test('last admin protected for active=false and both delete modes', async () => {
  await env.db.insert(env.schema.scimUsers).values({ providerId, userId: env.users.alice.id });
  const subject = await request(`/Users/${env.users.alice.id}`, 'PATCH', patch([
    { op: 'add', path: `${SCIM_IDENTITY}:subject`, value: 'unapproved-admin-binding' },
  ]));
  assert.equal(subject.status, 403);
  assert.equal((await request(`/Users/${env.users.alice.id}`, 'PATCH', patch([{ op: 'replace', path: 'active', value: false }]))).status, 409);
  assert.equal((await request(`/Users/${env.users.alice.id}`, 'DELETE')).status, 409);
  await adminRequest('/api/admin/sso/policy', 'PUT', { scimHardDelete: true });
  assert.equal((await request(`/Users/${env.users.alice.id}`, 'DELETE')).status, 409);
  await adminRequest('/api/admin/sso/policy', 'PUT', { scimHardDelete: false });
});
test('SCIM 物理删除拒绝清除仍有邮箱的成员', async () => {
  const { work } = env.accounts;
  const path = `/api/admin/accounts/${work.id}/transfer`;
  await env.db.update(env.schema.accounts).set({ userId: Number(userId) }).where(eq(env.schema.accounts.id, work.id));
  assert.equal((await request(`/Users/${userId}`, 'DELETE')).status, 204);
  await adminRequest('/api/admin/sso/policy', 'PUT', { scimHardDelete: true });
  const res = await request(`/Users/${userId}`, 'DELETE');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { schemas: [SCIM_ERROR], status: '409', detail: 'member_has_accounts', scimType: 'mutability' });
  assert.equal((await adminRequest(path, 'POST', { toUserId: env.users.alice.id })).status, 200);
  await adminRequest('/api/admin/sso/policy', 'PUT', { scimHardDelete: false });
});
test('DELETE soft disables by default; explicit hard-delete removes user and identities', async () => {
  assert.equal((await request(`/Users/${userId}`, 'DELETE')).status, 204);
  const soft = await (await request(`/Users/${userId}`)).json(); assert.equal(soft.active, false);
  assert.ok(await env.db.query.users.findFirst({ where: eq(env.schema.users.id, Number(userId)) }));
  await adminRequest('/api/admin/sso/policy', 'PUT', { scimHardDelete: true });
  assert.equal((await request(`/Users/${userId}`, 'DELETE')).status, 204); assert.equal((await request(`/Users/${userId}`)).status, 404);
  assert.equal(await env.db.$count(env.schema.userIdentities, eq(env.schema.userIdentities.userId, Number(userId))), 0);
  const enabled = await adminRequest(`/api/admin/sso/providers/${providerId}`, 'PUT', {
    name: 'SCIM', slug: 'scim-company', issuer: idp.issuer, clientId: 'damail', enabled: true, jitProvisioning: true,
  });
  assert.equal(enabled.status, 200);
  const browser = new Browser(env.base);
  const start = await browser.request('/api/auth/sso/scim-company/start');
  const authorize = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const callback = await browser.request(authorize.headers.get('location')!);
  assert.equal(callback.status, 403);
  assert.deepEqual(await callback.json(), { error: 'identity_revoked' });
});
test('revoked token rejected with string SCIM status', async () => {
  assert.equal((await adminRequest(`/api/admin/sso/tokens/${tokenId}`, 'DELETE')).status, 200);
  const r = await request('/Users'); assert.equal(r.status, 401); const e = await r.json(); assert.equal(e.status, '401'); assert.deepEqual(e.schemas, [SCIM_ERROR]);
});
test('PATCH unit coverage: remove/add, schema-qualified paths, invalid values and paths', () => {
  const base = { userName: 'person', active: true, name: {}, emails: [] };
  const result = applyScimPatch(base, patch([{ op: 'add', path: 'emails', value: [{ value: 'a@example.com', type: 'work' }] }, { op: 'replace', path: `${SCIM_USER}:active`, value: false }, { op: 'replace', path: 'emails[type eq "work"]', value: { value: 'b@example.com' } }]));
  assert.equal(result.active, false); assert.equal(result.emails[0]!.value, 'b@example.com');
  assert.equal(applyScimPatch(result, patch([{ op: 'remove', path: 'emails[type eq "work"]' }])).emails.length, 0);
  for (const operations of [[{ op: 'replace', path: 'active', value: 'maybe' }], [{ op: 'replace', path: 'name', value: 'bad' }], [{ op: 'remove' }], [{ op: 'replace', path: 'id', value: '1' }]]) assert.throws(() => applyScimPatch(base, patch(operations)));
});
