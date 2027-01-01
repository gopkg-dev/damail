import { parentPort, workerData } from 'node:worker_threads';
// @ts-expect-error 这个文件没有类型声明，只需要把它交给 PDF.js
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfJob, PdfMessage } from './pdf-text.js';

/**
 * 在独立线程里提取一个 PDF 的文字，读到一段发一段，由 pdf-text.ts 计时、限制内存，超限时直接终止这个线程。
 * 只从那里启动。生产构建里它是单独的 dist/pdf-worker.js
 */

// 本来就在独立线程里，让 PDF.js 直接在这里解析，不再另外加载 worker 文件
(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;

const { data, cMapUrl, maxChars } = workerData as PdfJob;
const send = (m: PdfMessage) => parentPort!.postMessage(m);

async function extract() {
  // 没有内嵌字体的中文 PDF 要靠 CMap 才能把编码换成文字
  const doc = await getDocument({ data, cMapUrl, cMapPacked: true, verbosity: 0 }).promise;
  send({ type: 'pages', count: doc.numPages });
  let left = maxChars;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const reader = page.streamTextContent().getReader();
    let empty = true;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = (value.items as { str?: string; hasEOL?: boolean }[]).map((i) => (i.str ?? '') + (i.hasEOL ? '\n' : '')).join('')
        // 有的 PDF（如 Stripe 发票）把连字符的文字对照写成了空字符，换成 � 才看得出这里少了字
        .replaceAll('\0', '\ufffd');
      if (!text) continue;
      const chunk = empty && left < maxChars ? `\n\n${text}` : text;
      empty = false;
      send({ type: 'text', text: chunk.slice(0, left) });
      left -= chunk.length;
      if (left < 0) return send({ type: 'end', reason: 'limit' });
    }
    page.cleanup();
  }
  send({ type: 'end', reason: null });
}

extract().catch((err: unknown) => {
  send({ type: 'end', reason: (err as Error)?.name === 'PasswordException' ? 'encrypted' : 'damaged' });
});
