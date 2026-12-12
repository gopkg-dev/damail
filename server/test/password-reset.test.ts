import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, STATIC_CLIENT, PASSWORD, csrfOf, mcp, obtainTokens, setup, startAuthorize, tokenRequest, type Env } from './helpers.js';

const temporaryPassword = 'temporary member password';
const personalPassword = 'personal member password';
let env: Env;
let admin: Browser;

function write(method: string, body?: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: body === undefined ? undefined : JSON.stringify(body) };
}

async function login(browser: Browser, username: string, password = PASSWORD) {
  const response = await browser.request('/api/auth/login', write('POST', { username, password }));
  assert.equal(response.status, 200, await response.text());
}

before(async () => {
  env = await setup();
  admin = new Browser(env.base);
  await login(admin, 'alice');
});
after(async () => env?.close());

test('重设密码由其他管理员执行，原有保护继续生效', async () => {
  const member = new Browser(env.base);
  await login(member, 'bob');
  const resetSelf = await admin.request(`/api/admin/users/${env.users.alice.id}/reset-password`, write('POST', { password: temporaryPassword }));
  assert.equal(resetSelf.status, 409);
  assert.deepEqual(await resetSelf.json(), { error: 'cannot_modify_self' });
  const unauthorized = await member.request(`/api/admin/users/${env.users.alice.id}/reset-password`, write('POST', { password: temporaryPassword }));
  assert.equal(unauthorized.status, 403);
  const lastAdmin = await admin.request(`/api/admin/users/${env.users.alice.id}`, write('PATCH', { disabled: true }));
  assert.equal(lastAdmin.status, 409);
  assert.deepEqual(await lastAdmin.json(), { error: 'last_admin' });
});

test('重设撤销会话、Key 和 OAuth，立即关闭 SSE，改密后重新签发会话', async () => {
  const member = new Browser(env.base);
  await login(member, 'bob');
  const keyResponse = await member.request('/api/admin/api-keys', write('POST', { name: 'Member test' }));
  assert.equal(keyResponse.status, 201);
  const { key } = await keyResponse.json();
  const keyHeaders = { authorization: `Bearer ${key}` };
  const tokens = await obtainTokens(env, { user: 'bob', scope: 'mail:read offline_access' });
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 200);

  const [sessionStream, keyStream] = await Promise.all([
    member.request('/api/v1/events', { signal: AbortSignal.timeout(5000) }),
    fetch(`${env.base}/api/v1/events`, { headers: keyHeaders, signal: AbortSignal.timeout(5000) }),
  ]);
  assert.equal(sessionStream.status, 200);
  assert.equal(keyStream.status, 200);
  const readers = [sessionStream.body!.getReader(), keyStream.body!.getReader()];
  for (const reader of readers) assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/);

  const reset = await admin.request(`/api/admin/users/${env.users.bob.id}/reset-password`, write('POST', { password: temporaryPassword }));
  assert.equal(reset.status, 200, await reset.text());
  for (const reader of readers) assert.equal((await reader.read()).done, true);
  assert.equal((await member.request('/api/v1/accounts')).status, 401);
  assert.equal((await fetch(`${env.base}/api/v1/accounts`, { headers: keyHeaders })).status, 401);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);
  const refresh = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token!, client_id: STATIC_CLIENT });
  assert.equal(refresh.status, 400);
  assert.equal(refresh.body.error, 'invalid_grant');
  const [grant] = await env.db.select().from(env.schema.mcpAuthorizations).where(eq(env.schema.mcpAuthorizations.userId, env.users.bob.id));
  assert.equal(grant?.revokeReason, 'password_reset');
  assert.equal(await env.db.$count(env.schema.oauthPayloads, eq(env.schema.oauthPayloads.grantId, grant!.grantId)), 0);
  assert.equal((await new Browser(env.base).request('/api/auth/login', write('POST', { username: 'bob', password: PASSWORD }))).status, 401);

  await login(member, 'bob', temporaryPassword);
  assert.equal((await (await member.request('/api/auth/status')).json()).mustChangePassword, true);
  const temporarySession = new Browser(env.base);
  temporarySession.cookies = new Map(member.cookies);
  for (const [path, method] of [
    ['/api/v1/accounts', 'GET'], ['/api/v1/events', 'GET'], ['/api/admin/users', 'GET'],
    ['/api/admin/api-keys', 'POST'], ['/api/admin/assistant/chat', 'POST'], ['/api/auth/locale', 'PUT'],
    ['/api/auth/sso/providers', 'GET'], ['/api/auth/sso/company/link/start', 'POST'],
    ['/api/auth/login', 'POST'], ['/mcp', 'POST'], ['/oauth/authorize', 'GET'], ['/scim/v2/Users', 'GET'],
  ]) {
    const response = await member.request(path!, method === 'GET' ? undefined : write(method!));
    assert.equal(response.status, 403, path);
    assert.deepEqual(await response.json(), { error: 'password_change_required' });
  }
  const oauthBrowser = new Browser(env.base);
  const interaction = await startAuthorize(env, oauthBrowser);
  const page = await oauthBrowser.request(interaction.location!);
  const denied = await oauthBrowser.post(`${interaction.location}/login`, [
    ['csrf', csrfOf(await page.text())], ['username', 'bob'], ['password', temporaryPassword],
  ]);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: 'password_change_required' });
  assert.equal(oauthBrowser.cookies.has('dm_session'), false);

  const same = await member.request('/api/auth/account', write('PUT', { currentPassword: temporaryPassword, newPassword: temporaryPassword }));
  assert.equal(same.status, 400);
  const rename = await member.request('/api/auth/account', write('PUT', { currentPassword: temporaryPassword, username: 'renamed' }));
  assert.equal(rename.status, 403);
  const changed = await member.request('/api/auth/account', write('PUT', { currentPassword: temporaryPassword, newPassword: personalPassword }));
  assert.equal(changed.status, 200, await changed.text());
  assert.notEqual(member.cookies.get('dm_session'), temporarySession.cookies.get('dm_session'));
  assert.equal((await temporarySession.request('/api/v1/accounts')).status, 401);
  assert.equal((await member.request('/api/v1/accounts')).status, 200);
  assert.equal((await (await member.request('/api/auth/status')).json()).mustChangePassword, undefined);
  assert.equal((await fetch(`${env.base}/api/v1/accounts`, { headers: keyHeaders })).status, 401);
  assert.equal((await mcp(env, tokens.access_token!, 'tools/list')).status, 401);

  const audit = await env.db.select().from(env.schema.auditLogs);
  for (const [action, actor] of [
    ['user.reset_password', `user:${env.users.alice.id}`],
    ['user.password_changed_after_reset', `user:${env.users.bob.id}`],
  ]) {
    const row = audit.find((entry) => entry.action === action);
    assert.equal(row?.actor, actor);
    assert.equal(row.target, `user:${env.users.bob.id}`);
    assert.ok(!JSON.stringify(row).includes(temporaryPassword));
  }
});

test('管理员新建的账户首次登录只能改密或退出，原有账户正常使用', async () => {
  const first = new Browser(env.base);
  const create = await admin.request('/api/admin/users', write('POST', { username: 'new-member', password: temporaryPassword }));
  assert.equal(create.status, 201);
  await login(first, 'new-member', temporaryPassword);
  assert.equal((await (await first.request('/api/auth/status')).json()).mustChangePassword, true);
  assert.equal((await first.request('/api/auth/logout', write('POST'))).status, 200);
  assert.equal((await (await first.request('/api/auth/status')).json()).user, null);
  assert.equal((await (await admin.request('/api/auth/status')).json()).mustChangePassword, undefined);
  assert.equal((await admin.request('/api/v1/accounts')).status, 200);
});
