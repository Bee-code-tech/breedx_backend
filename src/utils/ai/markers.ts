import { DocKind } from '../../models/aiDoc.model';

const MARKER_MAX = 2_400;
const TITLE_MAX = 80;

export interface DocRequest {
  kind: DocKind;
  title: string;
  brief: string;
  /** Change this existing document instead of writing a new one. */
  revise: string | null;
  /** The student asked for a PDF, so it downloads when ready. */
  pdf: boolean;
}

interface Job {
  placeholder: string;
  done: Promise<string>;
}

// Square brackets and parentheses would break the Markdown around a title
const clean = (title: string) => title.replace(/[[\]()]/g, '').trim();

/**
 * Sits between the model and the student. Text streams straight through, but
 * each [[image: …]] or [[doc: …]] line becomes a placeholder, and the picture
 * or document is made while the rest of the answer is written.
 *
 *   [[image: Title | what to draw]]
 *   [[doc: summary | Title | what the notes should cover]]   (or cheatsheet; add "pdf" to download)
 *   [[doc: revise <doc id> | what to change]]
 */
export class AnswerMarkers {
  private held = '';
  private jobs: Job[] = [];
  private images = 0;
  private docs = 0;
  /** Documents to download as PDF once the answer is done. */
  readonly downloads: string[] = [];

  constructor(
    private emit: (text: string) => void,
    private handlers: {
      image?: { limit: number; draw: (title: string, prompt: string) => Promise<string | null> };
      doc?: { limit: number; write: (request: DocRequest) => Promise<{ id: string; title: string } | null> };
    }
  ) {}

  push(piece: string) {
    this.held += piece;
    for (;;) {
      const start = this.held.indexOf('[[');
      if (start === -1) {
        // A lone "[" at the end may be the start of a marker
        const keep = this.held.endsWith('[') ? 1 : 0;
        this.out(this.held.slice(0, this.held.length - keep));
        this.held = this.held.slice(this.held.length - keep);
        return;
      }
      this.out(this.held.slice(0, start));
      this.held = this.held.slice(start);
      const end = this.held.indexOf(']]');
      if (end === -1) {
        // Not a marker after all if it runs on this long
        if (this.held.length > MARKER_MAX) {
          this.out(this.held);
          this.held = '';
        }
        return;
      }
      const inner = this.held.slice(2, end);
      this.held = this.held.slice(end + 2);
      const match = /^\s*(image|doc)\s*:\s*([\s\S]+)$/i.exec(inner);
      if (!match) this.out(`[[${inner}]]`);
      else if (match[1].toLowerCase() === 'image') this.image(match[2]);
      else this.doc(match[2]);
    }
  }

  /** Lets out anything still held back. */
  flush() {
    this.out(this.held);
    this.held = '';
  }

  get imageCount() {
    return this.images;
  }

  get docCount() {
    return this.docs;
  }

  /** The finished answer, with each placeholder swapped for what was made. */
  async finish(text: string) {
    let result = text;
    for (const job of this.jobs) result = result.replace(job.placeholder, await job.done);
    return result;
  }

  private image(body: string) {
    const handler = this.handlers.image;
    if (!handler || this.images >= handler.limit) return;
    const [first, ...rest] = body.split('|');
    const title = clean(rest.length ? first : first.split(/[.,:;]/)[0]).slice(0, TITLE_MAX) || 'Diagram';
    const prompt = (rest.length ? rest.join('|') : first).trim();
    this.images += 1;
    const placeholder = `![${title}](breedx-image:${this.images})`;
    const done = handler
      .draw(title, prompt)
      .catch((error) => {
        console.error('Drawing a picture failed:', error);
        return null;
      })
      .then((url) => (url ? `![${title}](${url})` : `*(Couldn't draw "${title}" this time.)*`));
    this.jobs.push({ placeholder, done });
    this.out(`\n\n${placeholder}\n\n`);
  }

  private doc(body: string) {
    const handler = this.handlers.doc;
    if (!handler || this.docs >= handler.limit) return;
    const [head, ...rest] = body.split('|').map((part) => part.trim());
    const words = head.toLowerCase().split(/\s+/);
    const revise = words[0] === 'revise' ? (/[a-f0-9]{24}/.exec(head)?.[0] ?? null) : null;
    const kind: DocKind = words.includes('cheatsheet') || words.includes('cheat') ? 'cheatsheet' : 'summary';
    const pdf = words.includes('pdf');
    const title = clean(revise ? 'Updating your notes' : rest[0] || 'Study notes').slice(0, TITLE_MAX);
    const brief = (revise ? rest.join(' | ') : rest.slice(1).join(' | ')).trim();

    this.docs += 1;
    const placeholder = `[${title}](breedx-doc:pending-${this.docs})`;
    const done = handler
      .write({ kind, title, brief, revise, pdf })
      .catch((error) => {
        console.error('Writing notes failed:', error);
        return null;
      })
      .then((doc) => {
        if (!doc) return `*(Couldn't write "${title}" this time. Try asking again.)*`;
        if (pdf) this.downloads.push(doc.id);
        return `[${clean(doc.title)}](breedx-doc:${doc.id})`;
      });
    this.jobs.push({ placeholder, done });
    this.out(`\n\n${placeholder}\n\n`);
  }

  private out(text: string) {
    if (text) this.emit(text);
  }
}
