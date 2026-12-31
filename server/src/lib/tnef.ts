import { detectMimeType } from 'nodemailer/lib/mime-funcs';

/**
 * 从 Outlook 的 winmail.dat（TNEF，MS-OXTNEF）里取出原始附件。
 * 只取普通文件：正文（RTF）、内嵌的 Outlook 邮件和 OLE 对象不处理，遇到后两种 complete 为 false。
 * 内容来自外部邮件：所有长度都先核对再读，数据损坏或被截断时返回已经完整取出的文件。
 */

const SIGNATURE = 0x223e9f78;
const HEADER = 6;
/** level(1) + id(4) + length(4) */
const ATTR_HEADER = 9;
const MAX_FILES = 500;

// 属性 ID 的低 16 位；高 16 位是数据类型，不同程序写的不完全一致，不参与比较
const ATT_OEM_CODEPAGE = 0x9007;
const ATT_ATTACH_REND_DATA = 0x9002;
const ATT_ATTACH_TITLE = 0x8010;
const ATT_ATTACH_DATA = 0x800f;
const ATT_ATTACHMENT = 0x9005;

const PR_DISPLAY_NAME = 0x3001;
const PR_ATTACH_DATA = 0x3701;
const PR_ATTACH_FILENAME = 0x3704;
const PR_ATTACH_METHOD = 0x3705;
const PR_ATTACH_LONG_FILENAME = 0x3707;
const PR_ATTACH_MIME_TAG = 0x370e;
const PR_ATTACH_CONTENT_ID = 0x3712;

const PT_LONG = 0x03;
const PT_STRING8 = 0x1e;
const PT_UNICODE = 0x1f;
const PT_BINARY = 0x102;
/** 单个值占用的字节数（已按 4 字节补齐） */
const FIXED_SIZE: Record<number, number> = {
  0x02: 4, // short
  [PT_LONG]: 4,
  0x04: 4, // float
  0x05: 8, // double
  0x06: 8, // currency
  0x07: 8, // apptime
  0x0a: 4, // error
  0x0b: 4, // boolean
  0x14: 8, // int64
  0x40: 8, // systime
  0x48: 16, // guid
};
const VARIABLE = new Set([0x0d, PT_STRING8, PT_UNICODE, PT_BINARY]);
const ATTACH_BY_VALUE = 1;

const ENCODINGS: Record<number, string> = { 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 54936: 'gb18030' };

export type TnefFile = { filename: string | null; contentType: string; cid: string | null; content: Buffer };
export type TnefResult = {
  files: TnefFile[];
  /** 里面的附件全部取出来了；false 时原来的 winmail.dat 里还有没取出的内容 */
  complete: boolean;
};

type Prop = { type: number; value: Buffer };
type Pending = { title: Buffer | null; data: Buffer | null; props: Map<number, Prop> };

class Truncated extends Error {}

class Reader {
  pos = 0;
  constructor(readonly buf: Buffer) {}
  get left() {
    return this.buf.length - this.pos;
  }
  take(n: number): Buffer {
    if (n > this.left) throw new Truncated();
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u32() {
    return this.take(4).readUInt32LE();
  }
  /** 取 n 字节，再跳过补齐到 4 字节的部分（末尾缺了补齐字节也接受） */
  padded(n: number) {
    const out = this.take(n);
    this.pos = Math.min(this.pos + ((4 - (n % 4)) % 4), this.buf.length);
    return out;
  }
}

/** attAttachment 里的 MAPI 属性。只保留第一个值；命名属性和我们无关，跳过。没读完返回 false，已读到的仍可用 */
function readProps(buf: Buffer, into: Map<number, Prop>): boolean {
  try {
    parseProps(buf, into);
    return true;
  } catch (err) {
    if (err instanceof Truncated) return false;
    throw err;
  }
}

function parseProps(buf: Buffer, into: Map<number, Prop>) {
  const r = new Reader(buf);
  for (let n = r.u32(); n > 0; n--) {
    const tag = r.u32();
    const id = tag >>> 16;
    const multi = (tag & 0x1000) !== 0;
    const type = tag & 0xefff;
    if (id >= 0x8000) {
      r.take(16);
      if (r.u32() === 0) r.take(4);
      else r.padded(r.u32());
    }
    const variable = VARIABLE.has(type);
    const size = FIXED_SIZE[type];
    // 类型不认识就不知道有多长，后面的都读不了
    if (!variable && !size) throw new Truncated();
    for (let i = 0, count = variable || multi ? r.u32() : 1; i < count; i++) {
      const value = variable ? r.padded(r.u32()) : r.take(size!);
      if (i === 0 && id < 0x8000) into.set(id, { type, value });
    }
  }
}

function decodeText(buf: Buffer, codepage: number): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    // 不是 UTF-8，按邮件声明的代码页解码
  }
  const label = ENCODINGS[codepage] ?? (codepage >= 1250 && codepage <= 1258 ? `windows-${codepage}` : 'windows-1252');
  return new TextDecoder(label).decode(buf);
}

function textProp(p: Prop | undefined, codepage: number): string | null {
  if (!p || (p.type !== PT_STRING8 && p.type !== PT_UNICODE)) return null;
  const text = p.type === PT_UNICODE ? p.value.subarray(0, p.value.length & ~1).toString('utf16le') : decodeText(p.value, codepage);
  return text.split('\0')[0]!.trim() || null;
}

/** 有的程序会写完整路径，只留文件名 */
const baseName = (name: string | null) => name?.split(/[\\/]/).pop()?.trim() || null;

function toFile({ title, data, props }: Pending, codepage: number): TnefFile | null {
  const method = props.get(PR_ATTACH_METHOD);
  if (method?.type === PT_LONG && method.value.readUInt32LE() !== ATTACH_BY_VALUE) return null;
  const bin = props.get(PR_ATTACH_DATA);
  const content = data?.length ? data : bin?.type === PT_BINARY ? bin.value : data;
  if (!content) return null;
  // attAttachTitle 和 PR_ATTACH_FILENAME 可能是 8.3 短文件名，先用长文件名
  const filename =
    baseName(textProp(props.get(PR_ATTACH_LONG_FILENAME), codepage)) ??
    baseName(title && textProp({ type: PT_STRING8, value: title }, codepage)) ??
    baseName(textProp(props.get(PR_ATTACH_FILENAME), codepage)) ??
    baseName(textProp(props.get(PR_DISPLAY_NAME), codepage));
  const mime = textProp(props.get(PR_ATTACH_MIME_TAG), codepage)?.toLowerCase();
  return {
    filename,
    contentType: mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : filename ? detectMimeType(filename) : 'application/octet-stream',
    cid: textProp(props.get(PR_ATTACH_CONTENT_ID), codepage)?.replace(/^<|>$/g, '') || null,
    content,
  };
}

/** 声明的类型或文件名像 winmail.dat；是不是真的 TNEF 由 decodeTnef 看文件头 */
export function isTnef(a: { contentType?: string | null; filename?: string | null }): boolean {
  return /^application\/(vnd\.)?ms-tnef$/i.test(a.contentType ?? '') || /^win(mail)?\.dat$/i.test(a.filename ?? '');
}

/** 不是 TNEF 时返回 null */
export function decodeTnef(buf: Buffer): TnefResult | null {
  if (buf.length < HEADER || buf.readUInt32LE() !== SIGNATURE) return null;
  const r = new Reader(buf);
  r.take(HEADER);
  const pending: Pending[] = [];
  let codepage = 1252;
  let complete = true;
  try {
    // 末尾不够一个属性头的零头是补齐字节
    while (r.left >= ATTR_HEADER) {
      r.take(1);
      const id = r.u32() & 0xffff;
      const value = r.take(r.u32());
      // 校验和：有的程序写得不对，不核对；最后一个属性缺了它也不影响内容
      r.pos = Math.min(r.pos + 2, buf.length);
      if (id === ATT_OEM_CODEPAGE && value.length >= 4) codepage = value.readUInt32LE();
      if (id === ATT_ATTACH_REND_DATA) {
        if (pending.length >= MAX_FILES) throw new Truncated();
        pending.push({ title: null, data: null, props: new Map() });
      }
      const current = pending.at(-1);
      if (!current) continue;
      if (id === ATT_ATTACH_TITLE) current.title = value;
      else if (id === ATT_ATTACH_DATA) current.data = value;
      else if (id === ATT_ATTACHMENT && !readProps(value, current.props)) complete = false;
    }
  } catch (err) {
    if (!(err instanceof Truncated)) throw err;
    complete = false;
  }
  const files: TnefFile[] = [];
  for (const p of pending) {
    const file = toFile(p, codepage);
    if (file) files.push(file);
    else complete = false;
  }
  return { files, complete };
}
