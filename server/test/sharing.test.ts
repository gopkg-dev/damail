import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { Browser, callTool, obtainTokens, PASSWORD, setup, type Env } from './helpers.js';

let env: Env, alice: Browser, bob: Browser;
let work: number, home: number, message: number, support: number;
const request = (b: Browser, path: string, method = 'GET', body?: unknown) => b.request('/api/' + path, {
  method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body),
});
async function json(res: Promise<Response>) {
  const r = await res;
  const text = await r.text();
  assert.ok(r.ok, `${r.status} ${text}`);
  return JSON.parse(text);
}
const grant = (scopes: string[], id = work) => json(request(alice, `sharing/accounts/${id}/grants`, 'PUT', { username: 'bob', scopes }));
const revoke = (id = work) => json(request(alice, `sharing/accounts/${id}/grants/${env.users.bob.id}`, 'DELETE'));
const key = async (accountIds: number[] | null, scopes = ['read']) =>
  (await json(request(bob, 'admin/api-keys', 'POST', { name: 'team', scopes, accountIds }))).key;
const viaKey = (token: string, path: string, data?: unknown) => fetch(`${env.base}/api/v1/${path}`, {
  method: data ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(data),
});
before(async () => {
  env = await setup();
  work = env.accounts.work.id;
  home = env.accounts.home.id;
  message = env.messages.work.id;
  alice = new Browser(env.base);
  bob = new Browser(env.base);
  for (const [b, username] of [[alice, 'alice'], [bob, 'bob']] as const) {
    await json(request(b, 'auth/login', 'POST', { username, password: PASSWORD }));
  }
  const a = await json(request(bob, 'admin/accounts', 'POST', {
    teamMailbox: true, name: 'Support', email: 'team@example.org', username: 'team',
    imapHost: '127.0.0.1', imapPort: 993, imapSecure: true, secret: 'test-only', enabled: false,
  }));
  support = a.id;
  assert.equal(a.teamMailbox, true);
});
after(async () => env?.close());

test('只有持有人能委派。公共邮箱默认不可见，管理员不能给自己授权', async () => {
  assert.equal((await request(alice, `sharing/accounts/${support}/grants`, 'PUT', { username: 'alice', scopes: ['read'] })).status, 404);
  assert.equal((await request(alice, `sharing/accounts/${support}/grants`)).status, 404);
  assert.equal((await request(alice, `sharing/accounts/${work}/grants`, 'PUT', { username: 'alice', scopes: ['read'] })).status, 404);
  assert.equal((await request(alice, `sharing/accounts/${work}/grants`, 'PUT', { username: 'bob', scopes: ['send'] })).status, 400);
  assert.equal((await request(bob, `v1/messages/${message}`)).status, 404);
});

test('只读委派可查看邮件、会话，不能修改、认领、读取私有草稿或配置', async () => {
  await grant(['read']);
  const list = await json(request(bob, 'v1/accounts'));
  assert.deepEqual(list.find((a: { id: number }) => a.id === work).permissions, ['read']);
  assert.equal(JSON.stringify(list).includes('secretEnc'), false);
  assert.equal((await json(request(bob, 'admin/accounts'))).length, 1);
  assert.equal((await json(request(bob, `v1/messages/${message}`))).subject, 'work-mail');
  assert.match(JSON.stringify(await json(request(bob, `v1/threads?account=${work}`))), /work-mail/);
  assert.equal((await request(bob, `v1/messages/${env.messages.home.id}`)).status, 404);
  assert.equal((await request(bob, `v1/drafts/${env.drafts.web.id}`)).status, 404);
  assert.equal((await request(bob, 'v1/drafts', 'POST', { accountId: work })).status, 404);
  assert.equal((await request(bob, 'v1/messages/batch', 'POST', { ids: [message], action: 'dismiss_needs_reply' })).status, 404);
  assert.equal((await request(bob, `sharing/messages/${message}/claim`, 'PUT')).status, 404);
  assert.equal((await request(bob, `admin/accounts/${work}`, 'PATCH', { enabled: true })).status, 404);
});

test('跨邮箱只读集成、写权限交集和撤销后重授都不扩大旧凭证', async () => {
  await grant(['read']);
  await grant(['read'], home);
  const all = await key(null);
  const selected = await key([work, home], ['read', 'organize', 'draft', 'send']);
  const read = await key([work]);
  const oauth = await obtainTokens(env, { user: 'bob', mailboxes: [work] });
  assert.equal((await viaKey(all, `messages/${message}`)).status, 404);
  assert.equal((await json(viaKey(selected, 'accounts'))).length, 2);
  assert.equal((await viaKey(selected, 'drafts', { accountId: work })).status, 404);
  assert.equal((await viaKey(selected, 'messages/batch', { ids: [message], action: 'dismiss_needs_reply' })).status, 404);
  assert.match((await callTool(env, oauth.access_token, 'list_accounts')).text, /work@local.test/);
  assert.doesNotMatch((await callTool(env, oauth.access_token, 'list_accounts')).text, /home@local.test/);
  await grant(['read', 'organize']);
  assert.equal((await viaKey(read, 'messages/batch', { ids: [message], action: 'dismiss_needs_reply' })).status, 403);
  assert.equal((await viaKey(selected, 'messages/batch', { ids: [message], action: 'dismiss_needs_reply' })).status, 200);
  await revoke();
  await grant(['read']);
  assert.equal((await viaKey(selected, `messages/${message}`)).status, 404);
  assert.equal((await viaKey(selected, `messages/${env.messages.home.id}`)).status, 200);
  assert.equal((await viaKey(read, 'accounts')).status, 401);
  assert.equal((await callTool(env, oauth.access_token, 'list_accounts')).status, 401);
  await revoke(home);
});

test('认领互斥，改为只读后释放，双方均有安全通知和审计', async () => {
  await grant(['read', 'draft']);
  const path = `sharing/messages/${message}/claim`;
  await json(request(bob, path, 'PUT'));
  assert.equal((await request(alice, path, 'PUT')).status, 409);
  assert.equal((await json(request(alice, `v1/messages/${message}`))).claim.username, 'bob');
  await grant(['read']);
  assert.equal((await json(request(alice, `v1/messages/${message}`))).claim, null);
  await revoke();
  for (const b of [alice, bob]) {
    const changes = await json(request(b, 'auth/security-events'));
    assert.match(JSON.stringify(changes), /grant_added/);
    assert.equal(changes.items[0].event, 'grant_removed');
    assert.equal(changes.items[0].actor, 'alice');
  }
  assert.ok(await env.db.$count(env.schema.auditLogs, eq(env.schema.auditLogs.action, 'account.grant_changed')));
});

test('审阅按版本生效，不能修改他人内容、偷看未提交草稿或越权发信', async () => {
  await grant(['read', 'draft']);
  const id = env.drafts.web.id;
  const path = `v1/drafts/${id}`;
  assert.equal((await request(bob, path)).status, 404);
  const pending = await json(request(alice, path + '/submit', 'POST', {}));
  assert.equal((await json(request(bob, path))).status, 'pending');
  const { resolveScope } = await import('../src/services/tenancy.js');
  const { getDraft } = await import('../src/services/drafts.js');
  const stale = { kind: 'session' as const, userId: env.users.bob.id, scopes: ['read', 'draft'], scope: await resolveScope(env.users.bob.id) };
  await grant(['read']);
  assert.equal(await getDraft(stale, id), null);
  await grant(['read', 'draft']);
  assert.equal((await request(bob, path, 'PATCH', { subject: 'change' })).status, 404);
  assert.equal((await request(bob, path + '/send', 'POST', { revision: pending.revision })).status, 404);
  const reviewed = await json(request(bob, path + '/review', 'POST', { revision: pending.revision }));
  assert.equal(reviewed.reviewedBy, env.users.bob.id);
  const changed = await json(request(alice, path, 'PATCH', { body: 'new version' }));
  assert.notEqual(changed.revision, reviewed.reviewedRevision);
  assert.equal((await request(bob, path + '/review', 'POST', { revision: pending.revision })).status, 409);
  await json(request(bob, path + '/reject', 'POST', {}));
  const d = await json(request(bob, 'v1/drafts', 'POST', { accountId: work, to: 'friend@example.org', subject: 'Review' }));
  assert.equal((await request(bob, `v1/drafts/${d.id}/send`, 'POST', {})).status, 404);
  await grant(['read', 'draft', 'send']);
  const queued = await json(request(bob, `v1/drafts/${d.id}/send`, 'POST', {}));
  assert.equal(queued.status, 'queued');
  await revoke();
  assert.equal((await json(request(alice, `v1/drafts/${d.id}`))).status, 'draft');
  assert.equal((await request(bob, `v1/drafts/${d.id}`)).status, 404);
});

test('合规审计默认关闭，只记成功投递元数据，仅管理员可见', async () => {
  const { recordOutbound } = await import('../src/services/outbound-audit.js');
  const path = 'sharing/outbound';
  const sent = { ...env.drafts.web, status: 'sent', sentAt: new Date(), body: 'private', bcc: [{ address: 'bcc@example.org' }] };
  const record = () => env.db.transaction(tx => recordOutbound(tx, sent, 'alias@example.org'));
  await record();
  assert.equal(await env.db.$count(env.schema.outboundAudit), 0);
  assert.equal((await request(bob, path, 'PUT', { enabled: true })).status, 403);
  await json(request(alice, path, 'PUT', { enabled: true }));
  assert.equal((await json(request(bob, path))).enabled, true);
  await env.db.transaction(tx => recordOutbound(tx, env.drafts.web, 'work@local.test'));
  await record();
  assert.equal((await request(bob, path + '/records')).status, 403);
  const data = await json(request(alice, path + '/records'));
  assert.equal(data.items.length, 1);
  assert.deepEqual(Object.keys(data.items[0]).sort(), ['id', 'recipients', 'sender', 'sentAt', 'subject']);
  assert.deepEqual(data.items[0].recipients, ['friend@example.com', 'bcc@example.org']);
  await json(request(alice, path, 'PUT', { enabled: false }));
  assert.equal((await request(alice, path + '/records')).status, 404);
});

test('委派审批走发件队列，SMTP 成功的邮件才写入外发审计', async t => {
  const { default: mailer } = await import('nodemailer');
  const { encryptSecret } = await import('../src/lib/crypto.js');
  const { startOutbox, stopOutbox } = await import('../src/services/send.js');
  const { bus } = await import('../src/lib/events.js');
  const subjects = ['shared-ok', 'shared-fail'];
  const delivered: string[] = [];
  t.mock.method(mailer, 'createTransport', () => ({
    close() {},
    async sendMail(mail: { subject: string }) {
      if (mail.subject === 'shared-fail') throw new Error('test SMTP rejection');
      delivered.push(mail.subject);
    },
  }));
  await env.db.update(env.schema.accounts).set({ secretEnc: encryptSecret('test-only') }).where(eq(env.schema.accounts.id, work));
  await grant(['read', 'draft', 'send']);
  await json(request(alice, 'sharing/outbound', 'PUT', { enabled: true }));
  const results = new Map<number, string>();
  for (const subject of subjects) {
    const d = await json(request(alice, 'v1/drafts', 'POST', { accountId: work, to: 'dest@example.org', subject, body: 'private' }));
    const path = `v1/drafts/${d.id}`;
    const { revision } = await json(request(alice, path + '/submit', 'POST', {}));
    await json(request(bob, path + '/review', 'POST', { revision }));
    const queued = await json(request(bob, path + '/send', 'POST', { revision, delaySec: 0 }));
    assert.equal(queued.delegatedSenderId, env.users.bob.id);
    results.set(d.id, 'queued');
  }
  await startOutbox();
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { unsubscribe(); reject(new Error('outbox timeout')); }, 10_000);
      const unsubscribe = bus.subscribe(event => {
        if (event.type !== 'drafts.updated' || !results.has(event.draftId)) return;
        results.set(event.draftId, event.status);
        if ([...results.values()].every(s => s === 'sent' || s === 'failed')) {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        }
      });
    });
    assert.deepEqual([...results.values()], ['sent', 'failed']);
    assert.deepEqual(delivered, ['shared-ok']);
    const { items } = await json(request(alice, 'sharing/outbound/records'));
    assert.deepEqual(items.filter((row: { subject: string }) => subjects.includes(row.subject)).map((row: { subject: string }) => row.subject), ['shared-ok']);
    assert.equal(items[0].sender, 'work@local.test');
    assert.equal(JSON.stringify(items).includes('private'), false);
  } finally {
    stopOutbox();
    await json(request(alice, 'sharing/outbound', 'PUT', { enabled: false }));
    await revoke();
  }
});

test('共享邮箱的个人标签只影响本人的列表、搜索和统计，后台范围仍归持有人', async () => {
  await grant(['read', 'organize']);
  const { withUser, tenantScope } = await import('../src/services/tenancy.js');
  await withUser(env.users.bob.id, async () => assert.ok(!tenantScope().accountIds?.includes(work)));
  const label = await json(request(bob, 'admin/labels', 'POST', { i18n: { en: { name: 'BobOnly', description: 'personal' } } }));
  const path = `v1/messages/${message}`;
  await json(request(bob, path + '/labels', 'PUT', { add: [label.id] }));
  assert.equal((await json(request(bob, path))).labels[0].id, label.id);
  assert.deepEqual((await json(request(alice, path))).labels, []);
  for (const b of [bob, alice]) {
    const expected = b === bob ? 1 : 0;
    const list = await json(request(b, 'v1/threads?q=label:BobOnly'));
    assert.equal(list.items.length, expected);
    assert.equal((await json(request(b, 'v1/stats'))).labels[label.id]?.total ?? 0, expected);
  }
  const { resolveScope, withTenant } = await import('../src/services/tenancy.js');
  const { getMessage } = await import('../src/services/mail.js');
  const { listLabels } = await import('../src/services/labels.js');
  const stale = await resolveScope(env.users.bob.id);
  await revoke();
  await withTenant(stale, async () => {
    assert.equal(await getMessage(stale, message), null);
    assert.equal((await listLabels(stale)).find(l => l.id === label.id)?.total, 0);
  });
});

test('委派实时流仅投递允许的邮件事件，撤销后中止现有连接', async () => {
  await grant(['read']);
  const res = await bob.request('/api/v1/events', { signal: AbortSignal.timeout(5000) });
  const reader = res.body!.getReader();
  try {
    assert.match(new TextDecoder().decode((await reader.read()).value), /ready/);
    const { bus } = await import('../src/lib/events.js');
    bus.publish({ type: 'drafts.updated', accountId: work, draftId: env.drafts.key.id, status: 'draft' });
    bus.publish({ type: 'messages.updated', accountId: work, folderId: env.messages.work.folderId });
    const event = new TextDecoder().decode((await reader.read()).value);
    assert.match(event, /messages.updated/);
    assert.doesNotMatch(event, /drafts.updated/);
    await revoke();
    const closed = await reader.read().then(r => r.done, e => e.name !== 'TimeoutError');
    assert.ok(closed);
  } finally {
    await reader.cancel().catch(() => {});
  }
});

test('停用、重启和过户后清理双向委派、认领和指定密钥的旧权限', async () => {
  await grant(['read', 'draft']);
  await json(request(bob, `sharing/accounts/${support}/grants`, 'PUT', { username: 'alice', scopes: ['read'] }));
  await json(request(bob, `sharing/messages/${message}/claim`, 'PUT'));
  const token = await key([work]);
  const user = `admin/users/${env.users.bob.id}`;
  await json(request(alice, user, 'PATCH', { disabled: true }));
  assert.equal(await env.db.$count(env.schema.accountGrants), 0);
  assert.equal(await env.db.$count(env.schema.replyClaims), 0);
  await json(request(alice, `admin/accounts/${support}/transfer`, 'POST', { toUserId: env.users.alice.id }));
  await json(request(alice, user, 'PATCH', { disabled: false }));
  await json(request(bob, 'auth/login', 'POST', { username: 'bob', password: PASSWORD }));
  assert.equal((await viaKey(token, 'accounts')).status, 401);
  assert.deepEqual(await json(request(bob, 'v1/accounts')), []);
});
