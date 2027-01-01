/**
 * get_attachment 的限时下载链接：不用登录就能下载，但每次都按签发它的凭证重新检查权限。
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { desc, eq } from 'drizzle-orm';
import { callTool, obtainTokens, setup, type Env } from './helpers.js';

// 内容是 HTML：下载时不能被浏览器当网页打开
const CONTENT = '<script>alert(1)</script>';
let env: Env;
let id: number;

before(async () => {
  env = await setup();
  id = env.messages.work.id;
  const { rawDir } = (await import('../src/config.js')).config;
  const raw = [
    'From: sender@example.com', 'Subject: files', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
    '--b', "Content-Type: text/html; name*=UTF-8''%E5%8F%91%E7%A5%A8.html", "Content-Disposition: attachment; filename*=UTF-8''%E5%8F%91%E7%A5%A8.html", 'Content-Transfer-Encoding: base64', '',
    Buffer.from(CONTENT).toString('base64'), '--b--', '',
  ].join('\r\n');
  await mkdir(path.join(rawDir, 'link-test'), { recursive: true });
  await writeFile(path.join(rawDir, 'link-test/1.eml'), raw);
  await env.db.update(env.schema.messages).set({ rawPath: 'link-test/1.eml' }).where(eq(env.schema.messages.id, id));
});
after(() => env?.close());

const setKey = (values: Partial<typeof env.schema.apiKeys.$inferInsert>) =>
  env.db.update(env.schema.apiKeys).set(values).where(eq(env.schema.apiKeys.id, env.apiKey.row.id));
beforeEach(() => setKey({ revokedAt: null, accountIds: null }));

async function read(token: string, args: Record<string, unknown> = {}) {
  const res = await callTool(env, token, 'get_attachment', { message_id: id, index: 0, ...args });
  return res.json.result!.content![0]!.text;
}
const link = async (token = env.apiKey.value) => JSON.parse(await read(token, { download_link: true })) as { downloadUrl: string; downloadExpiresAt: string };
const statusOf = async (url: string) => (await fetch(url)).status;

test('只有要求时才返回链接；不带凭证就能下载原文件，并且只能作为文件下载', async () => {
  assert.doesNotMatch(await read(env.apiKey.value), /downloadUrl/);
  const { downloadUrl, downloadExpiresAt, ...meta } = await link();
  assert.deepEqual(meta, { filename: '发票.html', contentType: 'text/html', size: CONTENT.length });
  assert.ok(downloadUrl.startsWith(`${env.base}/api/v1/attachments/download?token=`));
  const ttl = Date.parse(downloadExpiresAt) - Date.now();
  assert.ok(ttl > 290_000 && ttl <= 300_000, `有效期 ${ttl} ms`);

  const res = await fetch(downloadUrl);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), CONTENT);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition')!, /^attachment; .*filename\*=UTF-8''%E5%8F%91%E7%A5%A8\.html$/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
});

test('过期、被改动、没有令牌、用别的密钥签名的链接都不能下载', async (t) => {
  const { downloadUrl } = await link();
  const url = new URL(downloadUrl);
  const [body, sig] = url.searchParams.get('token')!.split('.') as [string, string];
  const withToken = (token: string) => `${url.origin}${url.pathname}?token=${token}`;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, number>;
  const other = Buffer.from(JSON.stringify({ ...claims, mid: env.messages.home.id })).toString('base64url');
  const { signSession } = await import('../src/lib/crypto.js');
  for (const token of ['', 'x', body, `${other}.${sig}`, signSession(claims)]) assert.equal(await statusOf(withToken(token)), 401, token);
  assert.equal(await statusOf(url.origin + url.pathname), 401);

  assert.equal(await statusOf(downloadUrl), 200);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.equal(await statusOf(downloadUrl), 401);
});

test('撤销 API Key 或缩小邮箱范围后，已签发的链接立即失效', async () => {
  const { downloadUrl } = await link();
  await setKey({ accountIds: [env.accounts.home.id] });
  assert.equal(await statusOf(downloadUrl), 404);
  await setKey({ accountIds: [env.accounts.work.id] });
  assert.equal(await statusOf(downloadUrl), 200);
  await setKey({ revokedAt: new Date() });
  assert.equal(await statusOf(downloadUrl), 401);
});

test('OAuth 授权签发的链接：缩小范围、停用 OAuth、撤销授权后失效', async () => {
  const { access_token } = await obtainTokens(env);
  const { downloadUrl } = await link(access_token!);
  assert.equal(await statusOf(downloadUrl), 200);

  const auths = env.schema.mcpAuthorizations;
  await env.db.update(auths).set({ accountIds: [env.accounts.home.id] });
  assert.equal(await statusOf(downloadUrl), 404);
  await env.db.update(auths).set({ accountIds: null });

  const { config } = await import('../src/config.js');
  config.mcpOAuth.enabled = false;
  assert.equal(await statusOf(downloadUrl), 401);
  config.mcpOAuth.enabled = true;
  assert.equal(await statusOf(downloadUrl), 200);

  await env.db.update(auths).set({ revokedAt: new Date() });
  assert.equal(await statusOf(downloadUrl), 401);
});

test('下载记入审计日志；审计日志和访问日志里都没有令牌', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => lines.push(line));
  const { downloadUrl } = await link();
  const token = new URL(downloadUrl).searchParams.get('token')!;
  assert.equal(await statusOf(downloadUrl), 200);

  const logs = env.schema.auditLogs;
  let rows: (typeof logs.$inferSelect)[] = [];
  for (let i = 0; i < 40 && rows[0]?.action !== 'attachment.download'; i++) {
    await new Promise((r) => setTimeout(r, 50));
    rows = await env.db.select().from(logs).orderBy(desc(logs.id)).limit(10);
  }
  const { actor, action, target, source, status, detail } = rows[0]!;
  assert.deepEqual(
    { actor, action, target, source, status, detail },
    { actor: `key:${env.apiKey.row.id}`, action: 'attachment.download', target: `message:${id}`, source: 'api', status: 200, detail: { index: 0, filename: '发票.html' } },
  );
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.ok(lines.some((l) => l.includes('/api/v1/attachments/download?token=***')));
  assert.ok(!lines.join('\n').includes(token));
});
