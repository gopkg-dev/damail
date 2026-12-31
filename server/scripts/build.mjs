import { cpSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import { releaseInfo } from '../../web/scripts/release-info.mjs';

// 和网页使用同一份标签或 Docker 构建时的 release.json。服务端只需要版本和提交号。
const { version, commit } = releaseInfo();
await build({
  // pdf-worker 由 src/lib/pdf-text.ts 作为独立线程加载，要单独成一个文件
  entryPoints: { index: 'src/index.ts', 'pdf-worker': 'src/lib/pdf-worker.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  define: { __DAMAIL_BUILD__: JSON.stringify({ version, commit }) },
});

// 没有内嵌字体的中文、日文、韩文 PDF 要用这些编码表提取文字
const cmaps = path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'cmaps');
rmSync('dist/cmaps', { recursive: true, force: true });
cpSync(cmaps, 'dist/cmaps', { recursive: true });
