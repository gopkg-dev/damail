import assert from 'node:assert/strict';
import { test } from 'node:test';
import { and, eq } from 'drizzle-orm';
import { Browser, PASSWORD, setup } from './helpers.js';

test('旧版排序仅取本人邮箱，保存后优先个人设置，过户追加且保留默认发件人', async () => {
  const env = await setup();
  const { db, schema: s, users: { alice, bob }, accounts: { work, home } } = env;
  const headers = { 'x-damail': '1', 'content-type': 'application/json' };
  const write = async (browser: Browser, path: string, method: string, body: object) => {
    const res = await browser.request(path, { method, headers, body: JSON.stringify(body) });
    assert.ok(res.ok, await res.text());
  };
  const login = async (username: string) => {
    const browser = new Browser(env.base);
    await write(browser, '/api/auth/login', 'POST', { username, password: PASSWORD });
    return browser;
  };
  const personal = (id: number) => db.query.userSettings.findFirst({
    where: and(eq(s.userSettings.userId, id), eq(s.userSettings.key, 'account-order')),
  });
  const check = async (browser: Browser, ids: number[], sender: number) => {
    const res = await browser.request('/api/v1/accounts');
    const rows = await res.json() as { id: number; defaultSender?: boolean }[];
    assert.deepEqual(rows.map(a => a.id), ids);
    assert.deepEqual(rows.filter(a => a.defaultSender).map(a => a.id), [sender]);
  };
  try {
    await db.insert(s.users).values({ username: 'operator', role: 'admin', passwordHash: alice.passwordHash });
    const [first, second] = await db.insert(s.accounts).values(['first', 'second'].map(name => ({
      userId: bob.id, name, email: name + '@example.com', username: name, imapHost: 'example.com', secretEnc: 'x', enabled: false,
    }))).returning();
    await db.insert(s.settings).values([
      { key: `account-order:${alice.id}`, value: { ids: [first!.id, home.id, home.id, 99999, work.id] } },
      { key: `account-order:${bob.id}`, value: { ids: [work.id, second!.id] } },
    ]);
    const source = await login('alice');
    const recipient = await login('bob');
    const operator = await login('operator');
    await check(source, [home.id, work.id], work.id);
    assert.equal(await personal(alice.id), undefined);
    await write(source, '/api/admin/accounts/order', 'PUT', { ids: [work.id, home.id] });
    await check(source, [work.id, home.id], work.id);
    assert.deepEqual((await personal(alice.id))?.value.ids, [work.id, home.id]);
    await check(recipient, [second!.id, first!.id], first!.id);
    await write(operator, `/api/admin/users/${alice.id}`, 'PATCH', { disabled: true });
    await write(operator, `/api/admin/accounts/${work.id}/transfer`, 'POST', { toUserId: bob.id });
    assert.deepEqual((await personal(alice.id))?.value.ids, [home.id]);
    await check(recipient, [second!.id, first!.id, work.id], first!.id);
    const reordered = [work.id, first!.id, second!.id];
    await write(recipient, '/api/admin/accounts/order', 'PUT', { ids: reordered });
    await check(recipient, reordered, first!.id);
    await write(operator, `/api/admin/users/${alice.id}`, 'DELETE', { transferAccountsTo: bob.id });
    await check(recipient, [...reordered, home.id], first!.id);
  } finally {
    await env.close();
  }
});
