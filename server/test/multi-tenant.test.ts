import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, callTool, PASSWORD, setup, obtainTokens, startAuthorize, csrfOf, tokenRequest, STATIC_CLIENT, type Env } from './helpers.js';

let env: Env;
let alice: Browser;
let bob: Browser;
let bobKey: string;
let aLabel: number;
let aRule: number;
let aChannel: number;
let aReport: number;
let aConversation: number;
let bOauth: string;
let bRefresh: string;
const write = (method: string, body: unknown = {}) => ({ method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body) });
const readJson = async (res: Response) => { const body = await res.json(); assert.ok(res.ok, JSON.stringify(body)); return body as any; };
const denied = async (res: Response) => assert.equal(res.status, 404, await res.text());

before(async () => {
  env = await setup();
  await env.db.update(env.schema.accounts).set({ userId: env.users.bob.id }).where(eq(env.schema.accounts.id, env.accounts.home.id));
  const tenant = await import('../src/services/tenancy.js');
  tenant.invalidateAccounts(env.users.alice.id);
  tenant.invalidateAccounts(env.users.bob.id);
  alice = new Browser(env.base); bob = new Browser(env.base);
  for (const [browser, username] of [[alice, 'alice'], [bob, 'bob']] as const)
    await readJson(await browser.request('/api/auth/login', write('POST', { username, password: PASSWORD })));
  bobKey = (await readJson(await bob.request('/api/admin/api-keys', write('POST', { name: 'bob', scopes: ['read', 'organize', 'draft', 'send', 'automation'] })))).key;
  aLabel = (await readJson(await alice.request('/api/admin/labels', write('POST', { i18n: { en: { name: 'Alice private', description: 'Alice only' } } })))).id;
  aChannel = (await readJson(await alice.request('/api/admin/channels', write('POST', { name: 'Alice channel', type: 'webhook', config: { url: 'https://example.com/notice' }, events: ['message.received'] })))).id;
  aRule = (await readJson(await alice.request('/api/v1/rules', write('POST', { name: 'Alice rule', conditions: [{ field: 'subject', op: 'contains', value: 'mail' }], actions: [{ type: 'notify', channelId: aChannel }] })))).id;
  aReport = (await readJson(await alice.request('/api/admin/reports/generate', write('POST', { kind: 'daily' })))).id;
  const [conversation] = await env.db.insert(env.schema.assistantConversations).values({ userId: env.users.alice.id, title: 'Alice private conversation' }).returning();
  aConversation = conversation!.id;
  await alice.request('/api/admin/contacts/sender%40example.com/alias', write('PUT', { alias: 'Alice secret alias' }));
  await alice.request('/api/admin/ignored-senders', write('POST', { pattern: '@alice-only.example' }));
  const tokens = await obtainTokens(env, { user: 'bob', scope: 'mail:read mail:organize mail:draft mail:send' });
  bOauth = tokens.access_token!;
  bRefresh = tokens.refresh_token!;
});
after(async () => { await env?.close(); });

function keyRequest(path: string, init: RequestInit = {}) {
  return fetch(`${env.base}${path}`, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: `Bearer ${bobKey}` } });
}

test('角色契约、成员管理限制和成员可用的个人设置', async () => {
  const status = await readJson(await bob.request('/api/auth/status'));
  assert.equal(status.multiUser, true); assert.equal(status.user.role, 'member');
  const members = await readJson(await alice.request('/api/admin/users'));
  assert.deepEqual(members.items.map((u: any) => [u.username, u.role, u.accountCount]), [['alice', 'admin', 1], ['bob', 'member', 1]]);
  for (const [path, method] of [['/users','GET'], ['/users','POST'], ['/ai','GET'], ['/ai','PUT'], ['/security/settings','PUT'], ['/mcp-oauth/settings','PUT'], ['/updates','GET'], ['/proxies','POST'], ['/oauth/google','PUT']] as const) {
    const res = await bob.request(`/api/admin${path}`, method === 'GET' ? {} : write(method));
    assert.equal(res.status, 403, path); assert.deepEqual(await res.json(), { error: 'admin_required' });
  }
  for (const body of [{ disabled: true }, { role: 'member' }]) {
    const res = await alice.request(`/api/admin/users/${env.users.alice.id}`, write('PATCH', body));
    assert.equal(res.status, 409); assert.deepEqual(await res.json(), { error: 'last_admin' });
  }
  assert.equal((await alice.request(`/api/admin/users/${env.users.alice.id}`, { method: 'DELETE', headers: { 'x-damail': '1' } })).status, 409);
  assert.equal((await alice.request('/api/admin/users', write('POST', { username: 'bob', password: PASSWORD }))).status, 409);
  await readJson(await bob.request('/api/admin/ai/analysis', write('PUT', { enabled: false, accountIds: [env.accounts.home.id] })));
  assert.equal((await readJson(await bob.request('/api/admin/ai/analysis'))).enabled, false);
  assert.notDeepEqual(await readJson(await alice.request('/api/admin/ai/analysis')), await readJson(await bob.request('/api/admin/ai/analysis')));
});

test('成员可选用现有代理和邮箱 OAuth 应用，实例管理字段只对管理员返回', async () => {
  const proxy = await readJson(await alice.request('/api/admin/proxies', write('POST', {
    name: 'Shared proxy', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: 'proxy-user', password: 'proxy-password',
  })));
  assert.deepEqual(await readJson(await bob.request('/api/admin/proxies')), [
    { id: proxy.id, name: 'Shared proxy', protocol: 'socks5', host: '127.0.0.1', port: 1080 },
  ]);
  assert.equal((await bob.request(`/api/admin/proxies/${proxy.id}`, write('PATCH', {}))).status, 403);
  const config = await readJson(await alice.request('/api/admin/oauth/google', write('PUT', { clientId: 'shared-client', clientSecret: 'fixture-client-secret' })));
  assert.equal(config.configured, true);
  assert.deepEqual(await readJson(await bob.request('/api/admin/oauth/google')), {
    configured: true, clientId: config.clientId, redirectUri: config.redirectUri,
  });
  for (const endpoint of ['/api/admin/ai/requests', '/api/admin/ai/stats']) {
    const response = await bob.request(endpoint);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'admin_required' });
  }
});

test('网页和 API Key：邮件、线程、搜索、附件、批量操作与发件均隔离；管理员也不能越界', async () => {
  const a = env.messages.work;
  for (const request of [bob.request.bind(bob), keyRequest]) {
    for (const path of [`/messages/${a.id}`, `/threads/${a.threadId}`, `/messages/${a.id}/raw`, `/messages/${a.id}/attachments/0`, `/drafts/${env.drafts.web.id}`])
      await denied(await request(`/api/v1${path}`));
    for (const path of ['/messages', '/threads', '/messages?q=work-mail', '/threads?q=work-mail', `/messages?account=${env.accounts.work.id}`, '/subscriptions', '/stats', '/contacts?q=sender']) {
      const body = await readJson(await request(`/api/v1${path}`));
      assert.ok(!JSON.stringify(body).includes('work-mail'), path);
      assert.ok(!JSON.stringify(body).includes('Alice secret alias'), path);
    }
    for (const [path, method, body] of [
      ['/messages/batch', 'POST', { ids: [a.id, env.messages.home.id], action: 'star' }],
      [`/messages/${a.id}/labels`, 'PUT', { add: [aLabel] }],
      [`/messages/${a.id}/follow-up`, 'PUT', { done: true }],
      [`/messages/${a.id}/unsubscribe`, 'POST', {}],
      [`/messages/${a.id}/translate`, 'POST', {}],
      [`/messages/${a.id}/reanalyze`, 'POST', {}],
      ['/drafts', 'POST', { accountId: env.accounts.work.id, to: ['test@example.com'], body: 'blocked' }],
      ['/drafts', 'POST', { mode: 'reply', sourceMessageId: a.id, body: 'blocked' }],
      [`/drafts/${env.drafts.web.id}`, 'PATCH', { body: 'blocked' }],
      [`/drafts/${env.drafts.web.id}/send`, 'POST', { revision: 0 }],
      [`/drafts/${env.drafts.web.id}/cancel`, 'POST', {}],
      [`/drafts/${env.drafts.web.id}/attachments/0`, 'DELETE', {}],
    ] as const) await denied(await request(`/api/v1${path}`, write(method, body)));
  }
  await denied(await alice.request(`/api/v1/messages/${env.messages.home.id}`));
  const unchanged = await env.db.query.messages.findFirst({ where: eq(env.schema.messages.id, env.messages.home.id) });
  assert.equal(unchanged!.flagged, false);
});

test('等回复只计入本人邮箱，即使其他用户有相同的会话和通讯对象', async () => {
  const { db, schema, accounts, messages } = env;
  const threadId = 'shared-waiting-thread';
  const fromAddress = accounts.home.email;
  const to = [{ address: 'waiting@example.test' }];
  const date = new Date(Date.now() - 3 * 86_400_000);
  const [other, mine] = await db.insert(schema.messages).values([
    { accountId: accounts.work.id, folderId: messages.work.folderId, uid: 801, messageId: '<waiting-other>', threadId, fromAddress, to, date },
    { accountId: accounts.home.id, folderId: messages.home.folderId, uid: 801, messageId: '<waiting-mine>', threadId, fromAddress, to, date },
    { accountId: accounts.work.id, folderId: messages.work.folderId, uid: 802, messageId: '<waiting-other-reply>', threadId, inReplyTo: '<waiting-other>', fromAddress: to[0]!.address, date: new Date(date.getTime() + 3600_000) },
  ]).returning();
  const [reminder] = await db.insert(schema.followUps).values({ accountId: accounts.work.id, messageId: other!.messageId!, dueAt: date, status: 'due' }).returning();
  try {
    const result = await readJson(await bob.request('/api/v1/threads?view=waiting'));
    const thread = result.items.find((row: { threadId: string }) => row.threadId === threadId);
    assert.equal(thread.waiting.messageId, mine!.id);
    assert.equal(thread.waiting.followUp, null);
    assert.equal(thread.waiting.baselineHours, null);
  } finally {
    await db.delete(schema.followUps).where(eq(schema.followUps.id, reminder!.id));
    await db.delete(schema.messages).where(eq(schema.messages.threadId, threadId));
  }
});

test('发件人图标只复用当前用户自己的缓存', async (t) => {
  const original = globalThis.fetch;
  let upstream = 0;
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).startsWith('https://twenty-icons.com/')) {
      upstream++;
      return new Response('fixture', { headers: { 'content-type': 'image/png' } });
    }
    return original(input, init);
  });
  const icon = '/api/admin/icons/logo.example.test';
  for (const browser of [alice, bob, bob]) {
    const response = await browser.request(icon);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('vary'), 'Cookie');
    await response.arrayBuffer();
  }
  assert.equal(upstream, 2);
});

test('规则、标签、渠道、报告、助手、联系人和审计均属于当前用户', async () => {
  // 旧日志或曾持有管理权限时的记录，不能通过名称补全重新读到别人的资源。
  await env.db.insert(env.schema.auditLogs).values({ userId: env.users.bob.id, actor: `user:${env.users.bob.id}`, action: 'test.reference', target: `rule:${aRule}`, accountId: env.accounts.work.id, source: 'web' });
  const audits = await readJson(await bob.request('/api/admin/audit-logs?q=test.reference'));
  assert.equal(audits.items.length, 1);
  assert.equal(audits.items[0].targetLabel, null); assert.equal(audits.items[0].account, null);
  const adminAudits = await readJson(await alice.request('/api/admin/audit-logs?q=test.reference'));
  assert.equal(adminAudits.total, 0);
  const [request] = await env.db.insert(env.schema.aiRequests).values({
    userId: env.users.bob.id, purpose: 'search', provider: 'openai', model: 'fixture', error: 'private-mail-content', ok: false, durationMs: 1,
  }).returning();
  const usage = await readJson(await alice.request('/api/admin/ai/requests?model=fixture'));
  assert.equal(usage.items.find((item: {id: number}) => item.id === request!.id)?.error, null);
  for (const path of [`/api/v1/rules/${aRule}`, `/api/v1/reports/${aReport}`, `/api/admin/assistant/conversations/${aConversation}`, `/api/admin/channels/${aChannel}/deliveries`])
    await denied(await bob.request(path));
  await denied(await bob.request(`/api/admin/labels/${aLabel}`, write('PATCH', { color: 'green' })));
  await denied(await bob.request(`/api/admin/channels/${aChannel}`, write('PATCH', { name: 'stolen' })));
  for (const path of ['/api/v1/rules', '/api/v1/labels', '/api/v1/channels', '/api/v1/reports', '/api/admin/contacts', '/api/admin/ignored-senders', '/api/admin/assistant/conversations', '/api/admin/audit-logs', '/api/admin/notify/deliveries']) {
    const body = await readJson(await bob.request(path));
    assert.ok(!JSON.stringify(body).includes('Alice'), path);
    assert.ok(!JSON.stringify(body).includes('alice-only'), path);
  }
  const rule = { name: 'bad reference', conditions: [{ field: 'subject', op: 'contains', value: 'mail' }], actions: [{ type: 'notify', channelId: aChannel }] };
  assert.equal((await bob.request('/api/v1/rules', write('POST', rule))).status, 400);
  assert.equal((await bob.request('/api/v1/rules', write('POST', { ...rule, accountIds: [env.accounts.work.id] }))).status, 403);
  const labels = await keyRequest(`/api/v1/messages/${env.messages.home.id}/labels`, write('PUT', { add: [aLabel] }));
  await denied(labels);
});

test('越界标签、混合会话和规则排序整体拒绝，不执行部分操作', async () => {
  await denied(await bob.request(`/api/admin/labels/${aLabel}/rules`));
  const { db, schema: s, messages: { home, work } } = env;
  await denied(await bob.request('/api/v1/threads/batch', write('POST', { threadIds: [home.threadId, work.threadId], action: 'star' })));
  assert.equal((await db.query.messages.findFirst({ where: eq(s.messages.id, home.id) }))?.flagged, false);
  const [mine] = await db.insert(s.rules).values({ userId: env.users.bob.id, name: 'mine', position: 42 }).returning();
  await denied(await bob.request('/api/v1/rules/reorder', write('POST', { ids: [mine!.id, aRule] })));
  assert.equal((await db.query.rules.findFirst({ where: eq(s.rules.id, mine!.id) }))?.position, 42);
  await db.delete(s.rules).where(eq(s.rules.id, mine!.id));
});

test('API Key 与 OAuth 授权只能选择自己邮箱；MCP 的工具结果不泄露其他用户', async () => {
  await obtainTokens(env, { user: 'alice' });
  const [grant] = await readJson(await alice.request('/api/admin/mcp-authorizations'));
  await denied(await bob.request(`/api/admin/mcp-authorizations/${grant.id}`, { method: 'DELETE', headers: { 'x-damail': '1' } }));
  const [key] = await readJson(await alice.request('/api/admin/api-keys'));
  await denied(await bob.request(`/api/admin/api-keys/${key.id}/secret`));
  await denied(await bob.request(`/api/admin/api-keys/${key.id}/rotate`, write('POST')));
  await denied(await bob.request(`/api/admin/api-keys/${key.id}`, { method: 'DELETE', headers: { 'x-damail': '1' } }));
  assert.equal((await bob.request('/api/admin/api-keys', write('POST', { name: 'bad', accountIds: [env.accounts.work.id] }))).status, 400);
  assert.equal((await bob.request('/api/admin/ai/analysis', write('PUT', { enabled: true, accountIds: [env.accounts.work.id] }))).status, 400);
  for (const ids of [[env.accounts.work.id, env.accounts.home.id], [env.accounts.work.id], []]) {
    await env.db.update(env.schema.apiKeys).set({ accountIds: ids }).where(eq(env.schema.apiKeys.userId, env.users.bob.id));
    const rows = await readJson(await keyRequest('/api/v1/accounts'));
    assert.deepEqual(rows.map((a: any) => a.id), ids.includes(env.accounts.home.id) ? [env.accounts.home.id] : []);
  }
  await env.db.update(env.schema.apiKeys).set({ accountIds: null }).where(eq(env.schema.apiKeys.userId, env.users.bob.id));
  const flow = await startAuthorize(env, bob);
  const page = await bob.request(flow.location!); const html = await page.text();
  assert.ok(!html.includes(env.accounts.work.email));
  const res = await bob.post(`${flow.location}/confirm`, [['csrf', csrfOf(html)], ['scope', 'mail:read'], ['mailboxes', 'selected'], ['account', String(env.accounts.work.id)]]);
  assert.equal(res.status, 400);
  for (const name of ['list_rules', 'list_channels', 'list_reports']) {
    const result = await callTool(env, bobKey, name);
    assert.ok(!result.json.result?.isError, result.text);
    assert.ok(!result.text.includes('Alice'), name);
  }
  for (const token of [bobKey, bOauth]) {
    const accounts = await callTool(env, token, 'list_accounts');
    assert.ok(!accounts.text.includes(env.accounts.work.email));
    const message = await callTool(env, token, 'get_email', { id: env.messages.work.id });
    assert.equal(message.json.result?.isError, true);
    assert.ok(!message.text.includes('work-mail'));
    const draft = await callTool(env, token, 'create_draft', { account_id: env.accounts.work.id, to: ['test@example.com'], body: 'blocked' });
    assert.equal(draft.json.result?.isError, true);
  }
});

test('SSE 仅推送当前用户邮箱事件', async () => {
  const abort = new AbortController();
  const res = await keyRequest('/api/v1/events', { signal: abort.signal });
  const reader = res.body!.getReader();
  await reader.read();
  const { bus } = await import('../src/lib/events.js');
  bus.publish({ type: 'messages.updated', accountId: env.accounts.work.id, folderId: env.messages.work.folderId });
  bus.publish({ type: 'messages.updated', accountId: env.accounts.home.id, folderId: env.messages.home.folderId });
  const result = await reader.read();
  const text = new TextDecoder().decode(result.value);
  assert.ok(text.includes(`"accountId":${env.accounts.home.id}`));
  assert.ok(!text.includes(`"accountId":${env.accounts.work.id}`));
  abort.abort(); await reader.cancel().catch(() => {});
});

test('SSE 在 API Key 轮转后关闭已连接的旧流', async () => {
  const res = await keyRequest('/api/v1/events', { signal: AbortSignal.timeout(5000) });
  const reader = res.body!.getReader();
  try {
    await reader.read();
    const [key] = await readJson(await bob.request('/api/admin/api-keys'));
    bobKey = (await readJson(await bob.request(`/api/admin/api-keys/${key.id}/rotate`, write('POST')))).key;
    const { bus } = await import('../src/lib/events.js');
    bus.publish({ type: 'messages.updated', accountId: env.accounts.home.id, folderId: env.messages.home.folderId });
    assert.equal((await reader.read()).done, true);
  } finally {
    await reader.cancel().catch(() => {});
  }
});

test('后台通知按邮箱所有者投递，不能从错误的任务上下文串到他人的渠道', async () => {
  const bChannel = (await readJson(await bob.request('/api/admin/channels', write('POST', { name: 'Bob channel', type: 'webhook', config: { url: 'https://example.com/bob' }, events: ['message.received'] })))).id;
  const { withUser } = await import('../src/services/tenancy.js');
  const { emitEvent } = await import('../src/services/notify.js');
  await withUser(env.users.alice.id, () => emitEvent('message.received', { title: 'Bob event', body: 'private', data: { accountId: env.accounts.home.id } }));
  const rows = await env.db.query.jobs.findMany({ where: eq(env.schema.jobs.type, 'notify') });
  const jobs = rows.filter((j) => (j.payload.notice as any)?.title === 'Bob event');
  assert.equal(jobs.length, 1); assert.equal(jobs[0]!.payload.channelId, bChannel); assert.equal(jobs[0]!.payload.userId, env.users.bob.id);
});

test('后台处理仅使用所有者的规则和标签，相同 Message-ID 不跨用户复用分析', async () => {
  const { db, schema } = env;
  const { withUser } = await import('../src/services/tenancy.js');
  const aiMod = await import('../src/services/ai.js');
  const jobs = await import('../src/services/jobs.js');
  const bLabel = (await readJson(await bob.request('/api/admin/labels', write('POST', { i18n: { en: { name: 'Bob label', description: 'Bob only' } } })))).id;
  const bChannel = (await db.query.channels.findFirst({ where: eq(schema.channels.userId, env.users.bob.id) }))!;
  const bRule = (await readJson(await bob.request('/api/v1/rules', write('POST', { name: 'Bob rule', conditions: [{ field: 'subject', op: 'contains', value: 'mail' }], actions: [{ type: 'notify', channelId: bChannel.id }] })))).id;
  const observed: string[] = [];
  const replies: Record<string, unknown>[] = [];
  const fake = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      observed.push(body);
      res.setHeader('content-type', 'application/json');
      const content = replies.shift() ?? { category: 'work', priority: 'normal', summary: 'Bob analysis', needs_reply: true, verification_codes: [], amounts: [], due_date: null, tracking_numbers: [], action_items: [], labels: [`L${bLabel}`] };
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as AddressInfo).port;
  try {
    await withUser(env.users.alice.id, async () => {
      const settings = await aiMod.getAiSettings();
      await aiMod.saveAiSettings({ ...settings, enabled: true, channelId: 'test', model: 'fake', channels: [{ id: 'test', name: 'fake', provider: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test', models: ['fake'], modelsSyncedAt: null, prices: {}, priceRate: 1 }] });
    });
    await withUser(env.users.bob.id, () => aiMod.saveAnalysisSettings({ analysisEnabled: true, accountIds: null }));
    const shared = { messageId: '<shared@tenant.test>', subject: 'shared mail', fromAddress: 'same@tenant.test', textBody: 'hello', searchText: 'shared mail hello', date: new Date() };
    await db.update(schema.messages).set(shared).where(eq(schema.messages.id, env.messages.work.id));
    await db.update(schema.messages).set(shared).where(eq(schema.messages.id, env.messages.home.id));
    await db.insert(schema.messageInsights).values({ messageId: env.messages.work.id, category: 'work', priority: 'normal', summary: 'Alice private analysis', needsReply: true, extracted: { codes: [], amounts: [], dueDate: null, trackingNumbers: [], actionItems: [] }, model: 'fake' });
    await db.insert(schema.messageLabels).values({ messageId: env.messages.work.id, labelId: aLabel, source: 'ai' });
    // 不实际访问推送服务；仍执行真实的归属解析与持久化队列。
    jobs.registerJob('notify', async () => {});
    await jobs.startJobs();
    await jobs.enqueue('process_message', { messageId: env.messages.home.id, userId: env.users.alice.id });
    const deadline = Date.now() + 10000;
    let done = false;
    while (Date.now() < deadline) {
      const rows = await db.query.jobs.findMany({ where: eq(schema.jobs.type, 'process_message') });
      done = rows.some((j) => j.payload.messageId === env.messages.home.id && j.status === 'done');
      if (done) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(done);
    assert.equal(observed.length, 1);
    assert.ok(observed[0]!.includes('Bob label')); assert.ok(!observed[0]!.includes('Alice private'));
    const result = await db.query.messageInsights.findFirst({ where: eq(schema.messageInsights.messageId, env.messages.home.id) });
    assert.equal(result?.summary, 'Bob analysis');
    const labels = await db.query.messageLabels.findMany({ where: eq(schema.messageLabels.messageId, env.messages.home.id) });
    assert.deepEqual(labels.map((l) => l.labelId), [bLabel]);
    assert.equal((await db.query.rules.findFirst({ where: eq(schema.rules.id, aRule) }))!.matchCount, 0);
    assert.equal((await db.query.rules.findFirst({ where: eq(schema.rules.id, bRule) }))!.matchCount, 1);
    const usage = await db.query.aiRequests.findMany();
    assert.ok(usage.some((u) => u.userId === env.users.bob.id));
    const thread = await readJson(await bob.request(`/api/v1/threads/${env.messages.home.threadId}`));
    assert.deepEqual(thread.messages.map((m: { id: number }) => m.id), [env.messages.home.id]);
    assert.deepEqual(thread.copyThreadIds, []);
    const dismissed = await readJson(await bob.request('/api/v1/messages/batch', write('POST', { ids: [env.messages.home.id], action: 'dismiss_needs_reply' })));
    assert.deepEqual(dismissed.ids, [env.messages.home.id]);
    assert.equal((await db.query.messageInsights.findFirst({ where: eq(schema.messageInsights.messageId, env.messages.work.id) }))?.replyDismissedAt, null);

    replies.push({ intent: 'shared mail', keywords: [['shared']] }, {
      results: [{ id: env.messages.work.id, reason: 'outside scope' }, { id: env.messages.home.id, reason: 'matching mail' }],
    });
    const search = await readJson(await bob.request('/api/v1/search/semantic', write('POST', { q: 'shared mail' })));
    assert.deepEqual(search.items.map((m: { id: number }) => m.id), [env.messages.home.id]);
    assert.ok(observed[1]!.includes(env.accounts.home.email));
    assert.ok(!observed[1]!.includes(env.accounts.work.email));
    assert.ok(!observed[2]!.includes('Alice private analysis'));
  } finally {
    jobs.stopJobs();
    await new Promise<void>((r) => fake.close(() => r()));
  }
});

test('创建成员、变更角色与增删邮箱后立即刷新访问范围', async () => {
  const member = await readJson(await alice.request('/api/admin/users', write('POST', { username: 'charlie', password: PASSWORD })));
  assert.equal(member.role, 'member'); assert.equal(member.disabled, false); assert.equal(member.accountCount, 0);
  assert.equal(member.passwordHash, undefined);
  const browser = new Browser(env.base);
  await readJson(await browser.request('/api/auth/login', write('POST', { username: 'charlie', password: PASSWORD })));
  assert.equal((await readJson(await browser.request('/api/auth/status'))).mustChangePassword, true);
  const restricted = await browser.request('/api/v1/accounts');
  assert.equal(restricted.status, 403);
  assert.deepEqual(await restricted.json(), { error: 'password_change_required' });
  await readJson(await browser.request('/api/auth/account', write('PUT', { currentPassword: PASSWORD, newPassword: 'charlie-new-password' })));
  assert.deepEqual(await readJson(await browser.request('/api/v1/accounts')), []);
  const mailbox = await readJson(await browser.request('/api/admin/accounts', write('POST', {
    name: 'Charlie', email: 'charlie@example.com', imapHost: 'localhost', imapPort: 993,
    imapSecure: true, username: 'charlie', secret: PASSWORD, enabled: false,
  })));
  assert.equal(mailbox.userId, member.id);
  assert.deepEqual((await readJson(await browser.request('/api/v1/accounts'))).map((a: any) => a.id), [mailbox.id]);
  await denied(await bob.request(`/api/admin/accounts/${mailbox.id}`, write('PATCH', { name: 'blocked' })));
  await denied(await alice.request(`/api/admin/accounts/${mailbox.id}`, write('DELETE')));
  await readJson(await alice.request(`/api/admin/users/${member.id}`, write('PATCH', { role: 'admin' })));
  assert.equal((await browser.request('/api/admin/users')).status, 200);
  const selfEdit = await browser.request(`/api/admin/users/${member.id}`, write('PATCH', { role: 'member' }));
  assert.equal(selfEdit.status, 409);
  assert.deepEqual(await selfEdit.json(), { error: 'cannot_modify_self' });
  await readJson(await alice.request(`/api/admin/users/${member.id}`, write('PATCH', { role: 'member' })));
  assert.equal((await browser.request('/api/admin/users')).status, 403);
  await readJson(await browser.request(`/api/admin/accounts/${mailbox.id}`, write('DELETE')));
  assert.deepEqual(await readJson(await browser.request('/api/v1/accounts')), []);
  await readJson(await alice.request(`/api/admin/users/${member.id}`, write('DELETE')));
  assert.equal((await browser.request('/api/v1/accounts')).status, 401);
});

test('禁用同时拒绝登录、旧会话、API Key 和 OAuth；密码仅由本人修改', async () => {
  await readJson(await alice.request(`/api/admin/users/${env.users.bob.id}`, write('PATCH', { disabled: true })));
  assert.equal((await bob.request('/api/v1/accounts')).status, 401);
  assert.equal((await keyRequest('/api/v1/accounts')).status, 401);
  assert.equal((await callTool(env, bOauth, 'list_accounts')).status, 401);
  const refresh = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: bRefresh, client_id: STATIC_CLIENT });
  assert.equal(refresh.status, 400);
  assert.equal(refresh.body.error, 'invalid_grant');
  assert.equal((await new Browser(env.base).request('/api/auth/login', write('POST', { username: 'bob', password: PASSWORD }))).status, 401);
  await readJson(await alice.request(`/api/admin/users/${env.users.bob.id}`, write('PATCH', { disabled: false })));
  assert.equal((await keyRequest('/api/v1/accounts')).status, 200);
  assert.equal((await bob.request('/api/v1/accounts')).status, 401);
  await readJson(await bob.request('/api/auth/login', write('POST', { username: 'bob', password: PASSWORD })));
  assert.equal((await alice.request(`/api/admin/users/${env.users.bob.id}`, write('PATCH', { password: 'replacement-password' }))).status, 400);
  const otherDevice = new Browser(env.base);
  await readJson(await otherDevice.request('/api/auth/login', write('POST', { username: 'bob', password: PASSWORD })));
  await readJson(await bob.request('/api/auth/account', write('PUT', { currentPassword: PASSWORD, newPassword: 'replacement-password' })));
  assert.equal((await otherDevice.request('/api/v1/accounts')).status, 401);
});

test('删除用户级联清理个人数据、停掉同步 worker 并撤销凭证', async (t) => {
  const draft = await readJson(await keyRequest('/api/v1/drafts', write('POST', { accountId: env.accounts.home.id, to: ['test@example.com'], body: 'private' })));
  const upload = new FormData(); upload.set('file', new Blob(['private attachment']), 'private.txt');
  const attached = await readJson(await keyRequest(`/api/v1/drafts/${draft.id}/attachments`, { method: 'POST', body: upload }));
  const { config } = await import('../src/config.js');
  const { syncEngine } = await import('../src/sync/engine.js');
  const { AccountWorker } = await import('../src/sync/account-worker.js');
  let markStarted!: (id: number) => void;
  const started = new Promise<number>((resolve) => { markStarted = resolve; });
  t.mock.method(AccountWorker.prototype, 'start', function (this: InstanceType<typeof AccountWorker>) { markStarted(this.accountId); });
  const stop = t.mock.method(AccountWorker.prototype, 'stop', async () => {});
  const file = path.join(config.uploadDir, attached.attachments[0].path);
  assert.ok(existsSync(file));
  config.syncEnabled = true;
  try {
    await env.db.update(env.schema.accounts).set({ enabled: true }).where(eq(env.schema.accounts.id, env.accounts.home.id));
    syncEngine.startAccount(env.accounts.home.id);
    assert.equal(await started, env.accounts.home.id);
    await readJson(await alice.request(`/api/admin/users/${env.users.bob.id}`, write('DELETE', { deleteAccounts: true })));
    assert.equal(stop.mock.callCount(), 1);
  } finally {
    await syncEngine.stopAll();
    config.syncEnabled = false;
  }
  assert.equal((await keyRequest('/api/v1/accounts')).status, 401);
  assert.equal(await env.db.$count(env.schema.accounts, eq(env.schema.accounts.userId, env.users.bob.id)), 0);
  assert.equal(await env.db.$count(env.schema.messages, eq(env.schema.messages.accountId, env.accounts.home.id)), 0);
  assert.equal(await env.db.$count(env.schema.channels, eq(env.schema.channels.userId, env.users.bob.id)), 0);
  assert.equal(await env.db.$count(env.schema.drafts, eq(env.schema.drafts.id, draft.id)), 0);
  assert.equal(await env.db.$count(env.schema.auditLogs, eq(env.schema.auditLogs.userId, env.users.bob.id)), 0);
  const usage = await env.db.query.aiRequests.findFirst({ where: eq(env.schema.aiRequests.model, 'fixture') });
  assert.equal(usage?.userId, null);
  assert.equal(usage?.error, null);
  assert.ok(!existsSync(file));
  assert.equal(await (await import('../src/oauth/resource.js')).resolveOAuthToken(bOauth), null);
  assert.equal(await new (await import('../src/oauth/adapter.js')).PgAdapter('AccessToken').find(bOauth), undefined);
  assert.equal((await readJson(await alice.request('/api/auth/status'))).multiUser, false);
});
