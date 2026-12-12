import { access, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const site = 'https://damail.app';
const source = fileURLToPath(new URL('../src/content/docs/', import.meta.url));
const dist = new URL('../dist/', import.meta.url);
const locales = [
  { dir: 'docs', title: 'English documentation' },
  { dir: 'zh/docs', title: '简体中文文档' },
];

const intro = `# DaMail

> DaMail is a self-hosted mail hub with private per-user mailboxes, MCP and a REST API. DaMail 是自托管邮件中枢，提供按用户隔离的邮箱、MCP 和 REST API。`;

function attribute(attrs, name) {
  return attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
}

function plainProse(prose) {
  // 文档首页使用 Starlight 的卡片。保留标题、链接和正文，并将提示块转为 Markdown。
  return prose
    .replace(/^import .* from ['"]@astrojs\/starlight\/components['"];?\n/gm, '')
    .replace(/^[ \t]*<\/?CardGrid>\n?/gm, '')
    .replace(/^[ \t]*<Card ([^>]+)>\s*([\s\S]*?)\s*<\/Card>[ \t]*$/gm,
      (_, attrs, body) => `- **${attribute(attrs, 'title')}** — ${body.replace(/\n[ \t]+/g, '\n  ')}`)
    .replace(/^[ \t]*<LinkCard ([^>]+)\/>[ \t]*$/gm,
      (_, attrs) => `- [${attribute(attrs, 'title')}](${attribute(attrs, 'href')}) — ${attribute(attrs, 'description')}`)
    .replace(/^:::(note|tip|caution|danger)(?:\[([^\]]+)\])?[ \t]*$/gm,
      (_, kind, title) => `**${title ?? kind}**\n`)
    .replace(/^:::[ \t]*$/gm, '');
}

function mapProse(body, transform) {
  // 代码块须原样保留，避免清理步骤误改 shell、JSON 或 HTTP 示例。
  let offset = 0;
  let result = '';
  for (const block of body.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm)) {
    result += transform(body.slice(offset, block.index)) + block[0];
    offset = block.index + block[0].length;
  }
  return result + transform(body.slice(offset));
}

async function readPage(file, directory) {
  const relative = path.relative(source, path.join(directory, file)).split(path.sep).join('/');
  const raw = (await readFile(path.join(directory, file), 'utf8')).replace(/\r\n/g, '\n');
  const [, frontmatter, body] = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  // 当前文档的标题和描述均为单行标量，缺失时让构建失败。
  const title = frontmatter?.match(/^title: +(.+)$/m)?.[1];
  const description = frontmatter?.match(/^description: +(.+)$/m)?.[1];
  if (!title || !description) throw new Error(`缺少文档标题或描述：${relative}`);

  const route = relative.replace(/\.(md|mdx)$/, '').replace(/\/index$/, '');
  const html = `${site}/${route}/`;
  const markdown = `${route}/index.md`;
  await access(new URL(`${route}/index.html`, dist));
  const prose = mapProse(body, plainProse).trim();
  await writeFile(new URL(markdown, dist), `# ${title}\n\n${prose}\n`);
  return { title, description, html, markdown: `${site}/${markdown}`, body: prose };
}

const indexSections = [];
const fullSections = [];
for (const { dir, title } of locales) {
  const directory = path.join(source, dir);
  const files = (await readdir(directory, { recursive: true })).filter((file) => /\.mdx?$/.test(file)).sort();
  const pages = await Promise.all(files.map((file) => readPage(file, directory)));
  indexSections.push(`## ${title}\n\n${pages.map((p) => `- [${p.title}](${p.markdown}): ${p.description}`).join('\n')}`);
  fullSections.push(...pages.map((p) => `## ${p.title}\n\n<${p.html}>\n\n${mapProse(p.body, (prose) => prose.replace(/^#{1,5}(?= )/gm, '$&#'))}`));
}

await Promise.all([
  writeFile(new URL('llms.txt', dist), `${intro}\n\n## Full documentation / 完整文档\n\n- [DaMail documentation (English and 中文)](${site}/llms-full.txt): All pages in one Markdown file.\n\n${indexSections.join('\n\n')}\n`),
  writeFile(new URL('llms-full.txt', dist), `${intro}\n\n${fullSections.join('\n\n')}\n`),
]);
