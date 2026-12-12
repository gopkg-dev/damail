import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { Browser, PASSWORD, setup } from './helpers.js';

test('CLI 救援立即吊销 HTTP 会话和 SSE，并与网页恢复共用邮箱同步逻辑', async () => {
  const fixture = await setup();
  const { db, schema, users } = fixture;
  const crypto = await import('../src/lib/crypto.js');
  let connections = 0;
  const imap = createServer((socket) => { connections++; socket.end(); });
  const abort = new AbortController();
  imap.listen(0, '127.0.0.1');
  await once(imap, 'listening');
  const address = imap.address();
  assert.ok(address && typeof address === 'object');

  // 可直接传入 dist/index.js，用同一套断言验收生产包。
  const entry = process.argv[2] ? [process.argv[2]] : ['--import', 'tsx', 'src/index.ts'];
  const env = { ...process.env, HOST: '127.0.0.1', PORT: '0', SYNC_ENABLED: 'true', UPDATE_CHECK: 'false', MCP_OAUTH_ENABLED: 'false' };
  const http = spawn(process.execPath, entry, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(http, 'exit');
  let output = '';
  http.stdout.on('data', (data) => { output += String(data); });
  http.stderr.on('data', (data) => { output += String(data); });
  const write = (method: string, body: unknown) => ({
    method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body),
  });
  try {
    const startup = AbortSignal.timeout(15_000);
    let port: string | undefined;
    while (!(port = /\[http\] DaMail 已启动: http:\/\/localhost:(\d+)/.exec(output)?.[1])) {
      assert.equal(http.exitCode, null, output);
      await delay(20, undefined, { signal: startup });
    }
    const base = `http://127.0.0.1:${port}`;
    const owner = new Browser(base);
    const admin = new Browser(base);
    for (const [browser, username] of [[owner, 'bob'], [admin, 'alice']] as const) {
      assert.equal((await browser.request('/api/auth/login', write('POST', { username, password: PASSWORD }))).status, 200);
    }
    const key = crypto.generateApiKey();
    await db.insert(schema.apiKeys).values({ userId: users.bob.id, name: 'SSE test', prefix: key.slice(0, 8), keyHash: crypto.sha256(key), scopes: ['read'] });
    const keyHeaders = { authorization: `Bearer ${key}` };
    assert.equal((await owner.request('/api/v1/accounts')).status, 200);
    const streams = await Promise.all([
      owner.request('/api/v1/events', { signal: abort.signal }),
      fetch(`${base}/api/v1/events`, { signal: abort.signal, headers: keyHeaders }),
    ]);
    const readers = streams.map((stream) => {
      assert.equal(stream.status, 200);
      return stream.body!.getReader();
    });
    for (const reader of readers) assert.match(Buffer.from((await reader.read()).value!).toString(), /event: ready/);

    // 仅修改测试库，让停用用户保留事先打开的流，验证由独立 CLI 真正关闭流。
    await db.update(schema.users).set({ disabledAt: new Date() }).where(eq(schema.users.id, users.bob.id));
    await db.insert(schema.accounts).values({
      userId: users.bob.id, name: 'Recovered mailbox', email: 'recover@local.test', username: 'recover',
      imapHost: '127.0.0.1', imapPort: address.port, imapSecure: false, secretEnc: crypto.encryptSecret('local-fixture'),
    });
    assert.equal(connections, 0);

    const before = performance.now();
    const { stdout } = await promisify(execFile)(process.execPath, [...entry, 'admin', 'recover', 'bob'], { env, timeout: 15_000 });
    assert.equal(stdout.split('\n').filter((line) => /^[a-f0-9]{64}$/.test(line)).length, 1);
    assert.equal((await owner.request('/api/v1/accounts')).status, 401);
    assert.equal((await fetch(`${base}/api/v1/accounts`, { headers: keyHeaders })).status, 401);
    const deadline = AbortSignal.timeout(4000);
    const closed = await Promise.race([
      Promise.all(readers.map((reader) => reader.read())),
      once(deadline, 'abort').then(() => { throw new Error(`CLI 救援后 SSE 未及时关闭，IMAP 连接数 ${connections}\n${output}`); }),
    ]);
    assert.ok(closed.every((result) => result.done));
    while (!connections) await delay(10, undefined, { signal: deadline });
    console.log(`[test] 独立 CLI 救援后 SSE 关闭，邮箱 worker 已连接，耗时 ${Math.round(performance.now() - before)} ms（含 CLI 执行）`);

    const route = `/api/admin/users/${users.bob.id}`;
    assert.equal((await admin.request(route, write('PATCH', { disabled: true }))).status, 200);
    const previous = connections;
    assert.equal((await admin.request(route, write('PATCH', { disabled: false }))).status, 200);
    const enableDeadline = AbortSignal.timeout(4000);
    while (connections <= previous) await delay(10, undefined, { signal: enableDeadline });

    // 测试进程和 HTTP 子进程各自持有缓存，靠真实 LISTEN/NOTIFY 同步归属。
    const { listenForMemberEvents } = await import('../src/services/member-listener.js');
    const { ownedAccountIds } = await import('../src/services/tenancy.js');
    const stopListening = await listenForMemberEvents();
    try {
      const [id] = await ownedAccountIds(users.bob.id);
      assert.ok(id && !(await ownedAccountIds(users.alice.id)).includes(id));
      assert.equal((await admin.request(route, write('PATCH', { disabled: true }))).status, 200);
      const beforeTransfer = connections;
      const res = await admin.request(`/api/admin/accounts/${id}/transfer`, write('POST', { toUserId: users.alice.id }));
      assert.equal(res.status, 200);
      const deadline = AbortSignal.timeout(4000);
      while ((await ownedAccountIds(users.bob.id)).includes(id) || !(await ownedAccountIds(users.alice.id)).includes(id)
        || connections <= beforeTransfer) await delay(10, undefined, { signal: deadline });
    } finally { await stopListening(); }
  } finally {
    abort.abort();
    if (http.exitCode === null && http.signalCode === null) http.kill('SIGTERM');
    const forceKill = setTimeout(() => http.kill('SIGKILL'), 3000).unref();
    await exited.finally(() => clearTimeout(forceKill));
    await new Promise<void>((resolve) => imap.close(() => resolve()));
    await fixture.close();
    await rm(process.env.DATA_DIR!, { recursive: true, force: true });
  }
});
