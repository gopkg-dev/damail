import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

/**
 * 提取 PDF 里的文字。附件由发件人控制，几十 KB 的文件就能展开成几百 MB、解析几十秒，
 * 所以每个文件在单独的线程里解析，超时或内存超限就终止线程，不影响其他请求。
 */

export type PdfJob = { data: Uint8Array; cMapUrl: string; maxChars: number };
export type PdfMessage =
  | { type: 'pages'; count: number }
  | { type: 'text'; text: string }
  | { type: 'end'; reason: 'limit' | 'encrypted' | 'damaged' | null };

export type PdfStop = 'limit' | 'encrypted' | 'damaged' | 'timeout' | 'memory' | 'too_large' | 'busy';
export type PdfText = {
  /** 停下之前已经读到的文字 */
  text: string;
  pageCount: number | null;
  /** 没有读完的原因，读完了是 null */
  stopped: PdfStop | null;
};

export const PDF_LIMITS = {
  bytes: 25 * 1024 * 1024,
  chars: 100_000,
  timeoutMs: 10_000,
  /** 解析期间整个进程允许增加的内存 */
  memoryBytes: 512 * 1024 * 1024,
  /** 一次只解析一个，其余排队 */
  queue: 8,
  waitMs: 20_000,
};
const MEMORY_CHECK_MS = 50;

// 开发和测试直接运行 .ts；构建后 worker 和 CMap 在 dist 里，和 index.js 同一个目录
const fromSource = import.meta.url.endsWith('.ts');
const workerUrl = new URL(fromSource ? './pdf-worker.ts' : './pdf-worker.js', import.meta.url);
const cMapDir = () =>
  fromSource ? path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'cmaps') : fileURLToPath(new URL('./cmaps', import.meta.url));

/** 文件头在开头 1 KB 内就算，发件方标的类型常常不准（octet-stream 等） */
export const isPdf = (content: Buffer) => content.subarray(0, 1024).includes('%PDF-');

let running = false;
const waiters: Array<() => void> = [];

/** 排队取得名额；人太多或等太久返回 false */
function acquire(limits: typeof PDF_LIMITS): Promise<boolean> {
  if (!running) {
    running = true;
    return Promise.resolve(true);
  }
  if (waiters.length >= limits.queue) return Promise.resolve(false);
  return new Promise((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.splice(waiters.indexOf(grant), 1);
      resolve(false);
    }, limits.waitMs);
    waiters.push(grant);
  });
}

/** 有人在等就把名额直接交给下一个 */
function release() {
  const next = waiters.shift();
  if (next) next();
  else running = false;
}

export async function readPdfText(content: Buffer, overrides: Partial<typeof PDF_LIMITS> = {}): Promise<PdfText> {
  const limits = { ...PDF_LIMITS, ...overrides };
  const none = { text: '', pageCount: null };
  if (content.length > limits.bytes) return { ...none, stopped: 'too_large' };
  if (!(await acquire(limits))) return { ...none, stopped: 'busy' };
  try {
    return await parse(content, limits);
  } finally {
    release();
  }
}

async function parse(content: Buffer, limits: typeof PDF_LIMITS): Promise<PdfText> {
  // 复制一份再转移给线程：Buffer 可能和别的数据共用内存
  const data = new Uint8Array(content);
  const job: PdfJob = { data, cMapUrl: `${cMapDir()}${path.sep}`, maxChars: limits.chars };
  const before = process.memoryUsage.rss();
  const worker = new Worker(workerUrl, {
    workerData: job,
    transferList: [data.buffer],
    // 解析不可信的文件，不把环境变量里的密钥带进去
    env: {},
    // PDF.js 加载时会提示缺少画布模块，提取文字用不到；出错走下面的 error 事件
    stdout: true,
    stderr: true,
    // 只限制 JS 堆；解压出来的数据在堆外，靠下面检查整个进程的内存
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const result: PdfText = { text: '', pageCount: null, stopped: null };
  const timers: NodeJS.Timeout[] = [];
  try {
    result.stopped = await new Promise<PdfStop | null>((resolve) => {
      worker.on('message', (m: PdfMessage) => {
        if (m.type === 'pages') result.pageCount = m.count;
        else if (m.type === 'text') result.text += m.text;
        else resolve(m.reason);
      });
      worker.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ERR_WORKER_OUT_OF_MEMORY') return resolve('memory');
        console.warn('[pdf] 解析线程出错：', err.message);
        resolve('damaged');
      });
      worker.on('exit', () => resolve('damaged'));
      timers.push(
        setTimeout(() => resolve('timeout'), limits.timeoutMs),
        setInterval(() => process.memoryUsage.rss() - before > limits.memoryBytes && resolve('memory'), MEMORY_CHECK_MS),
      );
    });
  } finally {
    for (const t of timers) clearTimeout(t);
    await worker.terminate();
  }
  return result;
}
