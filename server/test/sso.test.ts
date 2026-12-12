import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, PASSWORD, mcp, setup, startAuthorize, csrfOf, type Env } from './helpers.js';
import { mockIdp } from './sso-mock.js';
let env: Env;
let idp: Awaited<ReturnType<typeof mockIdp>>;
let admin: Browser;
let providerId: number;
let providerData: Record<string, unknown>;
let member: Browser;
let memberId: number;
const json = (browser: Browser, url: string, method = 'GET', body?: unknown) => browser.request(url, { method, headers: { 'x-damail': '1', 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
async function login(browser: Browser, username: string) { return json(browser, '/api/auth/login', 'POST', { username, password: PASSWORD }); }
async function updateProvider(changes: Record<string, unknown>) {
  providerData = { ...providerData, ...changes };
  const r = await json(admin, `/api/admin/sso/providers/${providerId}`, 'PUT', providerData);
  assert.equal(r.status, 200, await r.text());
}
async function begin(browser: Browser, link = false) {
  const start = await json(browser, `/api/auth/sso/company/${link ? 'link/start?redirect=/settings/accounts' : 'start?redirect=/mail'}`, link ? 'POST' : 'GET');
  const authorize = link ? (await start.json()).url : start.headers.get('location');
  assert.ok(authorize, await start.text().catch(() => ''));
  assert.equal(new URL(authorize).searchParams.has('max_age'), false);
  const response = await fetch(authorize, { redirect: 'manual' });
  return response.headers.get('location')!;
}
async function sso(browser: Browser = new Browser(env.base)) { return browser.request(await begin(browser)); }
function sessionCookieAge(response: Response) {
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith('dm_session='));
  assert.ok(cookie);
  const match = /(?:^|;\s*)Max-Age=(\d+)/i.exec(cookie);
  assert.ok(match);
  return Number(match[1]);
}
async function checkSsoLifetime(duration: number) {
  const browser = new Browser(env.base);
  const start = Date.now();
  const response = await sso(browser);
  assert.equal(response.status, 303, await response.text());
  const { verifySession } = await import('../src/lib/crypto.js');
  const payload = verifySession<{ exp: number; ssoSessionId: string }>(browser.cookies.get('dm_session')!);
  assert.ok(payload?.ssoSessionId);
  const table = env.schema.ssoSessions;
  const session = await env.db.query.ssoSessions.findFirst({ where: eq(table.id, payload.ssoSessionId) });
  assert.ok(session);
  assert.ok(session.expiresAt.getTime() >= start + duration * 1000 && session.expiresAt.getTime() <= Date.now() + duration * 1000);
  assert.equal(payload.exp, Math.floor(session.expiresAt.getTime() / 1000));
  const cookieAge = sessionCookieAge(response);
  assert.ok(cookieAge > 0 && cookieAge <= duration);
  return { browser, session };
}
before(async () => {
  env = await setup({ MCP_OAUTH_ENABLED: 'true' });
  idp = await mockIdp(); admin = new Browser(env.base);
  assert.equal((await login(admin, 'alice')).status, 200);
});
after(async () => { await idp?.close(); await env?.close(); });
test('unconfigured instance exposes no providers; password login unchanged', async () => {
  assert.deepEqual(await (await json(admin, '/api/auth/sso/providers')).json(), []);
  assert.equal((await login(new Browser(env.base), 'bob')).status, 200);
  const r = await json(new Browser(env.base), '/api/admin/sso/providers'); assert.equal(r.status, 401);
  const bob = new Browser(env.base); await login(bob, 'bob'); assert.equal((await json(bob, '/api/admin/sso/providers')).status, 403);
});
test('admin creates encrypted provider and tests discovery; public metadata has no secrets', async () => {
  providerData = { slug: 'company', name: 'Company', issuer: idp.issuer, clientId: 'damail', clientSecret: 'secret', enabled: true, jitProvisioning: true };
  const r = await json(admin, '/api/admin/sso/providers', 'POST', providerData); assert.equal(r.status, 201);
  const p = await r.json(); providerId = p.id; assert.equal(p.clientSecret, undefined); assert.equal(p.clientSecretEnc, undefined);
  assert.equal(p.sessionMaxAgeSec, null);
  const saved = await env.db.query.identityProviders.findFirst({ where: eq(env.schema.identityProviders.id, providerId) }); assert.ok(saved!.clientSecretEnc); assert.notEqual(saved!.clientSecretEnc, 'secret');
  assert.equal((await json(admin, `/api/admin/sso/providers/${providerId}/test`, 'POST')).status, 200);
  assert.deepEqual(await (await json(admin, '/api/auth/sso/providers')).json(), [{ slug: 'company', name: 'Company' }]);
});
test('Authorization Code + PKCE creates JIT member and signs existing session; no password', async () => {
  member = new Browser(env.base); const r = await sso(member); assert.equal(r.status, 303, await r.text()); assert.equal(r.headers.get('location'), '/mail');
  const status = await (await json(member, '/api/auth/status')).json(); memberId = status.user.id; assert.equal(status.user.role, 'member');
  const user = await env.db.query.users.findFirst({ where: eq(env.schema.users.id, memberId) }); assert.match(user!.passwordHash, /^sso!/);
  assert.equal(user!.mustChangePassword, false);
  assert.equal((await (await json(member, '/api/admin/ai/analysis')).json()).enabled, false);
  const reset = await json(admin, `/api/admin/users/${memberId}/reset-password`, 'POST', { password: PASSWORD });
  assert.equal(reset.status, 409);
  assert.deepEqual(await reset.json(), { error: 'password_login_disabled' });
  assert.equal((await login(new Browser(env.base), 'employee')).status, 401);
});
test('身份源修改仅限管理员会话，个人解绑对他人的身份统一返回 404', async () => {
  const path = `/api/admin/sso/providers/${providerId}`;
  const update = { ...providerData, sessionMaxAgeSec: 300 };
  const denied = await json(member, path, 'PUT', update);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: 'admin_required' });
  const { key } = await (await json(admin, '/api/admin/api-keys', 'POST', { name: 'Admin key' })).json();
  assert.ok(key);
  const bearer = await fetch(env.base + path, {
    method: 'PUT', headers: { authorization: `Bearer ${key}`, 'x-damail': '1', 'content-type': 'application/json' },
    body: JSON.stringify(update),
  });
  assert.equal(bearer.status, 401);
  assert.equal((await (await json(admin, path)).json()).sessionMaxAgeSec, null);
  const { items } = await (await json(member, '/api/auth/sso/identities')).json();
  for (const id of [items[0].id, items[0].id + 1]) {
    const unlink = await json(admin, `/api/auth/sso/identities/${id}`, 'DELETE');
    assert.equal(unlink.status, 404);
    assert.deepEqual(await unlink.json(), { error: 'identity_not_found' });
  }
  assert.deepEqual((await (await json(member, '/api/auth/sso/identities')).json()).items, items);
});
test('token endpoint accepts one client authentication method per request', async () => {
  const mixed = await fetch(`${idp.issuer}/token`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from('damail:secret').toString('base64')}` },
    body: new URLSearchParams({ client_id: 'damail' }),
  });
  assert.equal(mixed.status, 400);
  assert.deepEqual(await mixed.json(), { error: 'invalid_request' });

  const methods = ['client_secret_basic', 'client_secret_post', 'none'] as const;
  try {
    for (const method of methods) {
      idp.state.tokenAuthMethod = method;
      idp.state.tokenAuthMethods = method === 'client_secret_basic' ? ['client_secret_post', method] : [method];
      await updateProvider({ clientSecret: method === 'none' ? '' : 'secret' });
      const response = await sso();
      assert.equal(response.status, 303, `${method}: ${await response.text()}`);
    }
  } finally {
    idp.reset();
    await updateProvider({ clientSecret: 'secret' });
  }
});
test('更换身份源或客户端不可沿用旧密钥，显式清空后使用公共客户端', async () => {
  const { clientSecret, ...input } = providerData;
  const body = { ...input, slug: 'switch-client', enabled: false };
  const created = await json(admin, '/api/admin/sso/providers', 'POST', { ...body, clientSecret });
  assert.equal(created.status, 201);
  const path = `/api/admin/sso/providers/${(await created.json()).id}`;
  try {
    const unchanged = await json(admin, path, 'PUT', body);
    assert.equal((await unchanged.json()).hasClientSecret, true);
    for (const change of [{ issuer: 'https://identity.example.com' }, { clientId: 'other' }]) {
      const response = await json(admin, path, 'PUT', { ...body, ...change });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'client_secret_decision_required' });
    }
    const replaced = await json(admin, path, 'PUT', { ...body, clientId: 'other', clientSecret: 'new secret' });
    assert.equal((await replaced.json()).hasClientSecret, true);
    const cleared = await json(admin, path, 'PUT', { ...body, clientSecret: '' });
    assert.equal((await cleared.json()).hasClientSecret, false);
  } finally {
    await json(admin, path, 'DELETE');
  }
});
test('Discovery 省略认证方式时分别编码 Basic 的客户端 ID 和密钥，拒绝机密客户端降级', async () => {
  const clientId = 'app:+ &%';
  const body = { ...providerData, slug: 'encoding', clientId, clientSecret: 's: +%&~', jitProvisioning: false };
  const created = await json(admin, '/api/admin/sso/providers', 'POST', body);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  try {
    idp.state.expectedBasic = 'app%3A%2B+%26%25:s%3A+%2B%25%26%7E';
    idp.state.claims = { aud: clientId };
    const browser = new Browser(env.base);
    const callback = async () => {
      const start = await browser.request('/api/auth/sso/encoding/start');
      const redirect = await fetch(start.headers.get('location')!, { redirect: 'manual' });
      return browser.request(redirect.headers.get('location')!);
    };
    // 未绑定身份且关闭了 JIT，完成令牌验证后应在匹配账户时被拒绝。
    assert.deepEqual(await (await callback()).json(), { error: 'identity_not_bound' });
    idp.state.tokenAuthMethods = ['none'];
    const { clearOidcCache } = await import('../src/sso/oidc.js');
    clearOidcCache();
    assert.deepEqual(await (await callback()).json(), { error: 'unsupported_client_auth' });
  } finally {
    idp.reset();
    await json(admin, `/api/admin/sso/providers/${id}`, 'DELETE');
  }
});
test('SSO session expiry is provider-specific and affects new sign-ins only', async () => {
  const defaultAge = 30 * 86400;
  const { browser: beforeChange, session: existing } = await checkSsoLifetime(defaultAge);
  const passwordBrowser = new Browser(env.base);
  const passwordLogin = await login(passwordBrowser, 'bob');
  assert.equal(passwordLogin.status, 200);
  assert.equal(sessionCookieAge(passwordLogin), defaultAge);

  try {
    await updateProvider({ sessionMaxAgeSec: 3600 });
    const current = await json(admin, `/api/admin/sso/providers/${providerId}`);
    assert.equal((await current.json()).sessionMaxAgeSec, 3600);
    const { browser, session } = await checkSsoLifetime(3600);
    const table = env.schema.ssoSessions;
    assert.deepEqual(await env.db.query.ssoSessions.findFirst({ where: eq(table.id, existing.id) }), existing);
    assert.equal((await json(browser, '/api/v1/accounts')).status, 200);
    await env.db.update(table).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(table.id, session.id));
    assert.equal((await json(browser, '/api/v1/accounts')).status, 401);
    assert.equal((await (await json(browser, '/api/auth/status')).json()).user, null);
    assert.equal((await json(beforeChange, '/api/v1/accounts')).status, 200);
    assert.equal((await json(passwordBrowser, '/api/v1/accounts')).status, 200);
  } finally {
    await updateProvider({ sessionMaxAgeSec: null });
  }
  await checkSsoLifetime(defaultAge);
});
test('SSO 到期主动关闭空闲事件流，MCP 与 API Key 按各自凭证校验', async () => {
  const { browser, session } = await checkSsoLifetime(30 * 86400);
  const keyResponse = await json(browser, '/api/admin/api-keys', 'POST', { name: 'SSO expiry' });
  assert.equal(keyResponse.status, 201);
  const { key } = await keyResponse.json();
  const headers = { cookie: `dm_session=${browser.cookies.get('dm_session')}`, 'x-damail': '1' };
  assert.equal((await mcp(env, null, 'tools/list', {}, headers)).status, 200);
  // 模拟服务端记录早于签名 Cookie 到期，不发送事件唤醒流。
  const table = env.schema.ssoSessions;
  await env.db.update(table).set({ expiresAt: new Date(Date.now() + 1000) }).where(eq(table.id, session.id));
  const res = await browser.request('/api/v1/events', { signal: AbortSignal.timeout(5000) });
  const reader = res.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/);
  assert.equal((await reader.read()).done, true);
  assert.equal((await mcp(env, null, 'tools/list', {}, headers)).status, 401);
  assert.equal((await mcp(env, key, 'tools/list', {}, headers)).status, 200);
  assert.equal((await fetch(`${env.base}/api/v1/accounts`, { headers: { authorization: `Bearer ${key}` } })).status, 200);
});
test('provider management accepts valid lifetimes and rejects invalid input', async () => {
  const endpoint = '/api/admin/sso/providers';
  for (const value of [299, 30 * 86400 + 1, 300.5, '3600']) {
    const body = { ...providerData, slug: 'expiry-test', sessionMaxAgeSec: value };
    const create = await json(admin, endpoint, 'POST', body);
    const update = await json(admin, `${endpoint}/${providerId}`, 'PUT', body);
    for (const response of [create, update]) {
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'invalid_session_max_age' });
    }
  }
  try {
    for (const value of [300, 30 * 86400]) {
      await updateProvider({ sessionMaxAgeSec: value });
      const response = await json(admin, `${endpoint}/${providerId}`);
      assert.equal((await response.json()).sessionMaxAgeSec, value);
    }
    const { sessionMaxAgeSec: _, ...legacyInput } = providerData;
    const response = await json(admin, `${endpoint}/${providerId}`, 'PUT', legacyInput);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sessionMaxAgeSec, 30 * 86400);
  } finally {
    await updateProvider({ sessionMaxAgeSec: null });
  }
});
test('same subject signs into existing identity; same email and username never binds local account', async () => {
  idp.state.claims = { sub: 'local-collision', preferred_username: 'BOB', email: 'bob@example.com' };
  // 本地账户邮箱来自邮箱账户而非 users；即使匹配也不能自动绑定。
  await env.db.insert(env.schema.accounts).values({ userId: env.users.bob.id, name: 'Bob mailbox', email: 'bob@example.com', imapHost: '127.0.0.1', username: 'bob@example.com', secretEnc: 'x', enabled: false });
  const b = new Browser(env.base); const r = await sso(b); assert.equal(r.status, 303, await r.text());
  const u = (await (await json(b, '/api/auth/status')).json()).user; assert.notEqual(u.id, env.users.bob.id); assert.match(u.username, /^BOB-/);
  idp.state.claims = { sub: 'reserved-username', preferred_username: 'Administrator' };
  const reserved = new Browser(env.base); assert.equal((await sso(reserved)).status, 303);
  assert.match((await (await json(reserved, '/api/auth/status')).json()).user.username, /^Administrator-/);
  idp.reset(); const again = new Browser(env.base); assert.equal((await sso(again)).status, 303); assert.equal((await (await json(again, '/api/auth/status')).json()).user.id, memberId);
});
test('allowed email domains and verification block login', async () => {
  await updateProvider({ allowedEmailDomains: ['example.com'] });
  idp.state.claims = { email: 'employee@evil.test' }; assert.equal((await sso()).status, 403);
  idp.state.claims = { email_verified: false }; assert.equal((await sso()).status, 403);
  await updateProvider({ requireEmailVerified: false });
  assert.equal((await sso()).status, 403);
  await updateProvider({ allowedEmailDomains: [] });
  assert.equal((await sso()).status, 303);
  idp.reset(); await updateProvider({ allowedEmailDomains: [], requireEmailVerified: true });
});
test('redirects must be relative and state is cookie-bound and one-use', async () => {
  for (const redirect of ['https://evil.test', '//evil.test', '/\\evil.test', '/\n/evil.test', '/%252fexample.test', '/%255cexample.test']) assert.equal((await json(admin, `/api/auth/sso/company/start?redirect=${encodeURIComponent(redirect)}`)).status, 400);
  const b = new Browser(env.base); const callback = await begin(b); const originalCookie = b.cookies.get('dm_sso_flow')!;
  const bad = new URL(callback); bad.searchParams.set('state', 'wrong'); assert.equal((await b.request(bad.toString())).status, 400);
  b.cookies.set('dm_sso_flow', originalCookie); assert.equal((await b.request(callback)).status, 303);
  b.cookies.set('dm_sso_flow', originalCookie); assert.equal((await b.request(callback)).status, 400);
  assert.equal((await new Browser(env.base).request(await begin(new Browser(env.base)))).status, 400);
});
test('reject nonce, PKCE, iss, aud/azp, expiry, iat, forged signature and alg=none', async () => {
  const cases = [{ nonce: 'wrong' }, { iss: 'https://evil.test' }, { aud: 'another-client' }, { aud: ['damail', 'other'], azp: 'damail' }, { azp: 'evil' }, { exp: Math.floor(Date.now() / 1000) - 120 }, { iat: Math.floor(Date.now() / 1000) + 120 }, { nbf: Math.floor(Date.now() / 1000) + 120 }];
  for (const claims of cases) { idp.reset(); idp.state.claims = claims; assert.equal((await sso()).status, 400, JSON.stringify(claims)); }
  idp.reset(); idp.state.forge = true; assert.equal((await sso()).status, 400);
  idp.reset(); idp.state.alg = 'none'; assert.equal((await sso()).status, 400);
  idp.reset(); idp.state.alg = 'HS256'; assert.equal((await sso()).status, 400);
  idp.reset(); idp.state.corruptPkce = true; assert.equal((await sso()).status, 502);
  idp.reset();
});
test('ES256 and PS256 signatures supported; unknown kid refreshes JWKS', async () => {
  idp.state.alg = 'ES256'; idp.state.kid = 'ec'; idp.state.key = idp.ec.privateKey; assert.equal((await sso()).status, 303);
  idp.reset(); idp.state.alg = 'PS256'; assert.equal((await sso()).status, 303);
  idp.reset(); const before = idp.state.jwksRequests; idp.state.jwksRotated = true; idp.state.kid = 'rotated'; idp.state.key = idp.rotated.privateKey; assert.equal((await sso()).status, 303); assert.ok(idp.state.jwksRequests > before);
  idp.reset();
});
test('unrecognized keys do not repeatedly refresh JWKS; the private-network exception is scoped to IdP traffic', async () => {
  const { clearOidcCache, verifyIdpToken } = await import('../src/sso/oidc.js');
  clearOidcCache();
  const now = Math.floor(Date.now() / 1000);
  const makeToken = (i: number) => idp.jwt({ iss: idp.issuer, aud: 'damail', iat: now, exp: now + 60, sub: 'fixture', nonce: 'nonce' }, { kid: `missing-${i}` });
  const verify = (i: number) => verifyIdpToken({ issuer: idp.issuer, clientId: 'damail' }, makeToken(i), { nonce: 'nonce' });
  const before = idp.state.jwksRequests;
  const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => verify(i)));
  assert.ok(results.every((result) => result.status === 'rejected' && result.reason.code === 'unknown_signing_key'));
  assert.equal(idp.state.jwksRequests - before, 2);
  await assert.rejects(verify(10), { code: 'unknown_signing_key' });
  assert.equal(idp.state.jwksRequests - before, 2);
  const { safeRequest } = await import('../src/lib/safe-fetch.js');
  await assert.rejects(async () => safeRequest({ url: idp.issuer }), { code: 'blocked' });
});

test('userinfo fills missing claims but subject must match ID token', async () => {
  idp.state.omitClaims = ['name', 'preferred_username']; assert.equal((await sso()).status, 303); assert.ok(idp.state.userinfoRequests > 0);
  idp.state.userinfo = { sub: 'other-subject' }; assert.equal((await sso()).status, 400); idp.reset();
  idp.state.claims = { email: 'unverified@example.com' };
  idp.state.omitClaims = ['email_verified'];
  assert.equal((await sso()).status, 403);
  idp.reset();
});
test('disabled user is rejected', async () => {
  assert.equal((await json(admin, `/api/admin/users/${memberId}`, 'PATCH', { disabled: true })).status, 200);
  assert.equal((await sso()).status, 403);
  assert.equal((await json(admin, `/api/admin/users/${memberId}`, 'PATCH', { disabled: false })).status, 200);
});
test('active linking is session-bound, does not grant roles, and supports safe unlink', async () => {
  const bob = new Browser(env.base); await login(bob, 'bob');
  idp.state.claims = { sub: 'bob-link', preferred_username: 'bob' };
  const callback = await begin(bob, true); assert.equal((await bob.request(callback)).status, 303);
  const list = await (await json(bob, '/api/auth/sso/identities')).json(); assert.equal(list.items.length, 1);
  const linked = new Browser(env.base); assert.equal((await sso(linked)).status, 303); assert.equal((await (await json(linked, '/api/auth/status')).json()).user.id, env.users.bob.id);
  assert.equal((await json(bob, `/api/auth/sso/identities/${list.items[0].id}`, 'DELETE')).status, 200);
  assert.equal((await (await json(linked, '/api/auth/status')).json()).user, null);
  const rejected = await sso(); assert.equal(rejected.status, 403); assert.deepEqual(await rejected.json(), { error: 'identity_revoked' });
  const replay = await begin(bob, true); bob.cookies.delete('dm_session'); assert.equal((await bob.request(replay)).status, 403);
  idp.reset(); await sso(member); const only = await (await json(member, '/api/auth/sso/identities')).json(); assert.equal((await json(member, `/api/auth/sso/identities/${only.items[0].id}`, 'DELETE')).status, 409);
});
test('unlink keeps the current SSO expiry or ends the session when its identity is removed', async () => {
  const bind = async (subject: string) => {
    const [row] = await env.db.insert(env.schema.userIdentities).values({ userId: env.users.bob.id, providerId, subject }).returning();
    return row!.id;
  };
  const currentId = await bind('bob-current-sso');
  const otherId = await bind('bob-other-sso');
  try {
    await updateProvider({ sessionMaxAgeSec: 3600 });
    idp.state.claims = { sub: 'bob-current-sso' };
    const { browser, session } = await checkSsoLifetime(3600);
    const unlink = (id: number) => json(browser, `/api/auth/sso/identities/${id}`, 'DELETE');

    const reissued = await unlink(otherId);
    assert.equal(reissued.status, 200);
    assert.ok(sessionCookieAge(reissued) <= 3600);
    const { verifySession } = await import('../src/lib/crypto.js');
    const payload = verifySession<{ exp: number; ssoSessionId: string }>(browser.cookies.get('dm_session')!);
    assert.ok(payload);
    assert.equal(payload.ssoSessionId, session.id);
    assert.equal(payload.exp, Math.floor(session.expiresAt.getTime() / 1000));
    assert.equal((await json(browser, '/api/v1/accounts')).status, 200);

    assert.equal((await unlink(currentId)).status, 200);
    assert.equal(browser.cookies.has('dm_session'), false);
    assert.equal((await json(browser, '/api/v1/accounts')).status, 401);
  } finally {
    idp.reset();
    await updateProvider({ sessionMaxAgeSec: null });
  }
});
test('groups synchronize roles; last active administrator cannot be demoted', async () => {
  await updateProvider({ adminGroups: ['admins'] });
  idp.state.claims = { groups: ['admins'] }; const b = new Browser(env.base); assert.equal((await sso(b)).status, 303); assert.equal((await (await json(b, '/api/auth/status')).json()).user.role, 'admin');
  idp.state.claims = { groups: [] }; assert.equal((await sso(b)).status, 303); assert.equal((await (await json(b, '/api/auth/status')).json()).user.role, 'member');
  const blocked = await json(admin, `/api/admin/sso/users/${env.users.alice.id}/identities`, 'POST', { providerId, subject: 'alice-idp' });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'identity_bind_requires_unclaimed');
  idp.state.claims = { sub: 'alice-idp' };
  assert.equal((await admin.request(await begin(admin, true))).status, 303);
  idp.state.claims = { sub: 'alice-idp', groups: [] }; assert.equal((await sso()).status, 409);
  const alice = await env.db.query.users.findFirst({ where: eq(env.schema.users.id, env.users.alice.id) }); assert.equal(alice!.role, 'admin');
  idp.reset(); await updateProvider({ adminGroups: [] });
});
test('backchannel logout revokes sessions, validates claims and prevents jti replay', async () => {
  const b = new Browser(env.base); await sso(b);
  const claims = { iss: idp.issuer, aud: 'damail', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 120, sub: 'employee-1', jti: 'logout-1', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } };
  const post = (token: string) => fetch(`${env.base}/api/auth/sso/company/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ logout_token: token }) });
  assert.equal((await post(idp.jwt({ ...claims, nonce: 'forbidden' }))).status, 400);
  assert.equal((await post(idp.jwt({ ...claims, events: {} }))).status, 400);
  assert.equal((await post(idp.jwt({ ...claims, exp: undefined }))).status, 400);
  assert.equal((await post(idp.jwt(claims, { key: idp.rotated.privateKey, kid: 'rsa' }))).status, 400);
  assert.equal((await (await json(b, '/api/auth/status')).json()).user.id, memberId);
  assert.equal((await post(idp.jwt(claims))).status, 200);
  assert.equal((await (await json(b, '/api/auth/status')).json()).user, null);
  assert.equal((await post(idp.jwt(claims))).status, 400);
});
test('member password policy preserves administrator emergency login including MCP policy helper', async () => {
  assert.equal((await json(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: true })).status, 200);
  assert.equal((await login(new Browser(env.base), 'bob')).status, 401);
  const oauth = new Browser(env.base); const started = await startAuthorize(env, oauth);
  const page = await (await oauth.request(started.location!)).text();
  const rejected = await oauth.post(`${started.location}/login`, [['csrf', csrfOf(page)], ['username', 'bob'], ['password', PASSWORD]]);
  assert.equal(rejected.status, 200); assert.equal(oauth.cookies.has('dm_session'), false);
  assert.equal((await login(new Browser(env.base), 'alice')).status, 200);
  assert.equal((await json(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: false })).status, 200);
});
test('RP logout is opt-in and password sessions have no IdP logout target', async () => {
  const b = new Browser(env.base); await sso(b);
  assert.equal((await (await json(b, '/api/auth/sso/logout')).json()).available, true);
  const result = await (await json(b, '/api/auth/logout?sso=1', 'POST')).json();
  const destination = new URL(result.logoutUrl);
  assert.equal(destination.pathname, '/logout');
  assert.equal(destination.searchParams.get('client_id'), 'damail');
  assert.equal(destination.searchParams.has('id_token_hint'), false);
  assert.equal((await (await json(b, '/api/auth/status')).json()).user, null);
  await login(b, 'bob'); assert.equal((await (await json(b, '/api/auth/sso/logout')).json()).available, false);
});

test('disabled providers, JIT-off and bound identity namespace changes fail closed', async () => {
  await updateProvider({ enabled: false });
  assert.deepEqual(await (await json(admin, '/api/auth/sso/providers')).json(), []);
  assert.equal((await json(admin, '/api/auth/sso/company/start')).status, 404);
  await updateProvider({ enabled: true, jitProvisioning: false });
  idp.state.claims = { sub: 'not-provisioned' }; assert.equal((await sso()).status, 403);
  idp.reset(); assert.equal((await sso()).status, 303);
  const changed = await json(admin, `/api/admin/sso/providers/${providerId}`, 'PUT', { ...providerData, clientId: 'other-client' }); assert.equal(changed.status, 409);
  assert.equal((await json(admin, `/api/admin/sso/providers/${providerId}`, 'DELETE')).status, 409);
  await updateProvider({ jitProvisioning: true });
});
test('linking cannot take over another user identity and requires CSRF header', async () => {
  const bob = new Browser(env.base); await login(bob, 'bob');
  assert.equal((await bob.request('/api/auth/sso/company/link/start', { method: 'POST' })).status, 403);
  const callback = await begin(bob, true); assert.equal((await bob.request(callback)).status, 409);
  assert.equal((await json(admin, `/api/admin/sso/users/${env.users.bob.id}/identities`, 'POST', { providerId, subject: 'employee-1' })).status, 409);
});
test('signing out during the IdP exchange cancels a pending identity link', async () => {
  const bob = new Browser(env.base);
  await login(bob, 'bob');
  idp.state.claims = { sub: 'pending-link' };
  try {
    const callback = await begin(bob, true);
    let started!: () => void;
    let resume!: () => void;
    const exchanging = new Promise<void>((resolve) => { started = resolve; });
    const finish = new Promise<void>((resolve) => { resume = resolve; });
    idp.state.beforeTokenResponse = () => { started(); return finish; };
    const response = bob.request(callback, { signal: AbortSignal.timeout(5000) });
    try {
      await exchanging;
      assert.equal((await json(bob, '/api/auth/logout', 'POST')).status, 200);
    } finally { resume(); }
    const rejected = await response;
    assert.equal(rejected.status, 403);
    assert.deepEqual(await rejected.json(), { error: 'link_session_changed' });
    assert.equal(await env.db.$count(env.schema.userIdentities, eq(env.schema.userIdentities.subject, 'pending-link')), 0);
  } finally { idp.reset(); }
});

test('expired flow and changed provider invalidate already-started login', async () => {
  const b = new Browser(env.base); const callback = await begin(b);
  const { verifySession, decryptSecret, encryptSecret, signSession } = await import('../src/lib/crypto.js');
  const signed = verifySession<{ sealed: string }>(decodeURIComponent(b.cookies.get('dm_sso_flow')!))!;
  const flow = JSON.parse(decryptSecret(signed.sealed)); flow.exp = Math.floor(Date.now() / 1000) - 1;
  b.cookies.set('dm_sso_flow', signSession({ sealed: encryptSecret(JSON.stringify(flow)) }));
  assert.equal((await b.request(callback)).status, 400);
  const next = await begin(b); await updateProvider({ name: 'Company updated' }); assert.equal((await b.request(next)).status, 400);
});
test('backchannel sid-only logout and malformed signed claims', async () => {
  const b = new Browser(env.base); await sso(b);
  const alternate = new Browser(env.base);
  idp.state.claims = { sid: 'second-session' };
  await sso(alternate);
  idp.reset();
  const claims = { iss: idp.issuer, aud: 'damail', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 120, sid: 'sid-1', jti: 'logout-sid', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } };
  const post = (payload: Record<string, unknown>) => fetch(`${env.base}/api/auth/sso/company/backchannel-logout`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ logout_token: idp.jwt(payload) }) });
  for (const invalid of [{ iss: 'https://evil.test' }, { aud: 'other' }, { iat: claims.iat - 400 }, { jti: '' }, { sid: undefined }]) assert.equal((await post({ ...claims, ...invalid })).status, 400);
  assert.equal((await post(claims)).status, 200);
  assert.equal((await (await json(b, '/api/auth/status')).json()).user, null);
  assert.equal((await (await json(alternate, '/api/auth/status')).json()).user.id, memberId);
  assert.equal((await (await json(admin, '/api/auth/status')).json()).user.id, env.users.alice.id);
});
test('成员禁用密码登录时，SSO 内修改本地密码仍受原会话期限和登出约束', async () => {
  const subject = 'bob-password-change';
  await env.db.insert(env.schema.userIdentities).values({ userId: env.users.bob.id, providerId, subject });
  try {
    await updateProvider({ sessionMaxAgeSec: 300 });
    assert.equal((await json(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: true })).status, 200);
    idp.state.claims = { sub: subject };
    const { browser, session } = await checkSsoLifetime(300);
    const response = await json(browser, '/api/auth/account', 'PUT', { currentPassword: PASSWORD, newPassword: 'updated member password' });
    assert.equal(response.status, 200);
    assert.ok(sessionCookieAge(response) <= 300);
    const { verifySession } = await import('../src/lib/crypto.js');
    const payload = verifySession<{ exp: number; ssoSessionId: string }>(browser.cookies.get('dm_session')!);
    assert.equal(payload?.ssoSessionId, session.id);
    assert.equal(payload.exp, Math.floor(session.expiresAt.getTime() / 1000));
    assert.equal((await (await json(browser, '/api/auth/sso/logout')).json()).available, true);
    await env.db.delete(env.schema.ssoSessions).where(eq(env.schema.ssoSessions.id, session.id));
    assert.equal((await json(browser, '/api/v1/accounts')).status, 401);
  } finally {
    idp.reset();
    await updateProvider({ sessionMaxAgeSec: null });
    await json(admin, '/api/admin/sso/policy', 'PUT', { disableMemberPassword: false });
  }
});
test('parallel first logins create one identity and audits contain outcome only', async () => {
  idp.state.claims = { sub: 'parallel-user', preferred_username: 'parallel' };
  const a = new Browser(env.base); const b = new Browser(env.base);
  const callbacks = await Promise.all([begin(a), begin(b)]);
  const results = await Promise.all([a.request(callbacks[0]!), b.request(callbacks[1]!)]); assert.deepEqual(results.map((r) => r.status), [303, 303]);
  const ua = (await (await json(a, '/api/auth/status')).json()).user; const ub = (await (await json(b, '/api/auth/status')).json()).user; assert.equal(ua.id, ub.id);
  assert.ok(await env.db.$count(env.schema.auditLogs, eq(env.schema.auditLogs.action, 'auth.sso_login')));
  assert.ok(await env.db.$count(env.schema.auditLogs, eq(env.schema.auditLogs.action, 'auth.sso_failed')));
  const entries = await env.db.select().from(env.schema.auditLogs).where(eq(env.schema.auditLogs.action, 'auth.sso_login'));
  for (const entry of entries) assert.deepEqual(Object.keys(entry.detail ?? {}), ['providerId']);
  idp.reset();
});
