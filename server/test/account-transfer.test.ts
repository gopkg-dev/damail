import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, sql } from 'drizzle-orm';
import { Browser, callTool, obtainTokens, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let admin: Browser;
let member: Browser;
let operator: Browser;
let operatorId: number;
const write = (method: string, body?: unknown) => ({
  method, headers: { 'x-damail': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const transfer = (id: number) => `/api/admin/accounts/${id}/transfer`;
const user = (id: number) => `/api/admin/users/${id}`;
async function ok(res: Response) {
  const body = await res.json();
  assert.ok(res.ok, JSON.stringify(body));
  return body;
}
async function error(res: Response, status: number, code: string) {
  assert.equal(res.status, status);
  assert.equal((await res.json()).error, code);
}
async function login(browser: Browser, username: string) {
  await ok(await browser.request('/api/auth/login', write('POST', { username, password: PASSWORD })));
}
async function setDisabled(id: number, disabled: boolean) {
  await ok(await operator.request(user(id), write('PATCH', { disabled })));
}
before(async () => {
  env = await setup();
  admin = new Browser(env.base);
  member = new Browser(env.base);
  operator = new Browser(env.base);
  const [other] = await env.db.insert(env.schema.users).values({
    username: 'operator', role: 'admin', passwordHash: env.users.alice.passwordHash,
  }).returning();
  operatorId = other!.id;
  await login(admin, 'alice');
  await login(member, 'bob');
  await login(operator, 'operator');
});
after(async () => { await env?.close(); });

test('仅管理员会话可查看交接清单和过户，校验目标及邮箱', async () => {
  const { users: { alice, bob }, accounts: { work } } = env;
  const path = transfer(work.id);
  const post = (toUserId: number) => write('POST', { toUserId });
  await error(await member.request(path, post(bob.id)), 403, 'admin_required');
  await error(await member.request(`${user(alice.id)}/accounts`), 403, 'admin_required');
  await error(await fetch(env.base + path, { ...post(bob.id), headers: { authorization: `Bearer ${env.apiKey.value}` } }), 401, 'unauthorized');
  assert.equal((await admin.request(path, write('POST'))).status, 400);
  await error(await admin.request(transfer(99999), post(bob.id)), 404, 'account_not_found');
  await error(await admin.request(path, post(bob.id)), 409, 'source_member_active');
  await error(await admin.request(user(bob.id), write('DELETE', { transferAccountsTo: alice.id })), 409, 'source_member_active');
});

test('等待成员变更锁期间重新启用原成员，单个过户和删除并移交都被拒绝', async () => {
  const { db, schema: s, users: { alice, bob } } = env;
  const { userLock } = await import('../src/services/member-lock.js');
  const { setMemberAccess } = await import('../src/sso/lifecycle.js');
  const [source] = await db.insert(s.users).values({ username: 'departing', passwordHash: alice.passwordHash }).returning();
  const id = source!.id;
  const [mailbox] = await db.insert(s.accounts).values({
    userId: id, name: 'test', email: 'test@local.test', username: 'test',
    imapHost: '127.0.0.1', secretEnc: 'x', enabled: false,
  }).returning();
  const move = (toUserId: number) => admin.request(transfer(mailbox!.id), write('POST', { toUserId }));
  const remove = () => admin.request(user(id), write('DELETE', { transferAccountsTo: alice.id }));
  await error(await move(alice.id), 409, 'source_member_active');
  await error(await remove(), 409, 'source_member_active');
  await setDisabled(id, true);
  await error(await move(id), 409, 'same_owner');
  await error(await move(99999), 404, 'target_user_not_found');
  await setDisabled(bob.id, true);
  await error(await move(bob.id), 409, 'target_user_disabled');
  await setDisabled(bob.id, false);
  await login(member, 'bob');

  for (const request of [() => move(alice.id), remove]) {
    await setDisabled(id, true);
    let pending!: Promise<Response>;
    await db.transaction(async (tx) => {
      await userLock(tx);
      pending = request();
      // 确认请求实际阻塞在本事务的咨询锁上，再提交重新启用。
      const signal = AbortSignal.timeout(5000);
      while (!(await tx.execute(sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
        AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount) {
        await delay(10, undefined, { signal });
      }
      await setMemberAccess(tx, id, { disabled: false });
    });
    await error(await pending, 409, 'source_member_active');
    assert.equal((await db.query.accounts.findFirst({ where: eq(s.accounts.id, mailbox!.id) }))?.userId, id);
  }
  await ok(await admin.request(user(id), write('DELETE', { deleteAccounts: true })));
  assert.equal(await db.$count(s.accounts, eq(s.accounts.id, mailbox!.id)), 0);
});

test('过户重映射标签、保留草稿和跟进，收窄规则和凭证，断开旧流并切换通知归属', async () => {
  const { db, schema: s, users: { alice, bob }, accounts: { work, home }, messages, drafts } = env;
  const path = `/api/v1/messages/${messages.work.id}`;
  const draft = `/api/v1/drafts/${drafts.web.id}`;
  const keyGet = (key: string) => fetch(env.base + path, { headers: { authorization: `Bearer ${key}` } });
  const addKey = async (accountIds: number[]) => (await ok(await admin.request('/api/admin/api-keys',
    write('POST', { name: 'key', scopes: ['read'], accountIds })))).key;
  const both = await addKey([work.id, home.id]);
  const only = await addKey([work.id]);
  const { resolveOAuthToken } = await import('../src/oauth/resource.js');
  const allToken = (await obtainTokens(env)).access_token!;
  const bothToken = (await obtainTokens(env, { mailboxes: [work.id, home.id] })).access_token!;
  const onlyToken = (await obtainTokens(env, { mailboxes: [work.id] })).access_token!;
  for (const key of [both, only, env.apiKey.value]) assert.equal((await keyGet(key)).status, 200);
  for (const token of [allToken, bothToken, onlyToken]) assert.ok((await resolveOAuthToken(token))!.scope.accountIds?.includes(work.id));
  const label = (userId: number, name: string) => ({ userId, i18n: { en: { name, description: 'description' } }, color: 'blue', source: 'manual' });
  const [first, second, existing] = await db.insert(s.labels).values([
    label(alice.id, 'Work'), label(alice.id, 'Review'), { ...label(bob.id, 'work'), color: 'green' },
  ]).returning();
  await db.insert(s.messageLabels).values([
    { messageId: messages.work.id, labelId: first!.id, source: 'manual' },
    { messageId: messages.work.id, labelId: second!.id, source: 'ai' },
    { messageId: messages.home.id, labelId: first!.id, source: 'manual' },
  ]);
  await db.insert(s.labelSuggestions).values({ userId: alice.id, runId: 'one', i18n: {}, color: 'blue', messageIds: [messages.work.id] });
  await db.insert(s.messageInsights).values({
    messageId: messages.work.id, category: 'work', priority: 'normal', summary: 'Review', model: 'test',
    extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] },
  });
  await db.insert(s.followUps).values({ accountId: work.id, messageId: messages.work.messageId!, status: 'due' });
  await db.update(s.drafts).set({ status: 'pending' }).where(eq(s.drafts.id, drafts.web.id));
  await db.insert(s.rules).values([
    { userId: alice.id, name: 'one', accountIds: [work.id], conditions: [{ field: 'subject', op: 'contains', value: 'mail' }] },
    { userId: alice.id, name: 'two', accountIds: [work.id, home.id] },
    { userId: alice.id, name: 'all' }, { userId: bob.id, name: 'recipient' },
    { userId: alice.id, name: 'cleared', accountIds: [work.id] },
  ]);
  const { encryptChannelConfig } = await import('../src/services/notify.js');
  for (const userId of [alice.id, bob.id]) await db.insert(s.channels).values({
    userId, name: 'notices', type: 'webhook', configEnc: encryptChannelConfig({ url: 'https://example.com/notice' }), events: ['account.transfer', 'account.error'],
  });
  assert.equal((await member.request(path)).status, 404);
  await ok(await admin.request('/api/admin/ai/analysis', write('PUT', { enabled: true, accountIds: [work.id] })));
  const abort = new AbortController();
  try {
    await setDisabled(alice.id, true);
    const stream = await member.request('/api/v1/events', { signal: abort.signal });
    const reader = stream.body!.getReader();
    assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/);
    const result = await ok(await operator.request(transfer(work.id), write('POST', { toUserId: bob.id })));
    assert.deepEqual(result, { id: work.id, email: work.email, userId: bob.id });
    const timeout = setTimeout(() => abort.abort(), 3000);
    try { assert.equal((await reader.read()).done, true); } finally { clearTimeout(timeout); }
  } finally { abort.abort(); }

  assert.ok((await db.query.users.findFirst({ where: eq(s.users.id, alice.id) }))!.disabledAt);
  await setDisabled(alice.id, false);
  await login(admin, 'alice');
  const analysis = await ok(await admin.request('/api/admin/ai/analysis'));
  assert.equal(analysis.enabled, false);
  assert.deepEqual(analysis.accountIds, []);
  const stored = await db.query.userSettings.findFirst({ where: and(eq(s.userSettings.userId, alice.id), eq(s.userSettings.key, 'ai')) });
  assert.deepEqual(stored?.value.accountIds, []);
  for (const url of [path, draft, path + '/raw']) assert.equal((await admin.request(url)).status, 404);
  const detail = await ok(await member.request(path));
  assert.equal(detail.subject, messages.work.subject);
  assert.equal(detail.followUp.status, 'due');
  assert.equal(detail.insight.summary, 'Review');
  const copies = await db.select().from(s.labels).where(eq(s.labels.userId, bob.id)).orderBy(s.labels.id);
  assert.equal(copies.length, 2);
  assert.deepEqual(detail.labels.map((l: { id: number }) => l.id).sort(), [existing!.id, copies[1]!.id].sort());
  assert.deepEqual(copies[1]!.i18n, second!.i18n);
  assert.equal(copies[1]!.color, second!.color);
  assert.equal(copies[0]!.color, 'green');
  assert.equal(await db.$count(s.labelSuggestions), 0);
  assert.equal((await ok(await admin.request(`/api/v1/messages/${messages.home.id}`))).labels[0].id, first!.id);
  assert.equal((await ok(await member.request(draft))).status, 'pending');
  assert.equal((await keyGet(both)).status, 404);
  assert.equal((await keyGet(only)).status, 401);
  assert.equal((await keyGet(env.apiKey.value)).status, 404);
  const keys = await db.select().from(s.apiKeys).orderBy(s.apiKeys.id);
  assert.deepEqual(keys.map((k) => k.accountIds), [null, [home.id], []]);
  assert.ok(keys[2]!.revokedAt && !keys[2]!.keyEnc);
  for (const token of [onlyToken, bothToken, allToken]) assert.equal(await resolveOAuthToken(token), null);
  const grants = await db.select().from(s.mcpAuthorizations).orderBy(s.mcpAuthorizations.id);
  assert.deepEqual(grants.map((g) => g.accountIds), [null, [home.id], []]);
  assert.ok(grants[2]!.revokedAt);
  assert.equal(await db.$count(s.oauthPayloads, eq(s.oauthPayloads.grantId, grants[2]!.grantId)), 0);
  const rules = await db.select().from(s.rules).orderBy(s.rules.id);
  assert.deepEqual(rules.map((r) => [r.accountIds, r.enabled]), [[[], false], [[home.id], true], [null, true], [null, true], [[], false]]);
  const { ruleMatches } = await import('../src/services/rules.js');
  for (const message of [messages.work, messages.home]) {
    assert.equal(ruleMatches({ ...rules[0]!, accountIds: null }, { message, insight: null }), true);
    assert.equal(ruleMatches(rules[0]!, { message, insight: null }), false);
  }
  const { emitEvent } = await import('../src/services/notify.js');
  await emitEvent('account.error', { title: 'test', body: 'test', data: { accountId: work.id } });
  const notices = await db.select().from(s.jobs).where(eq(s.jobs.type, 'notify'));
  const recipients = (event: string) => notices.filter((n) => (n.payload.notice as { event: string }).event === event).map((n) => n.payload.userId).sort();
  assert.deepEqual(recipients('account.transfer'), [bob.id]);
  assert.deepEqual(recipients('account.error'), [bob.id]);
  const log = await db.query.auditLogs.findFirst({ where: eq(s.auditLogs.action, 'account.transfer') });
  assert.equal(log!.actor, `user:${operatorId}`);
  assert.equal(log!.accountId, work.id);
  assert.deepEqual(log!.detail, { from: alice.id, to: bob.id, email: work.email });
});

test('REST 和 MCP 输入空数组表示全部邮箱，过户清空的规则须显式重选范围才能启用', async () => {
  const { db, schema: s, accounts: { home } } = env;
  const key = (await ok(await admin.request('/api/admin/api-keys',
    write('POST', { name: 'rules', scopes: ['automation'] })))).key;
  const input = {
    name: 'rest', conditions: [{ field: 'subject', op: 'contains', value: 'mail' }], actions: [{ type: 'star' }],
  };
  const rest = await ok(await admin.request('/api/v1/rules', write('POST', { ...input, accountIds: [] })));
  assert.equal(rest.accountIds, null);
  const trial = await ok(await admin.request('/api/v1/rules/test', write('POST', { ...input, accountIds: [] })));
  assert.equal(trial.matched, 1);
  const created = await callTool(env, key, 'create_rule', { ...input, name: 'mcp', account_ids: [] });
  assert.ok(created.json.result && !created.json.result.isError, created.text);
  assert.equal(JSON.parse(created.json.result.content![0]!.text).accountIds, null);

  const cleared = await db.query.rules.findFirst({ where: eq(s.rules.name, 'one') });
  assert.deepEqual(cleared?.accountIds, []);
  const id = cleared!.id;
  const patch = (body: unknown) => admin.request(`/api/v1/rules/${id}`, write('PATCH', body));
  const rejected = await patch({ enabled: true });
  assert.equal(rejected.status, 400);
  const hint = /请先为规则选择邮箱|Select a mailbox for this rule first/;
  assert.match((await rejected.json()).error, hint);
  const denied = await callTool(env, key, 'update_rule', { id, enabled: true });
  assert.equal(denied.json.result?.isError, true);
  assert.match(denied.json.result!.content![0]!.text, hint);
  const renamed = await ok(await patch({ name: 'renamed' }));
  assert.equal(renamed.enabled, false);
  assert.deepEqual(renamed.accountIds, []);
  const selected = await ok(await patch({ enabled: true, accountIds: [home.id] }));
  assert.equal(selected.enabled, true);
  assert.deepEqual(selected.accountIds, [home.id]);
  const other = await db.query.rules.findFirst({ where: eq(s.rules.name, 'cleared') });
  const all = await callTool(env, key, 'update_rule', { id: other!.id, enabled: true, account_ids: [] });
  assert.ok(all.json.result && !all.json.result.isError, all.text);
  const updated = JSON.parse(all.json.result.content![0]!.text);
  assert.equal(updated.accountIds, null);
  assert.equal(updated.enabled, true);
  assert.equal((await ok(await patch({ accountIds: [] }))).accountIds, null);
  await ok(await patch({ enabled: false }));
  assert.equal((await ok(await patch({ enabled: true }))).enabled, true);
});

test('管理员代办过户仍无法读信，已排队的邮件通知不再发送给原成员', async () => {
  const { db, schema: s, users: { bob }, accounts: { work }, messages } = env;
  const [recipient] = await db.insert(s.users).values({ username: 'charlie', passwordHash: bob.passwordHash }).returning();
  const browser = new Browser(env.base);
  await ok(await browser.request('/api/auth/login', write('POST', { username: 'charlie', password: PASSWORD })));
  const path = `/api/v1/messages/${messages.work.id}`;
  assert.equal((await admin.request(path)).status, 404);
  const { emitEvent } = await import('../src/services/notify.js');
  await emitEvent('account.error', { title: 'before', body: 'test', data: { accountId: work.id } });
  const notices = await db.select().from(s.jobs).where(eq(s.jobs.type, 'notify'));
  const queued = notices.find((row) => (row.payload.notice as { title: string }).title === 'before');
  assert.equal(queued!.payload.userId, bob.id);
  await setDisabled(bob.id, true);
  const result = await ok(await admin.request(transfer(work.id), write('POST', { toUserId: recipient!.id })));
  assert.deepEqual(result, { id: work.id, email: work.email, userId: recipient!.id });
  await setDisabled(bob.id, false);
  await login(member, 'bob');
  for (const denied of [admin, member]) assert.equal((await denied.request(path)).status, 404);
  assert.equal((await ok(await browser.request(path))).subject, messages.work.subject);

  // 只运行过户前的旧通知，投递前应跳过，不能尝试读取原渠道凭据。
  const { startJobs, stopJobs } = await import('../src/services/jobs.js');
  await db.update(s.jobs).set({ runAt: new Date(Date.now() + 60_000) });
  await db.update(s.jobs).set({ runAt: new Date() }).where(eq(s.jobs.id, queued!.id));
  await startJobs();
  try {
    const signal = AbortSignal.timeout(5000);
    for (;;) {
      const row = await db.query.jobs.findFirst({ where: eq(s.jobs.id, queued!.id) });
      if (row!.finishedAt) {
        assert.equal(row!.status, 'done');
        assert.ok(row!.result?.skipped);
        break;
      }
      await delay(30, undefined, { signal });
    }
  } finally { stopJobs(); }
  await setDisabled(recipient!.id, true);
  await ok(await admin.request(transfer(work.id), write('POST', { toUserId: bob.id })));
  await ok(await admin.request(user(recipient!.id), write('DELETE')));
});

test('删除前必须二选一，批量移交失败时保留原成员，成功时保留邮件和排队任务', async () => {
  const { db, schema: s, users: { alice, bob }, accounts: { work, home }, messages, drafts } = env;
  await setDisabled(alice.id, true);
  await ok(await operator.request(transfer(home.id), write('POST', { toUserId: bob.id })));
  await setDisabled(alice.id, false);
  await login(admin, 'alice');
  await ok(await admin.request(user(operatorId), write('DELETE')));
  const path = user(bob.id);
  const items = [work, home].map(({ id, email }) => ({ id, email }));
  assert.deepEqual(await ok(await admin.request(path + '/accounts')), { items });
  for (const choice of [undefined, { deleteAccounts: false }, { deleteAccounts: true, transferAccountsTo: alice.id }]) {
    const res = await admin.request(path, write('DELETE', choice));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'member_has_accounts', accounts: items });
  }
  await ok(await admin.request(path, write('PATCH', { disabled: true })));
  await error(await admin.request(path, write('DELETE', { transferAccountsTo: 99999 })), 404, 'target_user_not_found');
  assert.deepEqual(await ok(await admin.request(path + '/accounts')), { items });
  await db.insert(s.jobs).values({ type: 'process_message', payload: { messageId: messages.work.id, userId: bob.id } });
  await ok(await admin.request(path, write('DELETE', { transferAccountsTo: alice.id })));
  assert.equal(await db.$count(s.users, eq(s.users.id, bob.id)), 0);
  assert.equal((await ok(await admin.request('/api/auth/status'))).multiUser, false);
  assert.equal((await ok(await admin.request('/api/admin/channels'))).events['account.transfer'], undefined);
  for (const msg of [messages.work, messages.home]) {
    const detail = await ok(await admin.request(`/api/v1/messages/${msg.id}`));
    assert.equal(detail.subject, msg.subject);
    assert.ok(detail.labels.length);
  }
  assert.equal((await ok(await admin.request(`/api/v1/drafts/${drafts.web.id}`))).status, 'pending');
  assert.equal((await db.query.jobs.findFirst({ where: eq(s.jobs.type, 'process_message') }))!.payload.userId, alice.id);
});
