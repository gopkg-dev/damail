import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { desc, eq } from 'drizzle-orm';
import { Browser, callTool, mcp, obtainTokens, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let config: typeof import('../src/config.js').config;
before(async () => {
  env = await setup();
  ({ config } = await import('../src/config.js'));
});
after(() => env?.close());

type DraftResult = { id: number; attachments: { index: number; filename: string; contentType: string; size: number }[] };
type Reply = Awaited<ReturnType<typeof callTool>>;

const text = (r: Reply) => r.json.result?.content?.[0]?.text ?? r.text;
const call = (name: string, args: Record<string, unknown>, token = env.apiKey.value) => callTool(env, token, name, args);
const ok = (r: Reply) => {
  assert.equal(r.status, 200, r.text);
  assert.notEqual(r.json.result?.isError, true, text(r));
  return JSON.parse(text(r)) as DraftResult;
};
const fails = (r: Reply, re: RegExp) => {
  assert.equal(r.json.result?.isError, true, r.text);
  assert.match(text(r), re);
};
const newDraft = async (token?: string) =>
  ok(await call('create_draft', { body: 'hi', to: ['friend@example.com'], account_id: env.accounts.work.id }, token)).id;
const stored = async (id: number) => (await env.db.query.drafts.findFirst({ where: eq(env.schema.drafts.id, id) }))!;
const contentOf = async (id: number, index: number) => readFile(path.join(config.uploadDir, (await stored(id)).attachments[index]!.path));

async function mailWithAttachment(messageId: number, content: Buffer, filename = 'quote.pdf', contentType = 'application/pdf') {
  const raw = [
    'From: sender@example.com', 'To: work@local.test', 'Subject: files', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="b"', '',
    '--b', 'Content-Type: text/plain', '', 'see attached',
    '--b', `Content-Type: ${contentType}; name="${filename}"`, `Content-Disposition: attachment; filename="${filename}"`, 'Content-Transfer-Encoding: base64', '',
    content.toString('base64'), '--b--', '',
  ].join('\r\n');
  const rawPath = `mcp-test/${messageId}.eml`;
  await mkdir(path.join(config.rawDir, 'mcp-test'), { recursive: true });
  await writeFile(path.join(config.rawDir, rawPath), raw);
  await env.db
    .update(env.schema.messages)
    .set({ rawPath, messageId: null, hasAttachments: true, attachments: [{ index: 0, filename, contentType, size: content.length, inline: false, cid: null }] })
    .where(eq(env.schema.messages.id, messageId));
}

// 生成含交叉引用表的最小 PDF，每个内容流对应一页。
function pdfFile(...streams: string[]) {
  const pages = streams.map((_, i) => `${4 + i * 2} 0 R`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const stream of streams) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f '];
  for (const obj of objects) {
    offsets.push(`${String(pdf.length).padStart(10, '0')} 00000 n `);
    pdf += `${offsets.length - 1} 0 obj\n${obj}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n${offsets.join('\n')}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const getArgs = () => ({ message_id: env.messages.work.id, index: 0 });
function attachmentResult(r: Reply) {
  assert.equal(r.status, 200);
  assert.equal(r.json.result?.isError, undefined, text(r));
  const [header, ...body] = text(r).split('\n\n');
  const meta = JSON.parse(header!);
  const url = new URL(meta.downloadUrl);
  assert.equal(url.pathname, '/api/v1/attachments/download');
  assert.ok(url.searchParams.get('token'));
  assert.equal(new Date(meta.downloadExpiresAt).toISOString(), meta.downloadExpiresAt);
  return { meta, url, body: body.join('\n\n') };
}

test('多页 PDF 返回文字和有效期，裸 GET 下载原件并记录脱敏审计', async () => {
  const pdf = pdfFile('BT /F1 12 Tf 40 700 Td (First line) Tj 0 -20 Td (Second line) Tj ET', 'BT /F1 12 Tf 40 700 Td (Page two) Tj ET');
  await mailWithAttachment(env.messages.work.id, pdf);
  const start = Math.floor(Date.now() / 1000);
  const { meta, url, body } = attachmentResult(await call('get_attachment', getArgs()));
  assert.equal(meta.pageCount, 2);
  assert.equal(meta.contentBase64, undefined);
  assert.equal(meta.truncated, undefined);
  assert.match(body, /First line\nSecond line\s+Page two/);
  assert.equal(url.origin, env.base);
  const exp = Date.parse(meta.downloadExpiresAt) / 1000;
  assert.ok(exp >= start + 300 && exp <= Math.floor(Date.now() / 1000) + 300);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.match(response.headers.get('content-disposition')!, /^attachment; filename="quote.pdf"/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);

  const { auditLogs } = env.schema;
  let log: typeof auditLogs.$inferSelect | undefined;
  for (let i = 0; i < 50 && !log; i++) {
    log = await env.db.query.auditLogs.findFirst({ where: eq(auditLogs.action, 'GET /api/v1/attachments/download') });
    if (!log) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(log);
  assert.equal(log.source, 'api');
  assert.equal(log.actor, `key:${env.apiKey.row.id}`);
  assert.equal(log.status, 200);
  assert.ok(!JSON.stringify([log.target, log.detail]).includes(url.searchParams.get('token')!));

  await mailWithAttachment(env.messages.work.id, pdf, 'quote.PDF', 'application/octet-stream');
  const fallback = attachmentResult(await call('get_attachment', { ...getArgs(), include_base64: true }));
  assert.equal(fallback.body, body);
  assert.equal(fallback.meta.contentBase64, pdf.toString('base64'));
});

test('签名、有效期、凭证归属和 API Key 的实时读取权限及邮箱范围', async () => {
  const { signAttachmentToken, signSession, verifyAttachmentToken, verifySession } = await import('../src/lib/crypto.js');
  await mailWithAttachment(env.messages.work.id, Buffer.from('hello'), 'a.txt', 'text/plain');
  const { url, meta, body } = attachmentResult(await call('get_attachment', getArgs()));
  assert.equal(body, 'hello');
  const token = url.searchParams.get('token')!;
  const claims = { mid: env.messages.work.id, idx: 0, exp: Date.parse(meta.downloadExpiresAt) / 1000, uid: env.users.alice.id, kind: 'apiKey', kid: env.apiKey.row.id };
  assert.deepEqual(verifyAttachmentToken(token), claims);
  assert.equal(verifySession(token), null);
  for (const invalid of [
    '', 'bad', token + '.extra', token.slice(0, -1) + (token.endsWith('x') ? 'y' : 'x'), signSession(claims),
    signAttachmentToken({ ...claims, exp: Math.floor(Date.now() / 1000) }),
    signAttachmentToken({ ...claims, idx: -1 }), signAttachmentToken({ ...claims, uid: env.users.bob.id }),
  ]) {
    const res = await fetch(url.origin + url.pathname + (invalid ? '?token=' + invalid : ''));
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'invalid_or_expired_token' });
  }
  const { apiKeys } = env.schema;
  const key = env.apiKey.row;
  const update = (fields: Partial<typeof key>) => env.db.update(apiKeys).set(fields).where(eq(apiKeys.id, key.id));
  try {
    await update({ accountIds: [env.accounts.home.id] });
    const denied = await fetch(url);
    assert.equal(denied.status, 404);
    assert.deepEqual(await denied.json(), { error: 'not found' });
    await update({ accountIds: null, scopes: ['draft'] });
    assert.equal((await fetch(url)).status, 401);
    await update({ scopes: key.scopes, revokedAt: new Date() });
    assert.equal((await fetch(url)).status, 401);
  } finally {
    await update({ accountIds: key.accountIds, scopes: key.scopes, revokedAt: key.revokedAt });
  }
});

test('OAuth 下载链接随授权范围收窄和撤销立即失效', async () => {
  await mailWithAttachment(env.messages.work.id, Buffer.from('hello'), 'a.txt', 'text/plain');
  const reader = await obtainTokens(env, { scope: 'mail:read' });
  const { url } = attachmentResult(await call('get_attachment', getArgs(), reader.access_token!));
  assert.equal(await (await fetch(url)).text(), 'hello');
  const { verifyAttachmentToken } = await import('../src/lib/crypto.js');
  const { oid } = verifyAttachmentToken<{ oid: number }>(url.searchParams.get('token')!)!;
  const { mcpAuthorizations } = env.schema;
  const grant = eq(mcpAuthorizations.id, oid);
  await env.db.update(mcpAuthorizations).set({ accountIds: [] }).where(grant);
  assert.equal((await fetch(url)).status, 404);
  await env.db.update(mcpAuthorizations).set({ accountIds: null, scopes: [] }).where(grant);
  assert.equal((await fetch(url)).status, 401);
  await env.db.update(mcpAuthorizations).set({ scopes: ['mail:read'], revokedAt: new Date() }).where(grant);
  assert.equal((await fetch(url)).status, 401);
});

test('会话签发的下载链接在退出登录后立即失效', async () => {
  await mailWithAttachment(env.messages.work.id, Buffer.from('hello'), 'a.txt', 'text/plain');
  const browser = new Browser(env.base);
  const login = await browser.request('/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const headers = { cookie: `dm_session=${browser.cookies.get('dm_session')}`, 'x-damail': '1' };
  const { url } = attachmentResult(await mcp(env, null, 'tools/call', { name: 'get_attachment', arguments: getArgs() }, headers));
  assert.equal(await (await fetch(url)).text(), 'hello');
  assert.equal((await browser.request('/api/auth/logout', { method: 'POST', headers: { 'x-damail': '1' } })).status, 200);
  assert.equal((await fetch(url)).status, 401);
});

test('无法提取文字的 PDF 仍返回说明和原件，跳过超过 15 MB 的 PDF', async () => {
  const imageOnly = pdfFile('q 10 0 0 10 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G /F /AHx ID 00> EI Q');
  for (const pdf of [imageOnly, Buffer.from('%PDF-broken'), Buffer.alloc(15_000_001)]) {
    await mailWithAttachment(env.messages.work.id, pdf);
    const { meta, body } = attachmentResult(await call('get_attachment', getArgs()));
    assert.equal(body, '');
    assert.match(meta.note, /downloadUrl/);
    if (pdf === imageOnly) assert.equal(meta.pageCount, 1);
    if (pdf.length > 15_000_000) assert.match(meta.note, /15 MB/);
  }
});

test('PDF 文字超过 20 万字符时截断，页数仍为总页数', async () => {
  const line = `(${'a'.repeat(60)}) Tj T* `;
  const stream = `BT /F1 12 Tf 40 700 Td 15 TL ${line.repeat(40)}ET`;
  await mailWithAttachment(env.messages.work.id, pdfFile(...Array(90).fill(stream)));
  const { meta, body } = attachmentResult(await call('get_attachment', getArgs()));
  assert.equal(meta.truncated, true);
  assert.equal(meta.pageCount, 90);
  assert.match(body.slice(200_000), /截断/);
  assert.ok(body.length < 200_100);
});

test('原件 Base64 输出包含 5 MB 边界，超过时可改用链接', async () => {
  const bytes = Buffer.alloc(5_000_000, 255);
  await mailWithAttachment(env.messages.work.id, bytes, 'a.bin', 'application/octet-stream');
  const args = { ...getArgs(), include_base64: true };
  const { meta } = attachmentResult(await call('get_attachment', args));
  assert.equal(meta.contentBase64, bytes.toString('base64'));
  await mailWithAttachment(env.messages.work.id, Buffer.alloc(5_000_001), 'a.bin', 'application/octet-stream');
  fails(await call('get_attachment', args), /5 MB.*downloadUrl/);
  assert.equal(attachmentResult(await call('get_attachment', getArgs())).meta.contentBase64, undefined);
});

test('下载地址优先使用 PUBLIC_URL，否则使用代理头或请求来源', async () => {
  await mailWithAttachment(env.messages.work.id, Buffer.from('image'), 'a.png', 'image/png');
  const origin = async (headers: Record<string, string>) => {
    const result = await mcp(env, env.apiKey.value, 'tools/call', { name: 'get_attachment', arguments: getArgs() }, headers);
    assert.equal(result.json.result?.content?.length, 2);
    return attachmentResult(result).url.origin;
  };
  const forwarded = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'mail.example:9443' };
  assert.equal(await origin(forwarded), env.base);
  config.publicUrlExplicit = false;
  try {
    assert.equal(await origin(forwarded), 'https://mail.example:9443');
    assert.equal(await origin({ 'x-forwarded-proto': 'file' }), env.base);
    assert.equal(await origin({ 'x-forwarded-host': 'user@host.test/path' }), env.base);
  } finally {
    config.publicUrlExplicit = true;
  }
});

test('Base64 和文本附件按原内容保存，类型按扩展名识别，可以逐个移除', async () => {
  const id = await newDraft();
  const bytes = Buffer.from([0, 255, 1, 254, 10, 13]);
  ok(await call('add_attachment', { id, filename: '报价.pdf', content_base64: bytes.toString('base64') }));
  const d = ok(await call('add_attachment', { id, filename: 'data.csv', text: '名称,数量\n甲,1' }));
  assert.deepEqual(d.attachments, [
    { index: 0, filename: '报价.pdf', contentType: 'application/pdf', size: 6 },
    { index: 1, filename: 'data.csv', contentType: 'text/csv', size: Buffer.byteLength('名称,数量\n甲,1') },
  ]);
  assert.deepEqual(await contentOf(id, 0), bytes);
  assert.equal((await contentOf(id, 1)).toString('utf8'), '名称,数量\n甲,1');

  const left = ok(await call('remove_attachment', { id, index: 0 }));
  assert.deepEqual(left.attachments.map((a) => [a.index, a.filename]), [[0, 'data.csv']]);
  fails(await call('remove_attachment', { id, index: 5 }), /附件不存在/);
});

test('复制已有邮件里的附件，不能读取授权范围外的邮箱', async () => {
  const content = Buffer.from('%PDF-1.4 quote');
  await mailWithAttachment(env.messages.work.id, content);
  await mailWithAttachment(env.messages.home.id, content);
  const id = await newDraft();
  const d = ok(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 0 }));
  assert.deepEqual(d.attachments, [{ index: 0, filename: 'quote.pdf', contentType: 'application/pdf', size: content.length }]);
  assert.deepEqual(await contentOf(id, 0), content);
  assert.equal(ok(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 0, filename: 'renamed.pdf' })).attachments[1]!.filename, 'renamed.pdf');
  fails(await call('add_attachment', { id, message_id: env.messages.work.id, attachment_index: 9 }), /不存在/);

  const { apiKeys } = env.schema;
  await env.db.update(apiKeys).set({ accountIds: [env.accounts.work.id] }).where(eq(apiKeys.id, env.apiKey.row.id));
  try {
    fails(await call('add_attachment', { id, message_id: env.messages.home.id, attachment_index: 0 }), /无权访问/);
  } finally {
    await env.db.update(apiKeys).set({ accountIds: null }).where(eq(apiKeys.id, env.apiKey.row.id));
  }
  assert.equal((await stored(id)).attachments.length, 2);
});

test('来源缺失、重复或内容无效时不保存附件', async () => {
  const id = await newDraft();
  for (const [args, re] of [
    [{ filename: 'a.txt' }, /必须且只能传一种/],
    [{ filename: 'a.txt', text: 'x', content_base64: 'eA==' }, /必须且只能传一种/],
    [{ message_id: env.messages.work.id }, /一起传/],
    [{ text: 'x' }, /filename/],
    [{ filename: 'a.txt', text: '' }, /为空/],
    [{ filename: 'a.bin', content_base64: 'not base64!' }, /Base64/],
    [{ filename: 'a.bin', content_base64: 'YWJj=' }, /Base64/],
    [{ filename: 'a.bin', content_base64: 'data:text/plain;base64,YWJj' }, /Base64/],
    [{ filename: 'a\r\nX: y', text: 'x' }, /filename/],
    [{ filename: 'a.txt', text: 'x', content_type: 'text/plain\r\nX: y' }, /content_type/],
  ] as [Record<string, unknown>, RegExp][]) {
    fails(await call('add_attachment', { id, ...args }), re);
  }
  assert.deepEqual((await stored(id)).attachments, []);
});

test('接近请求上限的附件可以添加，草稿附件总大小仍受限制', async () => {
  const id = await newDraft();
  const content_base64 = Buffer.alloc(11 * 1024 * 1024, 7).toString('base64');
  ok(await call('add_attachment', { id, filename: '1.bin', content_base64 }));
  ok(await call('add_attachment', { id, filename: '2.bin', content_base64 }));
  fails(await call('add_attachment', { id, filename: '3.bin', content_base64 }), /总大小不能超过 25 MB/);
  assert.equal((await stored(id)).attachments.length, 2);
});

test('只能修改自己创建的草稿；待审批时修改附件会让已打开的审批页失效', async () => {
  fails(await call('add_attachment', { id: env.drafts.web.id, filename: 'a.txt', text: 'x' }), /./);
  assert.deepEqual((await stored(env.drafts.web.id)).attachments, []);
  const id = await newDraft();
  ok(await call('request_send', { id }));
  const { revision } = await stored(id);
  ok(await call('add_attachment', { id, filename: 'a.txt', text: 'x' }));
  assert.ok((await stored(id)).revision > revision);
});

test('OAuth 需要草稿权限，审计日志不记录附件内容', async () => {
  const reader = await obtainTokens(env, { scope: 'mail:read' });
  assert.equal((await call('add_attachment', { id: 1, filename: 'a.txt', text: 'x' }, reader.access_token!)).status, 403);
  const writer = await obtainTokens(env, { scope: 'mail:read mail:draft' });
  const id = await newDraft(writer.access_token!);
  const secret = Buffer.from('confidential').toString('base64');
  ok(await call('add_attachment', { id, filename: 'a.bin', content_base64: secret }, writer.access_token!));
  const tools = (await mcp(env, writer.access_token!, 'tools/list')).json.result!.tools!;
  for (const name of ['add_attachment', 'remove_attachment']) {
    assert.deepEqual(tools.find((t) => t.name === name)?._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['mail:draft'] }]);
  }

  const { auditLogs } = env.schema;
  let log: typeof auditLogs.$inferSelect | undefined;
  for (let i = 0; i < 50 && !log; i++) {
    log = (await env.db.select().from(auditLogs).where(eq(auditLogs.target, 'add_attachment')).orderBy(desc(auditLogs.id)).limit(1))[0];
    if (log && !JSON.stringify(log.detail).includes('a.bin')) log = undefined;
    if (!log) await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(log);
  assert.ok(!JSON.stringify(log.detail).includes(secret));
});
