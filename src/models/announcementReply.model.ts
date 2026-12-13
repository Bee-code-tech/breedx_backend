import { Schema, Types, model } from 'mongoose';

/** A reply under an announcement; everyone in the space, admins included, can reply. */
export interface IAnnouncementReply {
  _id: Types.ObjectId;
  announcement: Types.ObjectId;
  space: Types.ObjectId;
  author: Types.ObjectId;
  authorName: string;
  text: string;
  createdAt: Date;
  updatedAt: Date;
}

const announcementReplySchema = new Schema<IAnnouncementReply>(
  {
    announcement: { type: Schema.Types.ObjectId, ref: 'Announcement', required: true },
    space: { type: Schema.Types.ObjectId, ref: 'Space', required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    authorName: { type: String, required: true },
    text: { type: String, required: true, trim: true },
  },
  { timestamps: true }
);

announcementReplySchema.index({ announcement: 1, createdAt: 1 });

export default model<IAnnouncementReply>('AnnouncementReply', announcementReplySchema);
