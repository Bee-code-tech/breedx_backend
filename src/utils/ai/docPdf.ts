import path from 'path';
import type { ReactElement, ReactNode } from 'react';
import { DocSection, IAiDoc } from '../../models/aiDoc.model';
import { readObject } from '../storage';
import { imagePath } from './images';

/**
 * Writes "2 / 5" in the footer of every page. Done after layout because
 * react-pdf drops page numbers on pages with line spacing set.
 */
const stampPageNumbers = async (pdf: Buffer): Promise<Buffer> => {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.load(pdf);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  pages.forEach((page, index) => {
    const label = `${index + 1} / ${pages.length}`;
    const size = 7.5;
    page.drawText(label, {
      x: page.getWidth() - 54 - font.widthOfTextAtSize(label, size),
      y: 25.3,
      size,
      font,
      color: rgb(0.61, 0.64, 0.69),
    });
  });
  return Buffer.from(await doc.save());
};

// react-pdf only ships as an ES module. TypeScript would turn a plain import()
// into require() here, so it's loaded through a real dynamic import instead.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importModule = new Function('name', 'return import(name)') as (name: string) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pdfLib: Promise<any> | null = null;
const loadPdf = () => {
  pdfLib ??= importModule('@react-pdf/renderer').then((lib) => {
    // Full Inter (from rsms/inter, OFL): Greek, arrows, maths, sub- and superscripts
    const FILES: Record<number, string> = { 400: 'Regular', 500: 'Medium', 600: 'SemiBold', 700: 'Bold' };
    lib.Font.register({
      family: 'Inter',
      fonts: Object.entries(FILES).map(([weight, name]) => ({
        src: path.resolve(__dirname, `../../../assets/fonts/Inter-${name}.ttf`),
        fontWeight: Number(weight),
      })),
    });
    // Long words wrap where they must instead of being split by syllable
    lib.Font.registerHyphenationCallback((word: string) => [word]);
    return lib;
  });
  return pdfLib;
};

// The wordmark, from the app's logo (src/utils/ai → assets, and the same from dist/utils/ai)
const LOGO = path.resolve(__dirname, '../../../assets/breedx-logo.png');

const C = {
  navy: '#152641',
  green: '#52681F',
  ink: '#2A3342',
  muted: '#6B7280',
  faint: '#9CA3AF',
  dot: '#A3AEBF',
  line: '#E8EAEE',
  amber: '#B45309',
};

const KIND_LABEL: Record<IAiDoc['kind'], string> = { summary: 'Revision summary', cheatsheet: 'Cheat sheet' };

/** A picture's bytes from storage, from its address in the document. */
const imageBytes = async (url: string): Promise<Buffer | null> => {
  const name = /\/ai\/images\/([\w-]+\.(?:png|jpg|webp))$/.exec(url)?.[1];
  if (!name) return null;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of readObject(imagePath(name))) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
};

/** Rough reading time, from every word in the notes. */
const readingMinutes = (doc: IAiDoc) => {
  const { content } = doc;
  const words = [
    content.title,
    content.subtitle ?? '',
    ...content.sections.flatMap((section) => [
      section.heading,
      section.say ?? '',
      ...section.points,
      ...(section.terms ?? []).flatMap((term) => [term.term, term.meaning]),
      ...(section.table?.rows.flat() ?? []),
      section.tip ?? '',
      section.mistake ?? '',
    ]),
    ...content.quiz.flatMap((item) => [item.question, item.answer]),
  ]
    .join(' ')
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
};

const two = (n: number) => String(n).padStart(2, '0');

/**
 * The document as a PDF, set like a well-made study book: one ink colour,
 * hairlines instead of boxes, content hanging under numbered headings.
 */
export const renderDocPdf = async (doc: IAiDoc, owner: { firstName?: string }): Promise<Buffer> => {
  const lib = await loadPdf();
  const React = await import('react');
  const { Document, Page, Text, View, Image, StyleSheet, renderToBuffer } = lib;
  const h = React.createElement;

  const pictures = new Map<string, Buffer>();
  await Promise.all(
    doc.content.sections.map(async (section) => {
      const url = section.diagram?.image;
      if (!url) return;
      const bytes = await imageBytes(url);
      if (bytes) pictures.set(url, bytes);
    })
  );

  const MARGIN = 54;
  const HANG = 26;
  const s = StyleSheet.create({
    page: { fontFamily: 'Inter', fontSize: 9.8, color: C.ink, paddingTop: 66, paddingBottom: 56, paddingHorizontal: MARGIN, lineHeight: 1.5 },
    header: { position: 'absolute', top: 26, left: MARGIN, right: MARGIN, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: 9, borderBottomWidth: 0.5, borderBottomColor: C.line },
    logo: { width: 56, height: 11.5 },
    headerRight: { fontSize: 6.8, color: C.faint, fontWeight: 600, letterSpacing: 1.1 },
    footer: { position: 'absolute', bottom: 20, left: MARGIN, right: MARGIN, flexDirection: 'row', paddingTop: 8, borderTopWidth: 0.5, borderTopColor: C.line },
    footText: { fontSize: 7.2, color: C.faint, maxWidth: 380 },
    meta: { fontSize: 7.6, color: C.faint, fontWeight: 500, letterSpacing: 0.2 },
    title: { fontSize: 25, fontWeight: 700, color: C.navy, letterSpacing: -0.7, lineHeight: 1.15, marginTop: 8 },
    subtitle: { fontSize: 11, color: C.muted, marginTop: 6, lineHeight: 1.45 },
    contents: { marginTop: 18, paddingTop: 10, borderTopWidth: 0.5, borderTopColor: C.line, flexDirection: 'row', flexWrap: 'wrap' },
    contentsItem: { width: '50%', flexDirection: 'row', paddingRight: 12, marginBottom: 3 },
    contentsNo: { width: 20, fontSize: 8.4, fontWeight: 600, color: C.green },
    contentsText: { flex: 1, fontSize: 8.8, color: C.ink },
    smallCaps: { fontSize: 6.8, fontWeight: 700, letterSpacing: 1, color: C.faint, marginBottom: 5 },
    section: { marginTop: 22 },
    headingRow: { flexDirection: 'row', alignItems: 'baseline', marginBottom: 5 },
    number: { width: HANG, fontSize: 10, fontWeight: 600, color: C.green, letterSpacing: 0.2 },
    heading: { flex: 1, fontSize: 13.5, fontWeight: 600, color: C.navy, letterSpacing: -0.25, lineHeight: 1.3 },
    body: { paddingLeft: HANG },
    say: { fontSize: 10.6, fontWeight: 500, color: C.navy, lineHeight: 1.5, marginBottom: 6 },
    point: { flexDirection: 'row', marginBottom: 2.6 },
    bullet: { width: 11, color: C.dot, fontWeight: 700 },
    pointText: { flex: 1 },
    bold: { fontWeight: 600, color: C.navy },
    block: { marginTop: 9 },
    termRow: { flexDirection: 'row', paddingVertical: 4.2, borderTopWidth: 0.5, borderTopColor: C.line },
    term: { width: '30%', fontWeight: 600, color: C.navy, paddingRight: 10 },
    meaning: { flex: 1 },
    row: { flexDirection: 'row', borderTopWidth: 0.5, borderTopColor: C.line },
    headRow: { flexDirection: 'row', borderBottomWidth: 0.8, borderBottomColor: C.navy },
    headCell: { flex: 1, fontSize: 7.4, fontWeight: 700, letterSpacing: 0.5, color: C.navy, paddingVertical: 4, paddingRight: 8 },
    cell: { flex: 1, fontSize: 8.8, paddingVertical: 4.2, paddingRight: 8 },
    figure: { marginTop: 10 },
    picture: { maxHeight: 230, objectFit: 'contain', borderRadius: 8 },
    caption: { fontSize: 7.8, color: C.muted, marginTop: 5, textAlign: 'center' },
    captionNo: { fontWeight: 600, color: C.ink },
    note: { flexDirection: 'row', marginTop: 8 },
    noteLabel: { width: 88, fontSize: 6.8, fontWeight: 700, letterSpacing: 0.9, paddingTop: 2 },
    noteText: { flex: 1, fontSize: 9.2 },
    quiz: { marginTop: 26, paddingTop: 14, borderTopWidth: 0.5, borderTopColor: C.line },
    quizTitle: { fontSize: 13.5, fontWeight: 600, color: C.navy, letterSpacing: -0.25, marginBottom: 2 },
    quizHint: { fontSize: 8.6, color: C.muted, marginBottom: 8 },
    quizRow: { flexDirection: 'row', marginBottom: 4 },
    quizNo: { width: 16, fontWeight: 600, color: C.green },
    answers: { marginTop: 14 },
    answerRow: { flexDirection: 'row', marginBottom: 2.5 },
    answerNo: { width: 16, fontSize: 8.4, fontWeight: 600, color: C.faint },
    answerText: { flex: 1, fontSize: 8.4, color: C.muted },
    sources: { marginTop: 16, fontSize: 7.4, color: C.faint },
  });

  /** "**bold**" inside a line, as nested text. */
  const rich = (value: string): ReactNode[] =>
    value.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) =>
      part.startsWith('**') && part.endsWith('**') ? h(Text, { key: index, style: s.bold }, part.slice(2, -2)) : part
    );

  let figures = 0;
  const sectionView = (section: DocSection, index: number) => {
    const picture = section.diagram?.image ? pictures.get(section.diagram.image) : undefined;
    const children: ReactElement[] = [];
    const headingRow = h(View, { key: 'head', style: s.headingRow },
      h(Text, { style: s.number }, two(index + 1)),
      h(Text, { style: s.heading }, section.heading)
    );
    if (section.say) children.push(h(Text, { key: 'say', style: s.say }, rich(section.say)));
    section.points.forEach((point, at) =>
      children.push(h(View, { key: `p${at}`, style: s.point, wrap: false },
        h(Text, { style: s.bullet }, '•'),
        h(Text, { style: s.pointText }, rich(point))
      ))
    );
    if (section.terms?.length) {
      children.push(h(View, { key: 'terms', style: s.block },
        h(Text, { style: s.smallCaps }, 'KEY TERMS'),
        ...section.terms.map((term, at) =>
          h(View, { key: at, style: s.termRow, wrap: false },
            h(Text, { style: s.term }, term.term),
            h(Text, { style: s.meaning }, rich(term.meaning))
          )
        )
      ));
    }
    if (section.table) {
      const { columns, rows } = section.table;
      children.push(h(View, { key: 'table', style: s.block },
        h(View, { style: s.headRow, wrap: false }, ...columns.map((column, at) => h(Text, { key: at, style: s.headCell }, column.toUpperCase()))),
        ...rows.map((row, at) =>
          h(View, { key: at, style: at ? s.row : [s.row, { borderTopWidth: 0 }], wrap: false },
            ...row.map((cell, col) => h(Text, { key: col, style: col ? s.cell : [s.cell, s.bold] }, rich(cell))))
        )
      ));
    }
    if (picture && section.diagram) {
      figures += 1;
      children.push(h(View, { key: 'figure', style: s.figure, wrap: false },
        h(Image, { src: picture, style: s.picture }),
        h(Text, { style: s.caption }, h(Text, { style: s.captionNo }, `Figure ${figures}  `), section.diagram.title)
      ));
    }
    if (section.tip) {
      children.push(h(View, { key: 'tip', style: s.note, wrap: false },
        h(Text, { style: [s.noteLabel, { color: C.green }] }, 'EXAM TIP'),
        h(Text, { style: s.noteText }, rich(section.tip))
      ));
    }
    if (section.mistake) {
      children.push(h(View, { key: 'mistake', style: [s.note, section.tip ? { marginTop: 4 } : {}], wrap: false },
        h(Text, { style: [s.noteLabel, { color: C.amber }] }, 'COMMON MISTAKE'),
        h(Text, { style: s.noteText }, rich(section.mistake))
      ));
    }
    // The heading never sits alone at the bottom of a page: it travels with what follows it
    const [first, ...rest] = children;
    return h(View, { key: index, style: s.section },
      h(View, { wrap: false }, headingRow, first ? h(View, { style: s.body }, first) : null),
      h(View, { style: s.body }, ...rest)
    );
  };

  const { content } = doc;
  const date = new Date(doc.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const meta = [
    date,
    `${readingMinutes(doc)} min read`,
    doc.version > 1 ? `Version ${doc.version}` : '',
    owner.firstName ? `For ${owner.firstName}` : '',
  ].filter(Boolean).join('   ·   ');

  const page = h(Page, { size: 'A4', style: s.page },
    h(View, { style: s.header, fixed: true },
      h(Image, { src: LOGO, style: s.logo }),
      h(Text, { style: s.headerRight }, KIND_LABEL[doc.kind].toUpperCase())
    ),
    h(View, { style: s.footer, fixed: true }, h(Text, { style: s.footText }, content.title)),
    h(Text, { style: s.meta }, meta),
    h(Text, { style: s.title }, content.title),
    content.subtitle ? h(Text, { style: s.subtitle }, content.subtitle) : null,
    content.sections.length >= 3
      ? h(View, { style: s.contents },
          ...content.sections.map((section, index) =>
            h(View, { key: index, style: s.contentsItem },
              h(Text, { style: s.contentsNo }, two(index + 1)),
              h(Text, { style: s.contentsText }, section.heading))
          ))
      : null,
    ...content.sections.map(sectionView),
    content.quiz.length
      ? h(View, { style: s.quiz },
          h(View, { wrap: false },
            h(Text, { style: s.quizTitle }, 'Check yourself'),
            h(Text, { style: s.quizHint }, 'Answer from memory first, then check below.')
          ),
          ...content.quiz.map((item, index) =>
            h(View, { key: index, style: s.quizRow, wrap: false },
              h(Text, { style: s.quizNo }, `${index + 1}.`),
              h(Text, { style: { flex: 1 } }, rich(item.question)))
          ),
          h(View, { style: s.answers, wrap: false },
            h(Text, { style: s.smallCaps }, 'ANSWERS'),
            ...content.quiz.map((item, index) =>
              h(View, { key: index, style: s.answerRow },
                h(Text, { style: s.answerNo }, `${index + 1}.`),
                h(Text, { style: s.answerText }, rich(item.answer))))
          )
        )
      : null,
    doc.sources.length ? h(Text, { style: s.sources }, `Sources: ${doc.sources.join(' · ')}`) : null,
  );

  const pdf: Buffer = await renderToBuffer(h(Document, { title: content.title, author: 'BreedX', creator: 'BreedX' }, page));
  return stampPageNumbers(pdf);
};
