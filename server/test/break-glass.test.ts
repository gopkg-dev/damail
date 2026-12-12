import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { Browser, PASSWORD, setup, obtainTokens, mcp, startAuthorize, csrfOf, type Env } from './helpers.js';
import { SCIM_IDENTITY, SCIM_PATCH } from '../src/sso/scim-protocol.js';

let env: Env;
let admin: Browser;
let cli: typeof import('../src/admin/cli.js').runAdminCli;
let crypto: typeof import('../src/lib/crypto.js');
const write = (method: string, body: unknown = {}) => ({ method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body) });
const api = (browser: Browser, path: string, method = 'GET', body?: unknown) => browser.request(path, method === 'GET' ? {} : write(method, body));
const login = (browser: Browser, username: string, password = PASSWORD) => api(browser, '/api/auth/login', 'POST', { username, password });
const memberPath = (id: number) => `/api/admin/users/${id}`;
const protect = (id: number, enabled = true, browser = admin, currentPassword = PASSWORD) => api(browser, `${memberPath(id)}/break-glass`, 'POST', { enabled, currentPassword });
const current = (id: number) => env.db.query.users.findFirst({ where: eq(env.schema.users.id, id) });
async function local(username: string, role: 'admin' | 'member' = 'admin') {
  const [user] = await env.db.insert(env.schema.users).values({ username, role, passwordHash: env.users.alice.passwordHash }).returning();
  return user!;
}
async function run(args: string[], locale = 'en') {
  const out: string[] = [], errors: string[] = [];
  const code = await cli(args, { write: (line) => out.push(line), error: (line) => errors.push(line), locale });
  return { code, out, errors };
}
async function expectError(response: Response, error: string, status = 409) {
  assert.equal(response.status, status, await response.clone().text());
  assert.deepEqual(await response.json(), { error });
}
async function records(action: string, userId?: number, count = 1) {
  // HTTP 审计异步落库；等待断言条件，不使用固定长延迟。
  for (let i = 0; i < 50; i++) {
    const rows = (await env.db.select().from(env.schema.auditLogs).where(eq(env.schema.auditLogs.action, action)))
      .filter((row) => userId === undefined || row.target === `user:${userId}`);
    if (rows.length >= count) return rows;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return [];
}

before(async () => {
  env = await setup();
  crypto = await import('../src/lib/crypto.js');
  cli = (await import('../src/admin/cli.js')).runAdminCli;
  admin = new Browser(env.base);
  assert.equal((await login(admin, 'alice')).status, 200);
});
after(async () => { await env?.close(); });

test('CLI recover existing user promotes, enables, invalidates sessions and revokes API keys and OAuth', async () => {
  const bob = new Browser(env.base);
  assert.equal((await login(bob, 'bob')).status, 200);
  const key = await (await api(bob, '/api/admin/api-keys', 'POST', { name: 'rescue key', scopes: ['read'] })).json();
  const tokens = await obtainTokens(env, { user: 'bob' });
  await env.db.update(env.schema.users).set({ disabledAt: new Date() }).where(eq(env.schema.users.id, env.users.bob.id));
  const before = (await current(env.users.bob.id))!;
  const result = await run(['recover', 'bob']);
  assert.equal(result.code, 0, result.errors.join('\n'));
  const password = result.out[1]!;
  assert.match(password, /^[a-f0-9]{64}$/);
  assert.equal(result.out.filter((line) => line === password).length, 1);
  const user = (await current(before.id))!;
  assert.equal(user.role, 'admin'); assert.equal(user.disabledAt, null); assert.equal(user.mustChangePassword, true);
  assert.equal(user.sessionEpoch, before.sessionEpoch + 1);
  assert.ok(await crypto.verifyPassword(password, user.passwordHash));
  assert.equal((await (await api(bob, '/api/auth/status')).json()).user, null);
  const storedKey = await env.db.query.apiKeys.findFirst({ where: eq(env.schema.apiKeys.id, key.id) });
  assert.ok(storedKey!.revokedAt); assert.equal(storedKey!.keyEnc, null);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);
  const grants = await env.db.select().from(env.schema.mcpAuthorizations).where(eq(env.schema.mcpAuthorizations.userId, user.id));
  assert.ok(grants.length); assert.ok(grants.every((grant) => grant.revokedAt && grant.revokeReason === 'password_reset'));
  assert.equal((await login(bob, 'bob', password)).status, 200);
  assert.equal((await (await api(bob, '/api/auth/status')).json()).mustChangePassword, true);
  await expectError(await api(bob, '/api/admin/users'), 'password_change_required', 403);
  assert.equal((await api(bob, '/api/auth/account', 'PUT', { currentPassword: password, newPassword: PASSWORD })).status, 200);
  assert.equal((await login(new Browser(env.base), 'bob', password)).status, 401);
  const audits = await records('admin.cli_recover');
  assert.equal(audits[0]!.actor, 'cli'); assert.equal(audits[0]!.target, `user:${user.id}`);
  assert.ok(!JSON.stringify(audits).includes(password));
});

test('CLI --keep-credentials retains API keys, OAuth grants and payloads while invalidating old sessions', async () => {
  const bob = new Browser(env.base); assert.equal((await login(bob, 'bob')).status, 200);
  const key = await (await api(bob, '/api/admin/api-keys', 'POST', { name: 'kept key', scopes: ['read'] })).json();
  const tokens = await obtainTokens(env, { user: 'bob' });
  const payloadCount = await env.db.$count(env.schema.oauthPayloads);
  const result = await run(['recover', 'bob', '--keep-credentials']); assert.equal(result.code, 0);
  assert.equal((await (await api(bob, '/api/auth/status')).json()).user, null);
  assert.equal((await env.db.query.apiKeys.findFirst({ where: eq(env.schema.apiKeys.id, key.id) }))!.revokedAt, null);
  assert.equal(await env.db.$count(env.schema.oauthPayloads), payloadCount);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);
  const password = result.out[1]!;
  assert.equal((await login(bob, 'bob', password)).status, 200);
  assert.equal((await api(bob, '/api/auth/account', 'PUT', { currentPassword: password, newPassword: PASSWORD })).status, 200);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 200);
  assert.equal((await fetch(`${env.base}/api/v1/accounts`, { headers: { authorization: `Bearer ${key.key}` } })).status, 200);
});

test('CLI creates an administrator, lists status, protects/unprotects and audits every command without secrets', async () => {
  const created = await run(['recover', 'rescue']); assert.equal(created.code, 0);
  const user = await env.db.query.users.findFirst({ where: eq(env.schema.users.username, 'rescue') });
  assert.ok(user); assert.equal(user.role, 'admin'); assert.equal(user.mustChangePassword, true); assert.equal(user.sessionEpoch, 1); assert.equal(user.breakGlass, false);
  assert.equal((await run(['protect', 'rescue'])).code, 0);
  assert.equal((await current(user.id))!.breakGlass, true);
  const list = await run(['list']); assert.equal(list.code, 0);
  assert.match(list.out[0]!, /Username.*Disabled.*Break-glass.*SSO bound/);
  assert.ok(list.out.includes('"rescue"\tno\tyes\tno'));
  assert.equal((await run(['unprotect', 'rescue'])).code, 0);
  assert.equal((await current(user.id))!.breakGlass, false);
  assert.match((await run(['list'], 'zh-CN')).out[0]!, /用户名.*应急管理员/);
  for (const action of ['admin.cli_list', 'admin.cli_recover', 'admin.cli_protect', 'admin.cli_unprotect']) {
    const rows = await records(action); assert.ok(rows.length); assert.ok(rows.every((row) => row.actor === 'cli'));
  }
  const plaintext = 'do-not-accept-this-password';
  for (const args of [['recover', 'rescue', plaintext], ['recover', 'rescue', '--password', plaintext], ['protect', 'rescue', '--keep-credentials'], ['list', '--password'], ['invalid']]) {
    const r = await run(args); assert.equal(r.code, 1); assert.ok(!r.errors.join('').includes(plaintext));
  }
  const logs = await env.db.select().from(env.schema.auditLogs).where(eq(env.schema.auditLogs.actor, 'cli'));
  assert.ok(!JSON.stringify(logs).includes(plaintext));
  assert.ok(!JSON.stringify(logs).includes(created.out[1]!));
  const disabled = await local('disabled-admin');
  await env.db.update(env.schema.users).set({ disabledAt: new Date() }).where(eq(env.schema.users.id, disabled.id));
  assert.ok((await run(['list'])).out.includes('"disabled-admin"\tyes\tno\tno'));
});

test('CLI JSON success emits one object and never echoes the temporary password in diagnostics', async () => {
  async function json(args: string[]) {
    const result = await run([...args, '--json']);
    assert.equal(result.code, 0);
    assert.equal(result.out.length, 1);
    return { value: JSON.parse(result.out[0]!), stderr: result.errors.join('\n') };
  }
  const username = 'rescue-json';
  const { value, stderr } = await json(['recover', username]);
  const { temporaryPassword, ...result } = value;
  assert.match(temporaryPassword, /^[a-f0-9]{64}$/);
  assert.ok(!stderr.includes(temporaryPassword));
  assert.deepEqual(result, { username, created: true, credentialsRevoked: true });
  const existing = await json(['recover', username, '--keep-credentials']);
  assert.equal(existing.value.created, false);
  assert.equal(existing.value.credentialsRevoked, false);

  assert.deepEqual((await json(['protect', username])).value, { username, breakGlass: true });
  const { admins } = (await json(['list'])).value;
  assert.deepEqual(admins.find((admin: { username: string }) => admin.username === username), {
    username, disabled: false, breakGlass: true, sso: false,
  });
  assert.deepEqual((await json(['unprotect', username])).value, { username, breakGlass: false });
});

test('CLI JSON has stable process exit codes and help works without database configuration', async () => {
  const invoke = (args: string[], env: NodeJS.ProcessEnv = process.env) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'src/index.ts', 'admin', ...args], { env, timeout: 15_000 });
  const invalidConfig = { ...process.env, MASTER_KEY: 'invalid', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  for (const flag of ['help', '--help']) {
    const { stdout, stderr } = await invoke([flag], invalidConfig);
    assert.match(stdout, /list[\s\S]+recover <username> \[--keep-credentials\][\s\S]+protect[\s\S]+unprotect[\s\S]+Exit codes/);
    assert.equal(stderr, '');
  }
  assert.match(JSON.parse((await invoke(['--help', '--json'], invalidConfig)).stdout).usage, /--json/);

  const member = await local('rescue-json-member', 'member');
  const cases = [
    { args: ['list', '--unknown'], status: 2, error: 'invalid_arguments', env: invalidConfig },
    { args: ['list', '--json'], status: 2, error: 'invalid_arguments', env: invalidConfig },
    { args: ['protect', 'rescue-json-missing'], status: 3, error: 'user_not_found' },
    { args: ['unprotect', 'rescue-json-missing'], status: 3, error: 'user_not_found' },
    { args: ['protect', member.username], status: 4, error: 'break_glass_admin_required' },
    { args: ['list'], status: 1, error: 'operation_failed', env: invalidConfig },
    { args: ['list'], status: 1, error: 'operation_failed', env: { ...process.env, DATABASE_URL: 'postgres://damail@127.0.0.1:1/damail_test' } },
  ];
  for (const { args, status, error, env } of cases) {
    await assert.rejects(invoke([...args, '--json'], env), (failure: Error & { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(failure.code, status);
      const payload = JSON.parse(failure.stdout!);
      assert.deepEqual(Object.keys(payload), ['error', 'message']);
      assert.equal(payload.error, error);
      assert.ok(payload.message);
      assert.ok(failure.stderr!.includes(payload.message));
      return true;
    });
  }
});

test('web protection requires the account owner, administrator role and current local password', async () => {
  const target = await local('protected-web');
  const owner = new Browser(env.base);
  assert.equal((await login(owner, target.username)).status, 200);
  await expectError(await protect(target.id), 'break_glass_self_required', 403);
  assert.equal((await protect(target.id, true, owner, 'wrong')).status, 400);
  assert.equal((await api(admin, `${memberPath(target.id)}/break-glass`, 'POST', { enabled: true })).status, 400);
  assert.equal((await current(target.id))!.breakGlass, false);
  const member = await local('ordinary', 'member');
  const memberBrowser = new Browser(env.base);
  assert.equal((await login(memberBrowser, member.username)).status, 200);
  assert.equal((await protect(member.id, true, memberBrowser)).status, 403);
  assert.equal((await run(['protect', member.username])).code, 1);
  const ssoOnly = await local('sso-only');
  await env.db.update(env.schema.users).set({ passwordHash: 'sso!unusable' }).where(eq(env.schema.users.id, ssoOnly.id));
  assert.equal((await run(['protect', ssoOnly.username])).code, 1);
  const previous = owner.cookies.get('dm_session');
  assert.equal((await protect(target.id, true, owner)).status, 200);
  assert.notEqual(owner.cookies.get('dm_session'), previous);
  assert.equal((await api(owner, '/api/admin/users')).status, 200);
  const staleOwner = new Browser(env.base);
  staleOwner.cookies.set('dm_session', previous!);
  assert.equal((await api(staleOwner, '/api/admin/users')).status, 401);
  const list = await (await api(admin, '/api/admin/users')).json();
  assert.equal(list.items.find((row: { id: number }) => row.id === target.id).breakGlass, true);
  await assert.rejects(env.db.update(env.schema.users).set({ role: 'member' }).where(eq(env.schema.users.id, target.id)));
  for (const [method, suffix, body] of [['PATCH', '', { disabled: true }], ['PATCH', '', { role: 'member' }], ['DELETE', '', {}], ['POST', '/reset-password', { password: PASSWORD }]] as const) {
    await expectError(await api(admin, `${memberPath(target.id)}${suffix}`, method, body), 'break_glass_protected');
  }
  await expectError(await protect(target.id, false), 'break_glass_self_required', 403);
  const oauth = await obtainTokens(env);
  for (const bearer of [env.apiKey.value, oauth.access_token!]) {
    const headers = { ...write('POST').headers, authorization: `Bearer ${bearer}` };
    assert.equal((await fetch(`${env.base}${memberPath(target.id)}/break-glass`, {
      ...write('POST', { enabled: false, currentPassword: PASSWORD }), headers,
    })).status, 401);
  }
  assert.equal((await protect(target.id, false, owner, 'wrong')).status, 400);
  assert.equal((await current(target.id))!.breakGlass, true);
  assert.equal((await protect(target.id, false, owner)).status, 200);
  assert.equal((await api(admin, memberPath(target.id), 'PATCH', { role: 'member' })).status, 200);
  assert.equal((await api(admin, memberPath(target.id), 'PATCH', { role: 'admin' })).status, 200);
  assert.equal((await api(owner, memberPath(member.id), 'PATCH', { disabled: true })).status, 200);
  assert.equal((await api(admin, memberPath(member.id), 'DELETE')).status, 200);
});

test('SCIM writes and SSO role sync/binding cannot modify a protected account; preexisting SSO sessions expire', async () => {
  const providerResponse = await api(admin, '/api/admin/sso/providers', 'POST', { name: 'Emergency test', slug: 'emergency', issuer: 'http://127.0.0.1:9', clientId: 'damail', enabled: true, jitProvisioning: true, adminGroups: ['admins'] });
  assert.equal(providerResponse.status, 201);
  const providerId = (await providerResponse.json()).id;
  const p = (await env.db.query.identityProviders.findFirst({ where: eq(env.schema.identityProviders.id, providerId) }))!;
  const target = await local('protected-sso');
  await env.db.insert(env.schema.scimUsers).values({ providerId, userId: target.id });
  const [identity] = await env.db.insert(env.schema.userIdentities).values({ providerId, userId: target.id, subject: 'protected-sub' }).returning();
  await env.db.insert(env.schema.ssoSessions).values({ id: 'old-sso-session', providerId, userId: target.id, subject: 'protected-sub', expiresAt: new Date(Date.now() + 3600_000) });
  const browser = new Browser(env.base);
  browser.cookies.set('dm_session', crypto.signSession({ uid: target.id, exp: Math.floor(Date.now() / 1000) + 3600, pv: crypto.sha256(target.passwordHash).slice(0, 16), ssoSessionId: 'old-sso-session' }));
  assert.equal((await (await api(browser, '/api/auth/status')).json()).user.id, target.id);
  assert.equal((await run(['protect', target.username])).code, 0);
  assert.equal((await (await api(browser, '/api/auth/status')).json()).user, null);
  const token = (await (await api(admin, '/api/admin/sso/tokens', 'POST', { name: 'Emergency test', providerId })).json()).token;
  const scim = (method: string, body?: unknown) => fetch(`${env.base}/scim/v2/Users/${target.id}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  for (const operations of [
    [{ op: 'replace', path: 'active', value: false }],
    [{ op: 'replace', path: 'userName', value: 'hijacked' }],
    [{ op: 'replace', value: { [SCIM_IDENTITY]: { subject: 'new-sub' } } }],
    [{ op: 'add', path: 'emails', value: [{ value: 'new@example.com' }] }],
    [{ op: 'remove', path: 'externalId' }],
  ]) {
    const r = await scim('PATCH', { schemas: [SCIM_PATCH], Operations: operations }); assert.equal(r.status, 409); assert.equal((await r.json()).detail, 'break_glass_protected');
  }
  assert.equal((await scim('PUT', { userName: 'hijacked', active: false })).status, 409);
  assert.equal((await scim('DELETE')).status, 409);
  await api(admin, '/api/admin/sso/policy', 'PUT', { scimHardDelete: true });
  assert.equal((await scim('DELETE')).status, 409);
  await api(admin, '/api/admin/sso/policy', 'PUT', {});
  const { resolveSsoUser, bindIdentity } = await import('../src/sso/users.js');
  const claims = { sub: 'protected-sub', email: 'emergency@example.com', email_verified: true, groups: [] };
  await assert.rejects(resolveSsoUser(p, claims, { session: { id: 'new-session', expiresAt: new Date(Date.now() + 3600_000) } }), /break_glass_protected/);
  await assert.rejects(resolveSsoUser(p, { ...claims, sub: 'link-sub' }, { link: { userId: target.id, verify: async () => true } }), /break_glass_protected/);
  await assert.rejects(env.db.transaction((tx) => bindIdentity(tx, target.id, providerId, 'new-sub')), /break_glass_protected/);
  await expectError(await api(admin, `/api/admin/sso/users/${target.id}/identities`, 'POST', { providerId, subject: 'admin-link' }), 'break_glass_protected');
  await expectError(await api(admin, `/api/admin/sso/users/${target.id}/identities/${identity!.id}`, 'DELETE'), 'break_glass_protected');
  await expectError(await api(admin, `/api/admin/sso/providers/${providerId}`, 'DELETE'), 'break_glass_protected');
  const jit = await resolveSsoUser(p, { ...claims, sub: 'fresh-sub', preferred_username: target.username }, { session: { id: 'jit-session', expiresAt: new Date(Date.now() + 3600_000) } });
  assert.notEqual(jit.id, target.id); assert.match(jit.username, /^protected-sso-/);
  const intact = (await current(target.id))!; assert.equal(intact.role, 'admin'); assert.equal(intact.username, target.username); assert.equal(intact.disabledAt, null);
  assert.ok((await run(['list'])).out.includes('"protected-sso"\tno\tyes\tyes'));

  await run(['unprotect', target.username]);
  const recovered = await run(['recover', target.username]);
  assert.equal(recovered.code, 0);
  await assert.rejects(resolveSsoUser(p, claims, { session: { id: 'during-recovery', expiresAt: new Date(Date.now() + 3600_000) } }), /password_change_required/);
  assert.equal((await current(target.id))!.role, 'admin');
  assert.equal(await env.db.$count(env.schema.userIdentities, eq(env.schema.userIdentities.userId, target.id)), 1);
});

test('并发保护与降级只能有一个生效，两位管理员互相降级也必须保留一位', async () => {
  const target = await local('concurrent-protection');
  const owner = new Browser(env.base);
  assert.equal((await login(owner, target.username)).status, 200);
  const [marked, demoted] = await Promise.all([
    protect(target.id, true, owner), api(admin, memberPath(target.id), 'PATCH', { role: 'member' }),
  ]);
  const state = (await current(target.id))!;
  if (marked.status === 200) {
    await expectError(demoted, 'break_glass_protected');
    assert.equal(state.breakGlass, true);
    assert.equal(state.role, 'admin');
    assert.equal((await protect(target.id, false, owner)).status, 200);
  } else {
    assert.equal(marked.status, 403);
    assert.equal(demoted.status, 200);
    assert.equal(state.breakGlass, false);
    assert.equal(state.role, 'member');
    assert.equal((await api(admin, memberPath(target.id), 'PATCH', { role: 'admin' })).status, 200);
  }

  const original = await env.db.select({ id: env.schema.users.id, disabledAt: env.schema.users.disabledAt }).from(env.schema.users)
    .where(sql`${env.schema.users.id} NOT IN (${env.users.alice.id}, ${target.id})`);
  await env.db.update(env.schema.users).set({ disabledAt: new Date() }).where(sql`${env.schema.users.id} NOT IN (${env.users.alice.id}, ${target.id})`);
  try {
    const responses = await Promise.all([
      api(owner, memberPath(env.users.alice.id), 'PATCH', { role: 'member' }),
      api(admin, memberPath(target.id), 'PATCH', { role: 'member' }),
    ]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 403]);
    assert.equal(await env.db.$count(env.schema.users, sql`${env.schema.users.role} = 'admin' AND ${env.schema.users.disabledAt} IS NULL`), 1);
  } finally {
    await env.db.update(env.schema.users).set({ role: 'admin' }).where(eq(env.schema.users.id, env.users.alice.id));
    for (const row of original) await env.db.update(env.schema.users).set({ disabledAt: row.disabledAt }).where(eq(env.schema.users.id, row.id));
  }
});

test('protected password login bypasses member restriction; every attempt is audited and only subscribed admins receive notices', async () => {
  const target = await local('security-login'); assert.equal((await run(['protect', target.username])).code, 0);
  const second = await local('security-recipient'); const member = await local('security-member', 'member');
  await env.db.update(env.schema.users).set({ locale: 'en' }).where(eq(env.schema.users.id, second.id));
  const { encryptChannelConfig, EVENT_NAMES } = await import('../src/services/notify.js');
  assert.ok(EVENT_NAMES.includes('security.break_glass_login'));
  const channelIds: number[] = [];
  for (const [userId, enabled, events] of [[env.users.alice.id, true, ['security.break_glass_login']], [second.id, true, ['security.break_glass_login']], [member.id, true, ['security.break_glass_login']], [second.id, false, ['security.break_glass_login']], [second.id, true, ['message.received']]] as const) {
    const [ch] = await env.db.insert(env.schema.channels).values({ userId, name: 'security', enabled, events: [...events], type: 'webhook', configEnc: encryptChannelConfig({ url: 'https://example.com/notice' }) }).returning(); channelIds.push(ch!.id);
  }
  await api(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: true });
  assert.equal((await login(new Browser(env.base), member.username)).status, 401);
  const before = await env.db.$count(env.schema.jobs);
  assert.equal((await login(new Browser(env.base), target.username, 'incorrect')).status, 401);
  assert.equal((await api(new Browser(env.base), '/api/auth/login', 'POST', { username: target.username })).status, 401);
  assert.equal(await env.db.$count(env.schema.jobs), before);
  const owner = new Browser(env.base);
  const nonIp = 'not-an-ip';
  const signIn = write('POST', { username: target.username, password: PASSWORD });
  assert.equal((await owner.request('/api/auth/login', { ...signIn, headers: { ...signIn.headers, 'x-real-ip': nonIp } })).status, 200);
  const notices = await env.db.select().from(env.schema.jobs).where(sql`${env.schema.jobs.payload}->'notice'->>'event' = 'security.break_glass_login'`);
  const targetNotices = notices.filter((j) => (j.payload.notice as any).data.userId === target.id);
  assert.deepEqual(targetNotices.map((j) => j.payload.channelId).sort(), channelIds.slice(0, 2).sort());
  assert.deepEqual(targetNotices.map((j) => j.payload.userId).sort(), [env.users.alice.id, second.id].sort());
  assert.match((targetNotices.find((j) => j.payload.userId === second.id)!.payload.notice as any).title, /Break-glass/);
  assert.ok(!JSON.stringify(targetNotices).includes(nonIp));
  assert.ok(!JSON.stringify(targetNotices).includes(PASSWORD));
  const rows = (await records('auth.break_glass_login')).filter((row) => row.target === `user:${target.id}`);
  // 等待成功登录的请求审计也提交。
  for (let i = 0; i < 50 && !rows.some((row) => row.detail?.success === true); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    rows.splice(0, rows.length, ...(await records('auth.break_glass_login')).filter((row) => row.target === `user:${target.id}`));
  }
  assert.equal(rows.filter((row) => row.detail?.success === false).length, 2);
  assert.equal(rows.filter((row) => row.detail?.success === true).length, 1);
  const auditResponse = await (await api(admin, '/api/admin/audit-logs?q=auth.break_glass_login')).json();
  assert.ok(auditResponse.items.some((row: any) => row.target === `user:${target.id}`));
  await api(admin, '/api/admin/sso/policy', 'PUT', {});

  // 只放行一条已入队的测试通知；管理员降级后应直接跳过，不发起网络请求。
  const queued = targetNotices.find((job) => job.payload.userId === second.id)!;
  await env.db.update(env.schema.jobs).set({ status: 'done' }).where(sql`${env.schema.jobs.id} <> ${queued.id}`);
  assert.equal((await api(admin, memberPath(second.id), 'PATCH', { role: 'member' })).status, 200);
  const recipient = new Browser(env.base);
  assert.equal((await login(recipient, second.username)).status, 200);
  const visible = await (await api(recipient, '/api/admin/notify/deliveries?event=security.break_glass_login')).json();
  assert.deepEqual(visible.items, []);
  const { startJobs, stopJobs } = await import('../src/services/jobs.js');
  await startJobs();
  try {
    const deadline = AbortSignal.timeout(4000);
    for (;;) {
      const job = await env.db.query.jobs.findFirst({ where: eq(env.schema.jobs.id, queued.id) });
      if (job?.status === 'done') {
        assert.match(String(job.result?.skipped), /Security event subscription is no longer active/);
        break;
      }
      await delay(25, undefined, { signal: deadline });
    }
  } finally {
    stopJobs();
    assert.equal((await api(admin, memberPath(second.id), 'PATCH', { role: 'admin' })).status, 200);
  }
});

test('OAuth password login audits failures and success and queues administrator security notices', async () => {
  const target = await local('security-oauth'); assert.equal((await run(['protect', target.username])).code, 0);
  const browser = new Browser(env.base);
  const { location } = await startAuthorize(env, browser);
  assert.ok(location);
  const page = await browser.request(location);
  const csrf = csrfOf(await page.text());
  const wrong = await browser.post(`${location}/login`, [['csrf', csrf], ['username', target.username], ['password', 'incorrect']]);
  assert.equal(wrong.status, 200);
  const success = await browser.post(`${location}/login`, [['csrf', csrfOf(await wrong.text())], ['username', target.username], ['password', PASSWORD]]);
  assert.equal(success.status, 303);
  const events = await env.db.select().from(env.schema.jobs).where(sql`${env.schema.jobs.payload}->'notice'->>'event' = 'security.break_glass_login'`);
  assert.equal(events.filter((job) => (job.payload.notice as any).data.userId === target.id).length, 2);
  const rows = await records('auth.break_glass_login', target.id, 2);
  assert.ok(rows.every((row) => row.detail?.method === 'oauth'));
  assert.equal(rows.filter((row) => row.detail?.success === false).length, 1);
  assert.equal(rows.filter((row) => row.detail?.success === true).length, 1);
});

test('网页和 OAuth 共用密码限速，受限后的应急账户尝试仍写入审计', async () => {
  const target = await local('security-limited'); assert.equal((await run(['protect', target.username])).code, 0);
  for (let attempt = 0; attempt < 11; attempt++) {
    const response = await fetch(`${env.base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.7' },
      body: JSON.stringify({ username: target.username, password: 'incorrect' }),
    });
    assert.equal(response.status, attempt < 10 ? 401 : 429);
  }
  const browser = new Browser(env.base);
  const { location } = await startAuthorize(env, browser);
  assert.ok(location);
  const csrf = csrfOf(await (await browser.request(location)).text());
  const oauth = await browser.post(`${location}/login`, [['csrf', csrf], ['username', target.username], ['password', PASSWORD]], { 'x-real-ip': '203.0.113.7' });
  assert.equal(oauth.status, 200);
  assert.equal((await (await api(browser, '/api/auth/status')).json()).user, null);
  for (let i = 0; i < 50; i++) {
    const rows = (await records('auth.break_glass_login')).filter((row) => row.target === `user:${target.id}`);
    if (rows.length === 12) {
      assert.ok(rows.every((row) => row.detail?.success === false));
      assert.equal(rows.filter((row) => row.detail?.reason === 'rate_limited').length, 2);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('missing break-glass login audit');
});

test('protected last administrator remains protected and last-admin safeguard applies after unprotect', async () => {
  const rows = await env.db.select().from(env.schema.users);
  const original = rows.map((u) => ({ id: u.id, disabledAt: u.disabledAt }));
  await env.db.update(env.schema.users).set({ disabledAt: new Date() }).where(sql`${env.schema.users.id} <> ${env.users.alice.id}`);
  try {
    assert.equal((await protect(env.users.alice.id)).status, 200);
    await expectError(await api(admin, memberPath(env.users.alice.id), 'PATCH', { role: 'member' }), 'break_glass_protected');
    assert.equal((await protect(env.users.alice.id, false)).status, 200);
    await expectError(await api(admin, memberPath(env.users.alice.id), 'PATCH', { role: 'member' }), 'last_admin');
    await expectError(await api(admin, memberPath(env.users.alice.id), 'DELETE'), 'last_admin');
  } finally {
    for (const row of original) await env.db.update(env.schema.users).set({ disabledAt: row.disabledAt }).where(eq(env.schema.users.id, row.id));
  }
});

test('CLI process uses argv dispatch without starting HTTP or sync, even with the HTTP port occupied', async () => {
  const port = new URL(env.base).port;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/index.ts', 'admin', 'list'], {
    cwd: process.cwd(), env: { ...process.env, PORT: port, HOST: '127.0.0.1', SYNC_ENABLED: 'true', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }, timeout: 15_000,
  });
  assert.match(stdout, /Username.*Disabled.*Break-glass/);
  assert.doesNotMatch(stdout + stderr, /\[http\]|\[sync\]|EADDRINUSE/);
});
