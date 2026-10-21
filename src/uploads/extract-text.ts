import { inflateRawSync } from 'node:zlib';

/** Most text a single document contributes (about 25k tokens); the rest is cut with a note. */
export const MAX_EXTRACTED_CHARS = 100_000;
// Zip-bomb guard: no single entry inside a .docx/.xlsx/.pptx may inflate past this
const MAX_ENTRY_BYTES = 30 * 1024 * 1024;

/**
 * Minimal zip reader for Office files (they are zip archives of XML). Reads the central
 * directory, so it handles files written with data descriptors too. Stored and deflated only.
 */
export function readZip(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  // End of central directory record: at the end, before an optional comment (max 64 KB)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a valid zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) entries.set(name, raw);
    else if (method === 8) entries.set(name, inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES }));
  }
  return entries;
}

const decodeXml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

const stripTags = (xml: string) => decodeXml(xml.replace(/<[^>]+>/g, ''));

const tidy = (s: string) =>
  s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Natural order for word/slide1.xml, slide2.xml ... slide10.xml */
const byNumber = (a: string, b: string) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

function docxText(zip: Map<string, Buffer>): string {
  const xml = zip.get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('No document body found');
  return tidy(
    stripTags(
      xml
        .replace(/<w:tab\/>/g, '\t')
        .replace(/<w:br[^>]*\/>/g, '\n')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<\/w:tc>/g, ' | ')
        .replace(/<\/w:tr>/g, '\n'),
    ),
  );
}

function pptxText(zip: Map<string, Buffer>): string {
  const slides = [...zip.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort(byNumber);
  if (!slides.length) throw new Error('No slides found');
  return slides
    .map((k, i) => `Slide ${i + 1}:\n${tidy(stripTags(zip.get(k)!.toString('utf8').replace(/<\/a:p>/g, '\n')))}`)
    .join('\n\n');
}

function xlsxText(zip: Map<string, Buffer>): string {
  const shared: string[] = [];
  const sst = zip.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(stripTags(m[1]));

  const names = [...(zip.get('xl/workbook.xml')?.toString('utf8') ?? '').matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) =>
    decodeXml(m[1]),
  );
  const sheets = [...zip.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort(byNumber);
  if (!sheets.length) throw new Error('No sheets found');

  return sheets
    .map((k, i) => {
      const rows: string[] = [];
      for (const row of zip.get(k)!.toString('utf8').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells: string[] = [];
        for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = c[1];
          const body = c[2] ?? '';
          const type = attrs.match(/\bt="([^"]+)"/)?.[1];
          const value = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
          let text = '';
          if (type === 's' && value !== undefined) text = shared[Number(value)] ?? '';
          else if (type === 'inlineStr') text = stripTags(body);
          else if (value !== undefined) text = decodeXml(value);
          cells.push(/[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
        }
        while (cells.length && !cells[cells.length - 1]) cells.pop();
        if (cells.length) rows.push(cells.join(','));
      }
      return `Sheet "${names[i] ?? `Sheet${i + 1}`}" (CSV):\n${rows.join('\n')}`;
    })
    .join('\n\n');
}

/** Plain-text formats, read as UTF-8 */
export const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'log', 'yaml', 'yml', 'ini', 'sql',
  'js', 'jsx', 'ts', 'tsx', 'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift',
  'kt', 'sh', 'css', 'scss', 'vue', 'dart', 'r',
]);
export const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx']);

/** The text of a document, capped at MAX_EXTRACTED_CHARS. Throws when the file can't be read. */
export function extractText(buf: Buffer, extension: string): string {
  let text: string;
  if (TEXT_EXTENSIONS.has(extension)) {
    text = buf.toString('utf8').replace(/^﻿/, '');
    if (text.includes('\u0000')) throw new Error('This looks like a binary file, not text');
  } else if (OFFICE_EXTENSIONS.has(extension)) {
    const zip = readZip(buf);
    text = extension === 'docx' ? docxText(zip) : extension === 'pptx' ? pptxText(zip) : xlsxText(zip);
  } else {
    throw new Error(`Unsupported document type .${extension}`);
  }
  if (text.length > MAX_EXTRACTED_CHARS) {
    text = `${text.slice(0, MAX_EXTRACTED_CHARS)}\n\n[... the rest of this document was cut because it is very long]`;
  }
  return text;
}
