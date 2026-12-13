import { Schema, Types, model } from 'mongoose';

export interface IDirectMember {
  user: Types.ObjectId;
  readId: Types.ObjectId | null;
  deliveredId: Types.ObjectId | null;
  mutedUntil: Date | null;
}

/**
 * A one-to-one chat between two people who share a space. Its messages live
 * with the group ones (SpaceMessage, `space` = this id), so delivery, receipts,
 * sync and push all work the same way.
 */
export interface IDirectChat {
  _id: Types.ObjectId;
  /** The two user ids, sorted and joined: one chat per pair. */
  key: string;
  members: IDirectMember[];
  createdAt: Date;
  updatedAt: Date;
}

const directChatSchema = new Schema<IDirectChat>(
  {
    key: { type: String, required: true, unique: true },
    members: {
      type: [
        {
          user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          readId: { type: Schema.Types.ObjectId, default: null },
          deliveredId: { type: Schema.Types.ObjectId, default: null },
          mutedUntil: { type: Date, default: null },
          _id: false,
        },
      ],
      validate: (value: unknown[]) => value.length === 2,
    },
  },
  { timestamps: true }
);

directChatSchema.index({ 'members.user': 1 });

export const directKey = (a: string, b: string) => [a, b].sort().join(':');

export default model<IDirectChat>('DirectChat', directChatSchema);
