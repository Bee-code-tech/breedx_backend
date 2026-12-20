import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IQuestionAnswer {
  questionId: string;
  value: string | string[] | number;
}

export interface IQuestionnaireResponse extends Document {
  questionnaire: Types.ObjectId;
  user: Types.ObjectId | null;
  respondentName: string;
  respondentEmail: string;
  answers: IQuestionAnswer[];
  submittedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const answerSchema = new Schema<IQuestionAnswer>(
  {
    questionId: { type: String, required: true },
    value: { type: Schema.Types.Mixed, required: true },
  },
  { _id: false }
);

const questionnaireResponseSchema = new Schema<IQuestionnaireResponse>(
  {
    questionnaire: {
      type: Schema.Types.ObjectId,
      ref: 'Questionnaire',
      required: true,
      index: true,
    },
    user: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    respondentName: { type: String, default: '', trim: true, maxlength: 120 },
    respondentEmail: { type: String, default: '', lowercase: true, trim: true, maxlength: 160 },
    answers: { type: [answerSchema], default: [] },
    submittedAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true }
);

questionnaireResponseSchema.index({ questionnaire: 1, submittedAt: -1 });

export default mongoose.model<IQuestionnaireResponse>(
  'QuestionnaireResponse',
  questionnaireResponseSchema
);
