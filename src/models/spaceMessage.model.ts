import { Schema, Types, model } from 'mongoose';

export const CHAT_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'] as const;

/** Any single emoji can be a reaction; the six above are the quick ones. */
export const isReactionEmoji = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 16 &&
  /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u.test(value) &&
  !/[\p{L}\s]/u.test(value) &&
  (!/\p{N}/u.test(value) || value.includes('\u20E3'));

export interface IAttachment {
  upload: Types.ObjectId;
  key: string;
  kind: 'image' | 'video' | 'audio' | 'voice' | 'file';
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  waveform: number[];
}
export const MESSAGE_KINDS = ['text', 'system', 'activity'] as const;

/** A poll or an open question posted during a brainstorm. */
export interface IActivity {
  type: 'poll' | 'prompt';
  question: string;
  anonymous: boolean;
  /** Polls: more than one choice allowed. */
  multiple: boolean;
  closed: boolean;
  /** The brainstorm it belongs to (its start time). */
  session: Date | null;
  options: { id: string; text: string }[];
  votes: { user: Types.ObjectId; option: string }[];
  ideas: { id: string; user: Types.ObjectId; name: string; text: string; votes: Types.ObjectId[]; at: Date }[];
}
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export interface ISpaceMessage {
  _id: Types.ObjectId;
  space: Types.ObjectId;
  /** Null for system lines, e.g. "Ada turned on admins only". */
  author: Types.ObjectId | null;
  /** Kept so the name still shows after the author leaves. */
  authorName: string;
  authorUsername: string | null;
  kind: MessageKind;
  text: string;
  /** For system lines: what happened, so the app can word it. */
  event?: { type: string; actor?: string; target?: string; value?: unknown } | null;
  /** The message this answers, copied so it shows without another lookup. */
  reply?: { id: Types.ObjectId; author: Types.ObjectId | null; authorName: string; text: string } | null;
  mentions: Types.ObjectId[];
  /** Photos, videos, voice notes and files sent with (or instead of) text. */
  attachments: IAttachment[];
  /** Polls and open questions (kind 'activity'). */
  activity?: IActivity | null;
  /** One per person, like WhatsApp: reacting again swaps it. */
  reactions: { user: Types.ObjectId; emoji: string }[];
  /** Made on the phone before sending, so a retried send isn't saved twice. */
  clientId?: string;
  editedAt?: Date | null;
  deletedAt?: Date | null;
  /** Who deleted it: the author, or an admin. */
  deletedBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const spaceMessageSchema = new Schema<ISpaceMessage>(
  {
    space: { type: Schema.Types.ObjectId, ref: 'Space', required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    authorName: { type: String, default: '' },
    authorUsername: { type: String, default: null },
    kind: { type: String, enum: MESSAGE_KINDS, default: 'text' },
    text: { type: String, default: '' },
    event: { type: Schema.Types.Mixed, default: null },
    activity: { type: Schema.Types.Mixed, default: null },
    reply: {
      type: {
        id: { type: Schema.Types.ObjectId, required: true },
        author: { type: Schema.Types.ObjectId, default: null },
        authorName: { type: String, default: '' },
        text: { type: String, default: '' },
      },
      default: null,
      _id: false,
    },
    mentions: { type: [Schema.Types.ObjectId], default: [] },
    attachments: {
      type: [
        {
          upload: { type: Schema.Types.ObjectId, required: true },
          key: { type: String, required: true },
          kind: { type: String, required: true },
          name: { type: String, default: '' },
          mime: { type: String, default: '' },
          size: { type: Number, default: 0 },
          width: { type: Number, default: null },
          height: { type: Number, default: null },
          duration: { type: Number, default: null },
          waveform: { type: [Number], default: [] },
          _id: false,
        },
      ],
      default: [],
    },
    reactions: {
      type: [{ user: { type: Schema.Types.ObjectId, required: true }, emoji: { type: String, required: true }, _id: false }],
      default: [],
    },
    clientId: { type: String },
    editedAt: { type: Date, default: null },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

// Newest first per space, for history pages and "what's new since"
spaceMessageSchema.index({ space: 1, _id: -1 });
// Edits, deletes and reactions since the app last synced
spaceMessageSchema.index({ space: 1, updatedAt: 1 });
// A retried send finds the first one instead of saving a copy
spaceMessageSchema.index(
  { author: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } }
);

export default model<ISpaceMessage>('SpaceMessage', spaceMessageSchema);
