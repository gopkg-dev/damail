import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let browser: Browser;
const write = (method: string, body?: unknown) => ({
  method, headers: { 'x-damail': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
before(async () => {
  env = await setup();
  browser = new Browser(env.base);
  assert.equal((await browser.request('/api/auth/login', write('POST', { username: 'alice', password: PASSWORD }))).status, 200);
});
after(async () => { await env?.close(); });

test('停止同步期间发生过户，回溯和删除不能重置进度或删除原文', async (t) => {
  const { syncEngine } = await import('../src/sync/engine.js');
  const { config } = await import('../src/config.js');
  const { db, schema: s, accounts: { work }, users: { alice, bob } } = env;
  const dir = path.join(config.rawDir, String(work.id));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'sample.eml');
  await writeFile(file, 'mail');
  await db.update(s.folders).set({ lastUid: 42 }).where(eq(s.folders.accountId, work.id));
  t.mock.method(syncEngine, 'stopAccount', async () => {
    await db.update(s.accounts).set({ userId: bob.id }).where(eq(s.accounts.id, work.id));
  });
  for (const init of [write('PATCH', { syncSinceDays: 0 }), write('DELETE')]) {
    assert.equal((await browser.request(`/api/admin/accounts/${work.id}`, init)).status, 404);
    assert.equal((await db.query.folders.findFirst({ where: eq(s.folders.accountId, work.id) }))?.lastUid, 42);
    assert.equal(await readFile(file, 'utf8'), 'mail');
    await db.update(s.accounts).set({ userId: alice.id }).where(eq(s.accounts.id, work.id));
  }
});

test('草稿已读出但最终写入等待邮箱锁，过户提交后拒绝入队', async () => {
  const { db, schema: s, accounts: { work }, drafts: { web } } = env;
  let pending!: Promise<Response>;
  await db.transaction(async (tx) => {
    await tx.update(s.accounts).set({ userId: env.users.bob.id }).where(eq(s.accounts.id, work.id));
    pending = browser.request(`/api/v1/drafts/${web.id}/send`, write('POST', { delaySec: 60 }));
    const signal = AbortSignal.timeout(5000);
    while (!(await tx.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount) {
      await delay(10, undefined, { signal });
    }
  });
  assert.equal((await pending).status, 404);
  assert.equal((await db.query.drafts.findFirst({ where: eq(s.drafts.id, web.id) }))?.status, 'draft');
});

test('读取自动分析过滤历史失效范围，删除最后一个指定邮箱后持久关闭', async () => {
  const { db, schema: s, accounts: { work, home } } = env;
  await db.insert(s.userSettings).values({ userId: env.users.alice.id, key: 'ai', value: { analysisEnabled: true, accountIds: [work.id, home.id], translateLanguage: 'en' } });
  const get = async () => (await browser.request('/api/admin/ai/analysis')).json();
  assert.deepEqual((await get()).accountIds, [home.id]);
  assert.equal((await browser.request(`/api/admin/accounts/${home.id}`, write('DELETE'))).status, 200);
  assert.deepEqual((await get()).accountIds, []);
  assert.deepEqual((await db.query.userSettings.findFirst({ where: eq(s.userSettings.key, 'ai') }))?.value,
    { analysisEnabled: false, accountIds: [], translateLanguage: 'en' });
});
