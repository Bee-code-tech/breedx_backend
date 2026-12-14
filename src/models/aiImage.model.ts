import { Schema, Types, model } from 'mongoose';

/** A picture or diagram the AI drew in a chat. Served by its random name. */
export interface IAiImage {
  _id: Types.ObjectId;
  owner: Types.ObjectId;
  session: Types.ObjectId | null;
  name: string;
  contentType: string;
  title: string;
  prompt: string;
  engine: string;
  createdAt: Date;
}

const aiImageSchema = new Schema<IAiImage>(
  {
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    session: { type: Schema.Types.ObjectId, ref: 'AiSession', default: null },
    name: { type: String, required: true, unique: true },
    contentType: { type: String, default: 'image/png' },
    title: { type: String, default: '' },
    prompt: { type: String, default: '' },
    engine: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Counting today's pictures
aiImageSchema.index({ owner: 1, createdAt: -1 });

const AiImage = model<IAiImage>('AiImage', aiImageSchema);
export default AiImage;
