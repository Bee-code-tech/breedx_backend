import { Schema, Types, model } from 'mongoose';

export const ATTACHMENT_KINDS = ['image', 'video', 'audio', 'voice', 'file'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * A file sent in a chat. Made when the upload starts; the browser sends the
 * bytes straight to storage, then the message points at it. Counts toward the
 * sender's storage like other uploads.
 */
export interface IChatUpload {
  _id: Types.ObjectId;
  chat: Types.ObjectId;
  owner: Types.ObjectId;
  /** Long and random: the file's address is only known to people in the chat. */
  key: string;
  path: string;
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  /** Seconds, for audio, voice notes and video. */
  duration: number | null;
  /** Voice notes: 0-100 levels for drawing the wave. */
  waveform: number[];
  status: 'uploading' | 'ready';
  /** Set when a message uses it; unused uploads are cleaned up. */
  message: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const chatUploadSchema = new Schema<IChatUpload>(
  {
    chat: { type: Schema.Types.ObjectId, required: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    key: { type: String, required: true, unique: true },
    path: { type: String, required: true },
    kind: { type: String, enum: ATTACHMENT_KINDS, required: true },
    name: { type: String, required: true },
    mime: { type: String, required: true },
    size: { type: Number, required: true },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    duration: { type: Number, default: null },
    waveform: { type: [Number], default: [] },
    status: { type: String, enum: ['uploading', 'ready'], default: 'uploading' },
    message: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

chatUploadSchema.index({ owner: 1, status: 1 });
chatUploadSchema.index({ chat: 1, createdAt: -1 });

export default model<IChatUpload>('ChatUpload', chatUploadSchema);
