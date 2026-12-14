import { Types } from 'mongoose';
import { AiModelId, engineFor } from '../../config/models';
import { PLAN_LIMITS, PlanId } from '../../config/plans';
import AiDoc, { DocContent, DocKind, IAiDoc } from '../../models/aiDoc.model';
import { recordUsage } from './energy';
import { drawImage, imagesLeft } from './images';
import { DocRequest } from './markers';
import { generateJson } from './vertex';

// A document is a long answer: room for ten sections and a quiz
const DOC_MAX_TOKENS = 16_000;
/** Most pictures drawn into one document. */
const DOC_DIAGRAMS = 2;
const SOURCE_CHARS = 60_000;

const startOfDay = () => {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  return day;
};

/** Documents (or new versions) the student can still have today. */
export const docsLeft = async (userId: string, plan: PlanId) => {
  const used = await AiDoc.countDocuments({ owner: userId, createdAt: { $gte: startOfDay() } });
  return Math.max(0, PLAN_LIMITS[plan].docsPerDay - used);
};

/** What the chat model is told about writing documents. */
export const docInstructions = (left: number) =>
  left > 0
    ? [
        '- You can write notes documents. When the student asks for notes, a summary, a study guide, revision notes, a cheat sheet ' +
          'or a PDF (or asks you to turn the chat into one), put this on its own line:',
        '  [[doc: summary | Title | what it should cover and how: the topics, their order, the student\'s list if they gave one]]',
        '  Use "cheatsheet" instead of "summary" for one-page or quick-revision requests. Add "pdf" after the kind when they ' +
          'ask for a PDF or a file to download, e.g. [[doc: summary pdf | …]].',
        '  To change a document you already wrote (its id is shown in the chat), use: [[doc: revise <doc id> | what to change]].',
        '  The document is written separately and appears as a card under that line, so don\'t write the notes in the chat ' +
          'as well. Around the line, say in one or two sentences what the notes cover. One document per answer.',
      ].join('\n')
    : "- You can't write notes documents right now: today's allowance is used up. If asked, give short notes in the chat " +
      'and say documents come back tomorrow.';

const KIND_GUIDE: Record<DocKind, string> = {
  summary:
    'A revision summary. Go topic by topic, so the student can revise and also explain each topic out loud. ' +
    '2–6 points per section.',
  cheatsheet:
    'A cheat sheet for quick revision that fits on one or two printed pages. Dense and scannable: 2–4 short points per ' +
    'section, prefer tables for comparisons, skip "say" lines unless they really help, at most 1 diagram.',
};

const system = (kind: DocKind, about: string, diagrams: number) =>
  [
    'You write study notes for university students in BreedX. Your notes become a clean, printable document.',
    about,
    '',
    `Document type: ${KIND_GUIDE[kind]}`,
    '',
    'Structure:',
    "- If the student gave a list of topics or subtopics (typed, or in a photo or file), use exactly that list, in that " +
      'order, as the sections. Otherwise choose 4–10 sections in the order a lecturer would teach them.',
    '- title: short and specific to the topic, e.g. "Glycolysis: Steps and Control" or "Cornea & Lens". ' +
      "Don't add words like summary or cheat sheet; the document type is shown separately.",
    '- subtitle: one short line saying what the notes follow, e.g. "Follows your handwritten subtopic list." or ' +
      '"Based on your Optics notes, pages 4–18."',
    '',
    'Each section:',
    '- say: one sentence (under 30 words) the student could say out loud in class or open an exam answer with.',
    '- points: short points, one fact each, under 30 words. Bold key terms and numbers with **double asterisks**. ' +
      'Define each technical term the first time it appears, briefly, after a colon or in brackets.',
    '- terms: only terms the student must learn; each meaning under 20 words. Leave out if the points already define them.',
    '- table: only to compare two or more things on the same features. At most 5 columns and 6 rows, short cells.',
    '- tip: optional, one exam tip (e.g. "Examiners often ask you to explain why…"). mistake: optional, one common mistake.',
    diagrams > 0
      ? `- diagram: only where a labelled picture really helps (a structure, process, cycle or graph). Give a short title ` +
        'and a precise description of what to draw: every part and label, the layout and any arrows. ' +
        `At most ${diagrams} in the whole document.`
      : '- diagram: leave out; no pictures can be drawn today.',
    '',
    'Facts:',
    "- Use the student's sources first. Where they don't cover a section, use reliable general knowledge.",
    '- Never invent page numbers, quotes or statistics. If you are not sure of something, leave it out.',
    '',
    'End with quiz: 5 short questions on the most important ideas, each with an answer of one or two sentences.',
    '',
    'Style: plain, clear and exam-focused. No filler, greetings or "In conclusion". No LaTeX and no Markdown except ' +
      '**bold**; write formulas in plain text with Unicode (n = c / v, λ, θ, ², ≈, →). Write in the language of the ' +
      "student's request.",
  ]
    .filter(Boolean)
    .join('\n');

const text = { type: 'string' };
const SCHEMA = {
  type: 'object',
  properties: {
    title: text,
    subtitle: text,
    sections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          heading: text,
          say: text,
          points: { type: 'array', items: text },
          terms: {
            type: 'array',
            items: { type: 'object', properties: { term: text, meaning: text }, required: ['term', 'meaning'] },
          },
          table: {
            type: 'object',
            properties: {
              columns: { type: 'array', items: text },
              rows: { type: 'array', items: { type: 'array', items: text } },
            },
            required: ['columns', 'rows'],
          },
          diagram: { type: 'object', properties: { title: text, description: text }, required: ['title', 'description'] },
          tip: text,
          mistake: text,
        },
        required: ['heading', 'points'],
      },
    },
    quiz: {
      type: 'array',
      items: { type: 'object', properties: { question: text, answer: text }, required: ['question', 'answer'] },
    },
  },
  required: ['title', 'sections', 'quiz'],
};

/** Trims what the model sent to sane sizes, so a bad answer can't break the layout. */
const tidy = (raw: DocContent): DocContent => {
  const str = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  return {
    title: str(raw.title, 120) || 'Study notes',
    subtitle: str(raw.subtitle, 200),
    sections: (raw.sections ?? []).slice(0, 16).map((section) => ({
      heading: str(section.heading, 140) || 'Notes',
      say: str(section.say, 400) || undefined,
      points: (section.points ?? []).map((point) => str(point, 500)).filter(Boolean).slice(0, 10),
      terms: section.terms?.length
        ? section.terms
            .slice(0, 8)
            .map((term) => ({ term: str(term.term, 80), meaning: str(term.meaning, 300) }))
            .filter((term) => term.term)
        : undefined,
      table:
        section.table?.columns?.length && section.table.rows?.length
          ? {
              columns: section.table.columns.slice(0, 5).map((cell) => str(cell, 60)),
              rows: section.table.rows
                .slice(0, 10)
                .map((row) => section.table!.columns.slice(0, 5).map((_, index) => str(row[index], 200))),
            }
          : undefined,
      diagram: section.diagram?.title
        ? { title: str(section.diagram.title, 80), description: str(section.diagram.description, 1500), image: null }
        : undefined,
      tip: str(section.tip, 400) || undefined,
      mistake: str(section.mistake, 400) || undefined,
    })),
    quiz: (raw.quiz ?? [])
      .slice(0, 8)
      .map((item) => ({ question: str(item.question, 300), answer: str(item.answer, 600) }))
      .filter((item) => item.question),
  };
};

export interface WriteDocOptions {
  userId: string;
  plan: PlanId;
  model: AiModelId;
  sessionId: string | null;
  request: DocRequest;
  /** One line about the student, for tone and level. */
  about: string;
  question: string;
  history: { role: 'user' | 'model'; text: string }[];
  /** Passages from the student's files, already numbered and labelled. */
  sources: string[];
  /** Short labels of where the facts came from, kept with the document. */
  sourceLabels: string[];
  signal?: AbortSignal;
}

/** Writes a notes document (or a new version of one), draws its diagrams, and saves it. */
export const writeDoc = async (options: WriteDocOptions): Promise<IAiDoc | null> => {
  const { request } = options;
  const previous =
    request.revise && Types.ObjectId.isValid(request.revise)
      ? await AiDoc.findOne({ _id: request.revise, owner: options.userId }).lean<IAiDoc>()
      : null;
  if (request.revise && !previous) return null;
  const kind = previous?.kind ?? request.kind;
  const canDraw = Math.min(DOC_DIAGRAMS, await imagesLeft(options.userId, options.plan));

  const recent = options.history
    .slice(-4)
    .map((turn) => `${turn.role === 'user' ? 'Student' : 'BreedX'}: ${turn.text.slice(0, 1200)}`)
    .join('\n');
  let sourceText = '';
  for (const source of options.sources) {
    if (sourceText.length + source.length > SOURCE_CHARS) break;
    sourceText += `${source}\n\n`;
  }
  const prompt = [
    previous
      ? `The current version of the document (JSON):\n${JSON.stringify(previous.content)}\n\n` +
        `Change it like this: ${request.brief || options.question}\n` +
        'Keep everything else as it is unless the change needs otherwise. Keep existing diagrams unless asked.'
      : `Write: "${request.title}". ${request.brief}`,
    `\nThe student's latest message: ${options.question}`,
    recent ? `\nThe chat so far:\n${recent}` : '',
    sourceText ? `\nSources from the student's files:\n\n${sourceText}` : "\nThere are no sources from the student's files.",
  ].join('\n');

  const engine = engineFor(options.model, options.plan);
  const { data, tokens } = await generateJson<DocContent>({
    engine,
    system: system(kind, options.about, canDraw),
    prompt,
    json: SCHEMA,
    temperature: 0.3,
    maxOutputTokens: DOC_MAX_TOKENS,
    signal: options.signal,
  });
  await recordUsage({
    userId: options.userId,
    feature: 'ask',
    model: options.model,
    engine: engine.model,
    tokens,
    session: options.sessionId ?? undefined,
  });

  const content = tidy(data);
  // Diagrams kept from the last version keep their pictures; new ones are drawn side by side
  const kept = new Map(
    (previous?.content.sections ?? [])
      .filter((section) => section.diagram?.image)
      .map((section) => [section.diagram!.title, section.diagram!.image!])
  );
  let drawn = 0;
  await Promise.all(
    content.sections.map(async (section) => {
      if (!section.diagram) return;
      const image = kept.get(section.diagram.title);
      if (image) {
        section.diagram.image = image;
        return;
      }
      if (drawn >= canDraw) {
        delete section.diagram;
        return;
      }
      drawn += 1;
      section.diagram.image = await drawImage({
        userId: options.userId,
        sessionId: options.sessionId,
        model: options.model,
        title: section.diagram.title,
        prompt: section.diagram.description ?? section.diagram.title,
        signal: options.signal,
      }).catch((error) => {
        console.error('Drawing a document diagram failed:', error);
        return null;
      });
      if (!section.diagram.image) delete section.diagram;
    })
  );

  const doc = await AiDoc.create({
    owner: options.userId,
    session: options.sessionId,
    family: previous ? (previous.family ?? previous._id) : null,
    version: previous ? previous.version + 1 : 1,
    kind,
    title: content.title,
    content,
    sources: options.sourceLabels.slice(0, 12),
  });
  if (!previous) await AiDoc.updateOne({ _id: doc._id }, { $set: { family: doc._id } });
  return doc;
};
