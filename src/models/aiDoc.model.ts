import { Schema, Types, model } from 'mongoose';

export const DOC_KINDS = ['summary', 'cheatsheet'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export interface DocTerm {
  term: string;
  meaning: string;
}

export interface DocSection {
  heading: string;
  /** One sentence the student can say out loud. */
  say?: string;
  points: string[];
  terms?: DocTerm[];
  table?: { columns: string[]; rows: string[][] };
  /** A picture drawn for this section, once it's ready. */
  diagram?: { title: string; description?: string; image?: string | null };
  tip?: string;
  mistake?: string;
}

export interface DocContent {
  title: string;
  subtitle?: string;
  sections: DocSection[];
  quiz: { question: string; answer: string }[];
}

/** Notes the AI wrote for a student. Each change is a new version in the same family. */
export interface IAiDoc {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  session: Types.ObjectId | null;
  /** The first version's id; shared by every version. */
  family: Types.ObjectId | null;
  version: number;
  kind: DocKind;
  title: string;
  content: DocContent;
  /** Where its facts came from, e.g. "Optics notes.pdf · p. 4–6". */
  sources: string[];
  createdAt: Date;
  updatedAt: Date;
}

const aiDocSchema = new Schema<IAiDoc>(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'AiSession', default: null },
    family: { type: Schema.Types.ObjectId, default: null },
    version: { type: Number, default: 1 },
    kind: { type: String, enum: DOC_KINDS, default: 'summary' },
    title: { type: String, default: '' },
    content: { type: Schema.Types.Mixed, required: true },
    sources: { type: [String], default: [] },
  },
  { timestamps: true }
);

aiDocSchema.index({ owner: 1, createdAt: -1 });
aiDocSchema.index({ family: 1, version: -1 });

const AiDoc = model<IAiDoc>('AiDoc', aiDocSchema);
export default AiDoc;
