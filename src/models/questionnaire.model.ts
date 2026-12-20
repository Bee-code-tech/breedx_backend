import mongoose, { Document, Schema, Types } from 'mongoose';

export const QUESTION_TYPES = [
  'single_choice',
  'multiple_choice',
  'short_text',
  'long_text',
  'rating',
  'scale',
] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];

export const QUESTIONNAIRE_STATUSES = ['draft', 'open', 'closed'] as const;
export type QuestionnaireStatus = (typeof QUESTIONNAIRE_STATUSES)[number];

export interface IQuestion {
  id: string;
  type: QuestionType;
  label: string;
  description: string;
  required: boolean;
  options: string[];
  min: number;
  max: number;
  minLabel: string;
  maxLabel: string;
}

export interface IQuestionnaire extends Document {
  title: string;
  description: string;
  slug: string;
  status: QuestionnaireStatus;
  allowAnonymous: boolean;
  limitOnePerUser: boolean;
  questions: IQuestion[];
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const questionSchema = new Schema<IQuestion>(
  {
    id: { type: String, required: true, trim: true },
    type: { type: String, enum: QUESTION_TYPES, required: true },
    label: { type: String, required: true, trim: true, maxlength: 300 },
    description: { type: String, default: '', trim: true, maxlength: 500 },
    required: { type: Boolean, default: false },
    options: { type: [String], default: [] },
    min: { type: Number, default: 1 },
    max: { type: Number, default: 5 },
    minLabel: { type: String, default: '', trim: true, maxlength: 60 },
    maxLabel: { type: String, default: '', trim: true, maxlength: 60 },
  },
  { _id: false }
);

const questionnaireSchema = new Schema<IQuestionnaire>(
  {
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, default: '', trim: true, maxlength: 2000 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    status: { type: String, enum: QUESTIONNAIRE_STATUSES, default: 'open', index: true },
    allowAnonymous: { type: Boolean, default: true },
    limitOnePerUser: { type: Boolean, default: false },
    questions: { type: [questionSchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

export default mongoose.model<IQuestionnaire>('Questionnaire', questionnaireSchema);
