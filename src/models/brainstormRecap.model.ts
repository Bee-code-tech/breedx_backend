import { Schema, Types, model } from 'mongoose';

/** A finished brainstorm's recap, with its own link (/b/:code) to share. */
export interface IBrainstormRecap {
  _id: Types.ObjectId;
  code: string;
  space: Types.ObjectId;
  message: Types.ObjectId | null;
  host: Types.ObjectId;
  /** members: only people in the space can open the link. public: anyone can. */
  visibility: 'members' | 'public';
  summary: Record<string, unknown>;
  endedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const brainstormRecapSchema = new Schema<IBrainstormRecap>(
  {
    code: { type: String, required: true, unique: true },
    space: { type: Schema.Types.ObjectId, ref: 'Space', required: true, index: true },
    message: { type: Schema.Types.ObjectId, default: null },
    host: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    visibility: { type: String, enum: ['members', 'public'], default: 'members' },
    summary: { type: Schema.Types.Mixed, default: {} },
    endedAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false }
);

export default model<IBrainstormRecap>('BrainstormRecap', brainstormRecapSchema);
