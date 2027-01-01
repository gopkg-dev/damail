/**
 * Outlook 的 winmail.dat（TNEF）：拆出里面的原始文件，当成普通附件显示、下载、转发和检测。
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { decodeTnef } from '../src/lib/tnef.js';
import { callTool, setup, type Env } from './helpers.js';

// ---------------- 生成 TNEF ----------------

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
const attr = (level: number, id: number, data: Buffer) =>
  Buffer.concat([Buffer.from([level]), u32(id), u32(data.length), data, u16(data.reduce((a, x) => (a + x) & 0xffff, 0))]);
const variable = (tag: number, value: Buffer) => Buffer.concat([u32(tag), u32(1), u32(value.length), pad(value)]);
const unicode = (id: number, s: string) => variable(((id << 16) | 0x1f) >>> 0, Buffer.from(`${s}\0`, 'utf16le'));
const string8 = (id: number, s: Buffer) => variable(((id << 16) | 0x1e) >>> 0, Buffer.concat([s, Buffer.from([0])]));
const long = (id: number, n: number) => Buffer.concat([u32(((id << 16) | 3) >>> 0), u32(n)]);
/** 按名字命名的属性，解析时要能跳过 */
const named = () => {
  const name = Buffer.from('Custom\0', 'utf16le');
  return Buffer.concat([u32(0x8001001f), Buffer.alloc(16, 7), u32(1), u32(name.length), pad(name), u32(1), u32(4), Buffer.from('x\0', 'utf16le')]);
};
type File = { title?: string | Buffer; data?: Buffer; props?: Buffer[] };
const attachment = ({ title, data, props = [] }: File) =>
  Buffer.concat([
    attr(2, 0x00069002, Buffer.alloc(14)),
    ...(title === undefined ? [] : [attr(2, 0x00018010, Buffer.concat([Buffer.from(title as string), Buffer.from([0])]))]),
    ...(data ? [attr(2, 0x0006800f, data)] : []),
    ...(props.length ? [attr(2, 0x00069005, Buffer.concat([u32(props.length), ...props]))] : []),
  ]);
const tnef = (files: File[], codepage = 1252) =>
  Buffer.concat([u32(0x223e9f78), u16(1), attr(1, 0x00089006, u32(0x10000)), attr(1, 0x00069007, Buffer.concat([u32(codepage), u32(0)])), ...files.map(attachment)]);

const LONG_NAME = 0x3707;
const METHOD = 0x3705;
const CID = 0x3712;
const PDF = Buffer.from('%PDF-1.4 quote');
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const twoFiles = () =>
  tnef([
    { title: 'QUOTE~1.PDF', data: PDF, props: [named(), long(METHOD, 1), unicode(LONG_NAME, '2026 年报价单.pdf')] },
    { title: 'photo.png', data: PNG },
  ]);

describe('decodeTnef', () => {
  test('优先用长文件名，没有时用标题；类型按扩展名识别', () => {
    const res = decodeTnef(twoFiles())!;
    assert.equal(res.complete, true);
    assert.deepEqual(res.files, [
      { filename: '2026 年报价单.pdf', contentType: 'application/pdf', cid: null, content: PDF },
      { filename: 'photo.png', contentType: 'image/png', cid: null, content: PNG },
    ]);
  });

  test('非 Unicode 文件名按声明的代码页解码，已经是 UTF-8 的不会变乱码', () => {
    const gbk = Buffer.from('bab1bcdb', 'hex'); // 「罕价」的 GBK 编码
    const name = new TextDecoder('gbk').decode(gbk);
    const res = decodeTnef(
      tnef([
        { title: Buffer.concat([gbk, Buffer.from('.pdf')]), data: PDF },
        { data: PDF, props: [string8(LONG_NAME, Buffer.concat([gbk, Buffer.from('.doc')]))] },
        { title: '合同.pdf', data: PDF },
      ], 936),
    )!;
    assert.deepEqual(res.files.map((f) => f.filename), [`${name}.pdf`, `${name}.doc`, '合同.pdf']);
  });

  test('只保留文件名，去掉路径', () => {
    assert.equal(decodeTnef(tnef([{ title: 'C:\\Temp\\..\\a.txt', data: PDF }]))!.files[0]!.filename, 'a.txt');
  });

  test('内嵌的 Outlook 邮件不取，标记为没有全部取出', () => {
    const res = decodeTnef(tnef([{ title: 'a.pdf', data: PDF }, { title: 'Re: hi', props: [long(METHOD, 5)] }]))!;
    assert.deepEqual([res.files.map((f) => f.filename), res.complete], [['a.pdf'], false]);
  });

  test('不是 TNEF 返回 null', () => {
    assert.equal(decodeTnef(Buffer.alloc(0)), null);
    assert.equal(decodeTnef(Buffer.from('just some text')), null);
  });

  test('在任意位置截断、任意改坏一个字节都不抛错；截断时只返回完整的文件', () => {
    const full = twoFiles();
    for (let i = 0; i < full.length; i++) {
      for (const f of decodeTnef(full.subarray(0, i))?.files ?? []) assert.ok(f.content.equals(PDF) || f.content.equals(PNG), `截断在 ${i}`);
      for (const bad of [0, 0x7f, 0xff]) {
        const broken = Buffer.from(full);
        broken[i] = bad;
        decodeTnef(broken);
      }
    }
    // 第二个文件的数据没有收完
    const cut = decodeTnef(full.subarray(0, full.length - 6))!;
    assert.deepEqual([cut.files.length, cut.complete], [1, false]);
  });
});

// ---------------- 邮件 ----------------

let env: Env;
before(async () => {
  env = await setup();
});
after(() => env?.close());

type Att = { index: number; filename: string; contentType: string; size: number; inline: boolean };
const headers = () => ({ authorization: `Bearer ${env.apiKey.value}` });
let uid = 9100;
async function mail(winmail: Buffer, { html, extra, type = 'application/ms-tnef' }: { html?: string; extra?: boolean; type?: string } = {}) {
  const { ingestMessage } = await import('../src/services/ingest.js');
  const n = ++uid;
  const part = (t: string, name: string, content: Buffer) => [
    '--b', `Content-Type: ${t}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', content.toString('base64'),
  ];
  const source = Buffer.from(
    [
      'From: a@example.com', `Subject: tnef ${n}`, `Message-ID: <tnef-${n}@example.com>`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
      '--b', `Content-Type: text/${html ? 'html' : 'plain'}; charset=utf-8`, '', html ?? 'see attached',
      ...part(type, 'winmail.dat', winmail),
      ...(extra ? part('text/csv', 'data.csv', Buffer.from('a,b')) : []),
      '--b--', '',
    ].join('\r\n'),
  );
  return (await ingestMessage({ accountId: env.accounts.work.id, folderId: env.messages.work.folderId, uid: n, source, flags: [] })).id;
}
const row = async (id: number) => (await env.db.query.messages.findFirst({ where: eq(env.schema.messages.id, id) }))!;
const listed = async (id: number) => (await row(id)).attachments.map((a) => [a.index, a.filename]);
const download = async (id: number, index: number) => {
  const res = await fetch(`${env.base}/api/v1/messages/${id}/attachments/${index}`, { headers: headers() });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), disposition: res.headers.get('content-disposition') };
};

describe('带 winmail.dat 的邮件', () => {
  test('列出原始文件，不再列出 winmail.dat；其他附件的序号不变，每个都能下载', async () => {
    const id = await mail(twoFiles(), { extra: true });
    assert.deepEqual(await listed(id), [[1, 'data.csv'], [2, '2026 年报价单.pdf'], [3, 'photo.png']]);
    assert.deepEqual((await download(id, 1)).body, Buffer.from('a,b'));
    const pdf = await download(id, 2);
    assert.deepEqual(pdf.body, PDF);
    assert.match(pdf.disposition!, new RegExp(encodeURIComponent('年报价单')));
    assert.deepEqual((await download(id, 3)).body, PNG);
    assert.deepEqual((await download(id, 0)).body, twoFiles(), '旧链接仍然指向 winmail.dat');
    assert.equal((await download(id, 4)).status, 404);
  });

  test('MCP 列出并能读取拆出来的文件', async () => {
    const id = await mail(twoFiles(), { type: 'application/octet-stream' });
    const email = JSON.parse((await callTool(env, env.apiKey.value, 'get_email', { id })).json.result!.content![0]!.text);
    assert.deepEqual(email.attachments, [
      { index: 1, filename: '2026 年报价单.pdf', contentType: 'application/pdf', size: PDF.length },
      { index: 2, filename: 'photo.png', contentType: 'image/png', size: PNG.length },
    ]);
    const image = await callTool(env, env.apiKey.value, 'get_attachment', { message_id: id, index: 2 });
    assert.equal((image.json.result!.content![1] as unknown as { data: string }).data, PNG.toString('base64'));
  });

  test('转发带上原始文件，不带 winmail.dat', async () => {
    const id = await mail(twoFiles());
    const res = await fetch(`${env.base}/api/v1/drafts`, {
      method: 'POST',
      headers: { ...headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'forward', sourceMessageId: id, to: ['friend@example.com'], body: 'x' }),
    });
    assert.equal(res.status, 201);
    const draft = (await res.json()) as { attachments: Att[] };
    assert.deepEqual(draft.attachments.map((a) => a.filename), ['2026 年报价单.pdf', 'photo.png']);
  });

  test('正文用到的图片算内嵌，没用到的照常列出', async () => {
    const files = tnef([
      { title: 'used.png', data: PNG, props: [unicode(CID, 'Used@x')] },
      { title: 'other.png', data: PNG, props: [unicode(CID, 'other@x')] },
    ]);
    const atts = (await row(await mail(files, { html: '<img src="cid:used@x">' }))).attachments;
    assert.deepEqual(atts.map((a) => [a.filename, a.inline]), [['used.png', true], ['other.png', false]]);
  });

  test('拆不开或没有全部拆开时保留 winmail.dat', async () => {
    assert.deepEqual(await listed(await mail(Buffer.from('not tnef at all'))), [[0, 'winmail.dat']]);
    assert.deepEqual(await listed(await mail(tnef([]))), [[0, 'winmail.dat']]);
    const partial = tnef([{ title: 'a.pdf', data: PDF }, { title: 'Re: hi', props: [long(METHOD, 5)] }]);
    assert.deepEqual(await listed(await mail(partial)), [[0, 'winmail.dat'], [1, 'a.pdf']]);
  });

  test('藏在 winmail.dat 里的可执行文件能被安全检测发现', async () => {
    const { ensureSecurity } = await import('../src/services/security.js');
    const id = await mail(tnef([{ title: 'setup.exe', data: PDF }]));
    const signals = (await ensureSecurity(await row(id))).signals.map((s) => JSON.stringify(s)).join();
    assert.match(signals, /attachment_executable/);
  });
});

test('旧邮件在后台拆开：附件、搜索全文和安全检测一起更新，重复运行不再改动', async () => {
  const { backfillTnef } = await import('../src/services/tnef-backfill.js');
  const { ensureSecurity } = await import('../src/services/security.js');
  const { messages, messageSecurity } = env.schema;
  const old = [{ index: 0, filename: 'winmail.dat', contentType: 'application/ms-tnef', size: 1, cid: null, inline: false }];
  const id = await mail(tnef([{ title: 'setup.exe', data: PDF }]));
  const missing = await mail(twoFiles());
  await env.db.update(messages).set({ attachments: old, searchText: 'winmail.dat' }).where(eq(messages.id, id));
  await env.db.update(messages).set({ attachments: old, rawPath: 'gone.eml' }).where(eq(messages.id, missing));
  assert.doesNotMatch(JSON.stringify((await ensureSecurity(await row(id))).signals), /attachment_executable/);

  await backfillTnef();
  assert.deepEqual(await listed(id), [[1, 'setup.exe']]);
  assert.match((await row(id)).searchText, /setup\.exe/);
  const [sec] = await env.db.select().from(messageSecurity).where(eq(messageSecurity.messageId, id));
  assert.match(JSON.stringify(sec!.signals), /attachment_executable/);
  assert.deepEqual(await listed(missing), [[0, 'winmail.dat']], '原始文件丢失的跳过，不影响其他邮件');

  const [again] = await env.db.select().from(messageSecurity).where(eq(messageSecurity.messageId, id));
  await backfillTnef();
  const [after] = await env.db.select().from(messageSecurity).where(eq(messageSecurity.messageId, id));
  assert.deepEqual(after!.createdAt, again!.createdAt);
});
