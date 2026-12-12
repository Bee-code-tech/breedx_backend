import type { Part } from '@google/genai';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { PDFDocument } from 'pdf-lib';
import { BACKGROUND_ENGINE } from '../../config/models';
import { PageUnit } from '../../types/library';
import { generate, TokenCount, ZERO_TOKENS, addTokens } from './vertex';

/** A material's text, one entry per page (or slide, or section). Pages count from 1. */
export interface ExtractedText {
  unit: PageUnit;
  pages: string[];
  /** The PDF's own bookmarks, if it has them: a strong hint for the topic map. */
  outline: { title: string; page: number }[];
  tokens: TokenCount;
  /** Scanned pages read with the AI, for the student's monthly usage. */
  scanned?: number;
}

/**
 * Bumped when the readers learn to read more (e.g. pictures on slides), so a
 * file that had "no text" under an older reader is tried once more.
 */
export const READER_VERSION = 2;

export class UnsupportedFileError extends Error {
  constructor(extension: string) {
    super(`Reading .${extension || 'unknown'} files isn't supported yet`);
  }
}

// A page with less text than this is treated as a scan and read by the AI
const SCANNED_BELOW = 40;
// Most scanned pages read per file, to keep one huge scan from costing too much
const MAX_SCANNED_PAGES = 400;
const SCAN_BATCH = 10;
const SCAN_PARALLEL = 3;
// Text files without real pages are split into sections about this long
const SECTION_CHARS = 3000;

const CONTENT_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
};

/** A photo of notes, a whiteboard or a handout: the AI writes out what's on it. */
const readImage = async (
  buffer: Buffer,
  mimeType: string,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExtractedText> => {
  onProgress(0, 1);
  const result = await generate({
    engine: BACKGROUND_ENGINE,
    temperature: 0,
    signal,
    prompt: [
      { inlineData: { mimeType, data: buffer.toString('base64') } },
      {
        text:
          "This is a photo of a student's study material (notes, a whiteboard, a slide or a handout). " +
          'Write out all the text exactly, keeping headings, lists and equations. Describe diagrams, charts or ' +
          'tables in one short line in [square brackets]. Write [blank] if there is no study content. Output nothing else.',
      },
    ],
  });
  onProgress(1, 1);
  const text = tidy(result.text).replace(/^\[blank\]$/i, '');
  return { unit: 'page', pages: [text], outline: [], tokens: result.tokens, scanned: 1 };
};

const KNOWN = new Set(['pdf', 'pptx', 'docx', 'png', 'jpg', 'jpeg', 'webp', 'heic', 'txt', 'md', 'doc', 'ppt']);

/** What the bytes say the file is, whatever it's called. */
const sniff = (buffer: Buffer, fileName: string): string => {
  const head = buffer.subarray(0, 12);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') return 'png';
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpg';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (head.subarray(4, 12).toString('latin1').startsWith('ftyphei')) return 'heic';
  // Word and PowerPoint files are zip archives; the parts inside say which
  if (head[0] === 0x50 && head[1] === 0x4b) {
    const listing = buffer.subarray(0, Math.min(buffer.length, 64 * 1024)).toString('latin1');
    if (listing.includes('word/')) return 'docx';
    if (listing.includes('ppt/')) return 'pptx';
    const named = fileName.toLowerCase().split('.').pop();
    if (named === 'docx' || named === 'pptx') return named;
  }
  return '';
};

/**
 * The file's real type. A display name can have a stray dot ("CHM 101. Notes")
 * or no extension at all, so the bytes come first, then a known extension in
 * the name, then the content type.
 */
const extensionFor = (fileName: string, contentType: string, buffer?: Buffer) => {
  const fromBytes = buffer ? sniff(buffer, fileName) : '';
  if (fromBytes) return fromBytes;
  const parts = fileName.toLowerCase().split('.');
  const fromName = parts.length > 1 ? parts.pop() ?? '' : '';
  if (KNOWN.has(fromName)) return fromName;
  return CONTENT_TYPES[contentType] || fromName || '';
};

const tidy = (text: string) =>
  text
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** Splits long text into sections at paragraph breaks, for files that have no pages. */
const toSections = (text: string): string[] => {
  const sections: string[] = [];
  let current = '';
  for (const paragraph of tidy(text).split(/\n\n+/)) {
    if (current && current.length + paragraph.length > SECTION_CHARS) {
      sections.push(current);
      current = '';
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  if (current) sections.push(current);
  return sections.length ? sections : [''];
};

// unpdf is an ES module; this loads it from our CommonJS build without TypeScript rewriting it to require()
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function('name', 'return import(name)') as (name: string) => Promise<unknown>;

interface OutlineItem {
  title: string;
  dest: string | unknown[] | null;
  items: OutlineItem[];
}

interface PdfDocument {
  numPages: number;
  getOutline(): Promise<OutlineItem[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  destroy?(): Promise<void>;
  cleanup?(): Promise<unknown>;
}

interface Unpdf {
  getDocumentProxy(data: Uint8Array): Promise<PdfDocument>;
  extractText(pdf: PdfDocument, options: { mergePages: false }): Promise<{ totalPages: number; text: string[] }>;
}

const readOutline = async (pdf: PdfDocument): Promise<ExtractedText['outline']> => {
  const outline: ExtractedText['outline'] = [];
  const walk = async (items: OutlineItem[], depth: number) => {
    for (const item of items) {
      if (outline.length >= 300) return;
      try {
        const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
        if (Array.isArray(dest) && dest[0]) {
          outline.push({ title: `${'  '.repeat(depth)}${item.title.trim()}`, page: (await pdf.getPageIndex(dest[0])) + 1 });
        }
      } catch {
        // A broken bookmark is skipped; the AI maps the file either way
      }
      if (depth < 2 && item.items?.length) await walk(item.items, depth + 1);
    }
  };
  try {
    await walk((await pdf.getOutline()) ?? [], 0);
  } catch {
    return [];
  }
  return outline;
};

/** Reads scanned pages by sending them to the AI as small PDFs, a few batches at a time. */
const readScannedPages = async (
  buffer: Buffer,
  pageNumbers: number[],
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ texts: Map<number, string>; tokens: TokenCount }> => {
  const source = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const batches: number[][] = [];
  for (let i = 0; i < pageNumbers.length; i += SCAN_BATCH) batches.push(pageNumbers.slice(i, i + SCAN_BATCH));

  const texts = new Map<number, string>();
  let tokens = ZERO_TOKENS;
  let done = 0;

  const readBatch = async (batch: number[]) => {
    const part = await PDFDocument.create();
    const copied = await part.copyPages(source, batch.map((page) => page - 1));
    copied.forEach((page) => part.addPage(page));
    const data = Buffer.from(await part.save()).toString('base64');

    const result = await generate({
      engine: BACKGROUND_ENGINE,
      temperature: 0,
      signal,
      prompt: [
        { inlineData: { mimeType: 'application/pdf', data } },
        {
          text:
            `These are ${batch.length} pages of a student's study material. Write out all the text on each page exactly, ` +
            'keeping headings, lists and equations. Describe diagrams or tables in one short line in [square brackets]. ' +
            `Start each page with a line "=== PAGE n ===", n from 1 to ${batch.length}. Write [blank] for an empty page. ` +
            'Output nothing else.',
        },
      ],
    });

    const pieces = result.text.split(/^=== PAGE (\d+) ===\s*$/m);
    for (let i = 1; i < pieces.length; i += 2) {
      const page = batch[Number(pieces[i]) - 1];
      const text = tidy(pieces[i + 1] ?? '').replace(/^\[blank\]$/i, '');
      if (page) texts.set(page, text);
    }
    tokens = addTokens(tokens, result.tokens);
    done += batch.length;
    onProgress(done, pageNumbers.length);
  };

  for (let i = 0; i < batches.length; i += SCAN_PARALLEL) {
    await Promise.all(
      batches.slice(i, i + SCAN_PARALLEL).map((batch) =>
        readBatch(batch).catch((error) => {
          if (signal?.aborted) throw error;
          // Those pages stay as they were (little or no text); the rest still count
          console.error(`Reading scanned pages ${batch.join(', ')} failed:`, error);
          done += batch.length;
          onProgress(done, pageNumbers.length);
        })
      )
    );
  }
  return { texts, tokens };
};

const readPdf = async (
  buffer: Buffer,
  onScanProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExtractedText> => {
  const { getDocumentProxy, extractText } = (await importModule('unpdf')) as Unpdf;
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  try {
    const { text } = await extractText(pdf, { mergePages: false });
    const pages = text.map(tidy);
    const outline = await readOutline(pdf);

    const scanned = pages
      .map((page, index) => ({ page: index + 1, length: page.length }))
      .filter((page) => page.length < SCANNED_BELOW)
      .slice(0, MAX_SCANNED_PAGES)
      .map((page) => page.page);

    let tokens = ZERO_TOKENS;
    if (scanned.length) {
      // Photo pages are a bonus: if reading them fails, the text pages still make the file usable
      try {
        const result = await readScannedPages(buffer, scanned, onScanProgress, signal);
        result.texts.forEach((value, page) => {
          if (value.length > pages[page - 1].length) pages[page - 1] = value;
        });
        tokens = result.tokens;
      } catch (error) {
        if (signal?.aborted) throw error;
        console.error(`Reading ${scanned.length} scanned page(s) failed; using the text pages:`, error);
      }
    }
    return { unit: 'page', pages, outline, tokens, scanned: scanned.length };
  } finally {
    // Frees the parsed document's memory
    await (pdf.destroy ?? pdf.cleanup)?.call(pdf).catch(() => undefined);
  }
};

const decodeXml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

// A slide with pictures and less typed text than this has the AI read its pictures
const SLIDE_TEXT_BELOW = 200;
// Pictures read per slide (the biggest), and the most picture bytes sent in one request
const SLIDE_IMAGES_MAX = 4;
const SLIDE_BATCH = 8;
const SLIDE_BATCH_BYTES = 12 * 1024 * 1024;
// One picture bigger than this is skipped (the AI request has a size limit)
const SLIDE_IMAGE_MAX_BYTES = 6 * 1024 * 1024;

/** Picture types the AI can read; others (EMF, WMF, TIFF, GIF) are skipped. */
const SLIDE_IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

interface SlidePicture {
  mimeType: string;
  data: Buffer;
}

interface Slide {
  number: number;
  text: string;
  pictures: SlidePicture[];
}

/** The text of every <a:t> run, one line per paragraph. */
const textOfXml = (xml: string) =>
  tidy(
    xml
      .split('</a:p>')
      .map((paragraph) => [...paragraph.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map((match) => decodeXml(match[1])).join(''))
      .filter(Boolean)
      .join('\n')
  );

/** Resolves "../media/image1.png" against the folder of the part that points to it. */
const resolvePart = (from: string, target: string) => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = from.split('/').slice(0, -1);
  for (const piece of target.split('/')) {
    if (piece === '..') parts.pop();
    else if (piece && piece !== '.') parts.push(piece);
  }
  return parts.join('/');
};

/** A slide's relationships: id to the part it points to. */
const relationsOf = async (zip: JSZip, partName: string) => {
  const relsName = partName.replace(/([^/]+)$/, '_rels/$1.rels');
  const xml = (await zip.file(relsName)?.async('string')) ?? '';
  const relations = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(match[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(match[0])?.[1];
    if (id && target && !/TargetMode="External"/.test(match[0])) relations.set(id, resolvePart(partName, decodeXml(target)));
  }
  return relations;
};

/** Reads slides' pictures with the AI, a few slides per request. */
const readSlidePictures = async (
  slides: Slide[],
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<{ texts: Map<number, string>; tokens: TokenCount }> => {
  const batches: Slide[][] = [];
  let batch: Slide[] = [];
  let bytes = 0;
  for (const slide of slides) {
    const size = slide.pictures.reduce((sum, picture) => sum + picture.data.length, 0);
    if (batch.length && (batch.length >= SLIDE_BATCH || bytes + size > SLIDE_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(slide);
    bytes += size;
  }
  if (batch.length) batches.push(batch);

  const texts = new Map<number, string>();
  let tokens = ZERO_TOKENS;
  let done = 0;

  const readBatch = async (group: Slide[]) => {
    const prompt: Part[] = [];
    group.forEach((slide, index) => {
      prompt.push({ text: `=== SLIDE ${index + 1} ===${slide.text ? `\nTyped text on this slide:\n${slide.text}` : ''}` });
      for (const picture of slide.pictures) prompt.push({ inlineData: { mimeType: picture.mimeType, data: picture.data.toString('base64') } });
    });
    prompt.push({
      text:
        `These are ${group.length} slides of a student's study material, each marked "=== SLIDE n ===" and followed by its pictures. ` +
        'For each slide, write out all the text shown in its pictures exactly, keeping headings, lists and equations. ' +
        "Don't repeat the slide's typed text. Describe diagrams, charts or tables in one short line in [square brackets]. " +
        `Start each slide with a line "=== SLIDE n ===", n from 1 to ${group.length}. ` +
        'Write [blank] for a slide whose pictures hold no study content (logos, decoration, stock photos). Output nothing else.',
    });

    const result = await generate({ engine: BACKGROUND_ENGINE, temperature: 0, signal, prompt });
    const pieces = result.text.split(/^=== SLIDE (\d+) ===\s*$/m);
    for (let i = 1; i < pieces.length; i += 2) {
      const slide = group[Number(pieces[i]) - 1];
      const text = tidy(pieces[i + 1] ?? '').replace(/^\[blank\]$/i, '');
      if (slide && text) texts.set(slide.number, text);
    }
    tokens = addTokens(tokens, result.tokens);
    done += group.length;
    onProgress(done, slides.length);
  };

  for (let i = 0; i < batches.length; i += SCAN_PARALLEL) {
    await Promise.all(
      batches.slice(i, i + SCAN_PARALLEL).map((group) =>
        readBatch(group).catch((error) => {
          if (signal?.aborted) throw error;
          // Those slides keep their typed text; the rest still count
          console.error(`Reading pictures on slides ${group.map((slide) => slide.number).join(', ')} failed:`, error);
          done += group.length;
          onProgress(done, slides.length);
        })
      )
    );
  }
  return { texts, tokens };
};

/**
 * Slides are read for their typed text (free). A slide that is mostly pictures,
 * like a Canva export where each slide is one image, has the AI read them.
 */
const readPptx = async (
  buffer: Buffer,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExtractedText> => {
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files)
    .map((name) => ({ name, number: Number(/^ppt\/slides\/slide(\d+)\.xml$/.exec(name)?.[1]) }))
    .filter((slide) => slide.number)
    .sort((a, b) => a.number - b.number);

  const slides: Slide[] = [];
  for (const [index, { name }] of names.entries()) {
    const xml = await zip.files[name].async('string');
    const relations = await relationsOf(zip, name);

    // SmartArt keeps its words in a separate part the slide points to
    let text = textOfXml(xml);
    for (const match of xml.matchAll(/<dgm:relIds\b[^>]*\br:dm="([^"]+)"/g)) {
      const part = relations.get(match[1]);
      const diagram = part ? await zip.file(part)?.async('string') : undefined;
      if (diagram) text = tidy(`${text}\n${textOfXml(diagram)}`);
    }

    const pictures: SlidePicture[] = [];
    if (text.length < SLIDE_TEXT_BELOW) {
      const seen = new Set<string>();
      for (const match of xml.matchAll(/<a:blip\b[^>]*\br:embed="([^"]+)"/g)) {
        const part = relations.get(match[1]);
        const mimeType = SLIDE_IMAGE_TYPES[part?.split('.').pop()?.toLowerCase() ?? ''];
        if (!part || !mimeType || seen.has(part)) continue;
        seen.add(part);
        const data = await zip.file(part)?.async('nodebuffer');
        if (data && data.length > 2048 && data.length <= SLIDE_IMAGE_MAX_BYTES) pictures.push({ mimeType, data });
      }
      pictures.sort((a, b) => b.data.length - a.data.length).splice(SLIDE_IMAGES_MAX);
    }
    // Slides keep their order even if the files skip a number
    slides.push({ number: index + 1, text, pictures });
  }

  const pages = slides.map((slide) => slide.text);
  const toRead = slides.filter((slide) => slide.pictures.length).slice(0, MAX_SCANNED_PAGES);
  let tokens = ZERO_TOKENS;
  if (toRead.length) {
    // Pictures are a bonus: if reading them fails, the typed text still makes the file usable
    try {
      const result = await readSlidePictures(toRead, onProgress, signal);
      result.texts.forEach((value, number) => {
        pages[number - 1] = tidy(`${pages[number - 1]}\n\n${value}`);
      });
      tokens = result.tokens;
    } catch (error) {
      if (signal?.aborted) throw error;
      console.error(`Reading pictures on ${toRead.length} slide(s) failed; using the typed text:`, error);
    }
  }
  return { unit: 'slide', pages, outline: [], tokens, scanned: toRead.length };
};

/**
 * Pulls the text out of a stored file, page by page. Text PDFs, Word, slides
 * and plain text are read for free; only scanned PDF pages, picture slides and
 * photos use the AI.
 */
export const extractText = async (
  buffer: Buffer,
  fileName: string,
  contentType: string,
  onScanProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<ExtractedText> => {
  const extension = extensionFor(fileName, contentType, buffer);
  switch (extension) {
    case 'pdf':
      return readPdf(buffer, onScanProgress, signal);
    case 'pptx':
      return readPptx(buffer, onScanProgress, signal);
    case 'docx': {
      const { value } = await mammoth.extractRawText({ buffer });
      return { unit: 'section', pages: toSections(value), outline: [], tokens: ZERO_TOKENS };
    }
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'webp':
    case 'heic':
      return readImage(buffer, IMAGE_TYPES[extension], onScanProgress, signal);
    case 'txt':
    case 'md':
      return { unit: 'section', pages: toSections(buffer.toString('utf8')), outline: [], tokens: ZERO_TOKENS };
    default:
      // Old .doc and .ppt, Keynote and EPUB come later
      throw new UnsupportedFileError(extension);
  }
};
