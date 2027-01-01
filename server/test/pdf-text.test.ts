/**
 * MCP 读取 PDF 附件的文字；恶意 PDF 不能拖住服务。
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { isPdf, readPdfText } from '../src/lib/pdf-text.js';
import { callTool, setup, type Env } from './helpers.js';

// ---------------- 生成 PDF ----------------

/** objects[i] 是第 i+1 个对象，第 1 个必须是目录 */
function build(objects: Array<string | Buffer>): Buffer {
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let pos = parts[0]!.length;
  objects.forEach((o, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o as string), Buffer.from('\nendobj\n')]);
    offsets.push(pos);
    pos += b.length;
    parts.push(b);
  });
  const rows = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`));
  return Buffer.concat(parts);
}
const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
/** 每个内容流一页 */
function pdf(contents: Array<string | Buffer>, font: string[] = [FONT], pages = contents.length): Buffer {
  const firstContent = 4;
  const firstFont = firstContent + contents.length;
  const firstPage = firstFont + font.length;
  const kids = Array.from({ length: pages }, (_, i) => `${firstPage + i} 0 R`);
  return build([
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`,
    `<< /Font << /F1 ${firstFont} 0 R >> >>`,
    ...contents.map((c) => {
      const data = deflateSync(c, { level: 9 });
      return Buffer.concat([Buffer.from(`<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`), data, Buffer.from('\nendstream')]);
    }),
    ...font.map((f) => f.replaceAll('NEXT', String(firstFont + 1)).replaceAll('LAST', String(firstFont + 2))),
    ...kids.map((_, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources 3 0 R /Contents ${firstContent + (i % contents.length)} 0 R >>`),
  ]);
}
const show = (s: string) => `BT /F1 12 Tf 40 700 Td (${s}) Tj ET`;
/** iText 等生成的中文 PDF：只写字体名，不内嵌字体 */
const chineseFont = (cmap: string) => [
  `<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light-${cmap} /Encoding /${cmap} /DescendantFonts [NEXT 0 R] >>`,
  '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> /FontDescriptor LAST 0 R /DW 1000 >>',
  '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>',
];
/** 几十 KB 的文件，内容流解压后很大；100 MB 的在主线程解析要近 10 秒 */
const bomb = (mb = 100) => pdf([Buffer.alloc(mb << 20, 'q Q ')]);

/** 解析期间主线程最长停顿多久 */
async function longestStall(work: Promise<unknown>) {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last);
    last = now;
  }, 5);
  await work;
  clearInterval(timer);
  return Math.max(max, performance.now() - last);
}

describe('readPdfText', () => {
  test('按页取出文字和页数', async () => {
    assert.deepEqual(await readPdfText(pdf([show('First page'), show('Second page')])), { text: 'First page\n\nSecond page', pageCount: 2, stopped: null });
  });

  test('没有内嵌字体的中文 PDF 也能取出文字', async () => {
    const ucs2 = pdf([`BT /F1 12 Tf 40 700 Td <${Buffer.from('电子发票', 'utf16le').swap16().toString('hex')}> Tj ET`], chineseFont('UniGB-UCS2-H'));
    const gbk = pdf(['BT /F1 12 Tf 40 700 Td <b5e7d7d3b7a2c6b1> Tj ET'], chineseFont('GBK-EUC-H'));
    assert.equal((await readPdfText(ucs2)).text, '电子发票');
    assert.equal((await readPdfText(gbk)).text, '电子发票');
  });

  test('字体没有给出对应文字的字符显示为 �', async () => {
    const cmap = '/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <ff> endcodespacerange 2 beginbfchar <41> <0041> <2d> <0000> endbfchar endcmap end';
    const font = [FONT.replace(' >>', ' /ToUnicode NEXT 0 R >>'), `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`];
    assert.equal((await readPdfText(pdf([show('A-A')], font))).text, 'A\ufffdA');
  });

  test('同一行里往回写的文字用空格隔开，字距微调不受影响', async () => {
    const at = (x: number, s: string) => `1 0 0 1 ${x} 700 Tm (${s}) Tj`;
    const row = `BT /F1 12 Tf ${at(400, '12.34')} ${at(200, '56.789')} ${at(150, '2')} ET`;
    assert.equal((await readPdfText(pdf([row]))).text, '12.34 56.789 2');
    // 整行旋转 90 度
    const up = (y: number, s: string) => `0 1 -1 0 300 ${y} Tm (${s}) Tj`;
    assert.equal((await readPdfText(pdf([`BT /F1 12 Tf ${up(400, '12.34')} ${up(200, '56.789')} ET`]))).text, '12.34 56.789');
    // Helvetica 12 号的 AB 宽约 16，下一段往回 2
    assert.equal((await readPdfText(pdf([`BT /F1 12 Tf ${at(40, 'AB')} ${at(54, 'CD')} ET`]))).text, 'ABCD');
  });

  test('文字过长时截断，页数仍是总页数', async () => {
    const res = await readPdfText(pdf([show('a'.repeat(60))], [FONT], 5), { chars: 100 });
    assert.deepEqual([res.text.length, res.pageCount, res.stopped], [100, 5, 'limit']);
  });

  test('没有文字、损坏、过大的 PDF 返回原因', async () => {
    assert.deepEqual(await readPdfText(pdf(['q Q'])), { text: '', pageCount: 1, stopped: null });
    assert.equal((await readPdfText(Buffer.from('%PDF-1.4 broken'))).stopped, 'damaged');
    assert.equal((await readPdfText(pdf([show('x')]), { bytes: 10 })).stopped, 'too_large');
  });

  test('有密码保护的 PDF 说明原因', async () => {
    const hex = '00'.repeat(32);
    const encrypt = `/Root 1 0 R /Encrypt << /Filter /Standard /V 1 /R 2 /O <${hex}> /U <${hex}> /P -4 >> /ID [<00> <00>]`;
    const locked = Buffer.from(pdf([show('secret')]).toString('latin1').replace('/Root 1 0 R', encrypt), 'latin1');
    assert.deepEqual(await readPdfText(locked), { text: '', pageCount: null, stopped: 'encrypted' });
  });

  test('解析很慢的 PDF 到时间就停，保留已经读到的文字，期间不拖住主线程', async () => {
    const slow = pdf([show('Before the bomb'), Buffer.alloc(100 << 20, 'q Q ')]);
    const started = performance.now();
    let res!: Awaited<ReturnType<typeof readPdfText>>;
    const stall = await longestStall(readPdfText(slow, { timeoutMs: 2000 }).then((r) => (res = r)));
    assert.deepEqual(res, { text: 'Before the bomb', pageCount: 2, stopped: 'timeout' });
    assert.ok(performance.now() - started < 5000, '超时后立即终止');
    assert.ok(stall < 500, `主线程停顿了 ${Math.round(stall)} ms`);
  });

  test('占用内存过多时停下', async () => {
    assert.equal((await readPdfText(bomb(), { memoryBytes: 1 })).stopped, 'memory');
  });

  test('一次解析一个，其余排队；排满或等太久返回 busy，之后照常可用', async () => {
    const slow = readPdfText(bomb(), { timeoutMs: 1000 });
    const ok = pdf([show('ok')]);
    const queued = readPdfText(ok);
    assert.equal((await readPdfText(ok, { queue: 1 })).stopped, 'busy');
    assert.equal((await readPdfText(ok, { waitMs: 50 })).stopped, 'busy');
    assert.equal((await slow).stopped, 'timeout');
    assert.equal((await queued).text, 'ok');
    assert.equal((await readPdfText(ok)).text, 'ok');
  });

  test('按文件头识别', () => {
    assert.equal(isPdf(pdf([show('x')])), true);
    assert.equal(isPdf(Buffer.from('PK\u0003\u0004')), false);
  });
});

// ---------------- MCP ----------------

let env: Env;
let rawDir: string;
before(async () => {
  env = await setup();
  rawDir = (await import('../src/config.js')).config.rawDir;
});
after(() => env?.close());

async function readAttachment(content: Buffer, contentType = 'application/pdf', filename = 'invoice.pdf') {
  const id = env.messages.work.id;
  const raw = [
    'From: sender@example.com', 'Subject: files', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"', '',
    '--b', `Content-Type: ${contentType}; name="${filename}"`, `Content-Disposition: attachment; filename="${filename}"`, 'Content-Transfer-Encoding: base64', '',
    content.toString('base64'), '--b--', '',
  ].join('\r\n');
  await mkdir(path.join(rawDir, 'pdf-test'), { recursive: true });
  await writeFile(path.join(rawDir, 'pdf-test/1.eml'), raw);
  await env.db.update(env.schema.messages).set({ rawPath: 'pdf-test/1.eml' }).where(eq(env.schema.messages.id, id));
  const res = await callTool(env, env.apiKey.value, 'get_attachment', { message_id: id, index: 0 });
  const text = res.json.result!.content![0]!.text;
  // 有文字时第一行是元信息，空一行后是文字；没有文字时只有元信息
  const split = text.startsWith('{"') ? text.indexOf('\n\n') : -1;
  return split < 0 ? { meta: JSON.parse(text), text: '' } : { meta: JSON.parse(text.slice(0, split)), text: text.slice(split + 2) };
}

test('get_attachment 返回 PDF 的文字和页数，类型和文件名都看不出是 PDF 时也一样', async () => {
  const content = pdf([show('Invoice 42'), show('Total 100')]);
  const expected = { size: content.length, pageCount: 2 };
  assert.deepEqual(await readAttachment(content), { meta: { ...expected, filename: 'invoice.pdf', contentType: 'application/pdf' }, text: 'Invoice 42\n\nTotal 100' });
  assert.deepEqual(await readAttachment(content, 'application/octet-stream', 'invoice'), { meta: { ...expected, filename: 'invoice', contentType: 'application/octet-stream' }, text: 'Invoice 42\n\nTotal 100' });
});

test('get_attachment 读不出文字时说明原因', async () => {
  const scan = await readAttachment(pdf(['q Q']));
  assert.equal(scan.text, '');
  assert.equal(scan.meta.pageCount, 1);
  assert.match(scan.meta.note, /扫描件/);
  assert.match((await readAttachment(Buffer.from('%PDF-1.4 broken'))).meta.note, /已损坏/);
});

test('解析恶意 PDF 期间，其他请求照常响应', async () => {
  const work = readAttachment(bomb(40));
  let done = false;
  void work.finally(() => (done = true));
  await new Promise((r) => setTimeout(r, 500));
  let slowest = 0;
  let count = 0;
  while (!done) {
    const t = performance.now();
    assert.equal((await fetch(`${env.base}/healthz`)).status, 200);
    slowest = Math.max(slowest, performance.now() - t);
    count++;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(count > 5, '解析期间一直在发请求');
  assert.ok(slowest < 1000, `最慢的请求用了 ${Math.round(slowest)} ms`);
  assert.equal((await work).text, '');
});
