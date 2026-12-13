import { Schema, model } from 'mongoose';
import {
  ISpace,
  MATERIAL_FILE_TYPES,
  MATERIAL_KINDS,
  SCHEDULE_KINDS,
  SPACE_PRIVACY,
} from '../types/space';

const materialSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    fileType: { type: String, enum: MATERIAL_FILE_TYPES, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    uploadedByName: { type: String, required: true },
    uploadedAt: { type: Date, default: Date.now },
    // The stored file. Old materials from before uploads have none (status "legacy")
    material: { type: Schema.Types.ObjectId, ref: 'Material', default: null },
    size: { type: Number, default: 0 },
    status: { type: String, enum: ['uploading', 'ready', 'legacy'], default: 'legacy' },
    // Where the browser uploads to, while uploading
    uploadPath: { type: String, default: null },
    kind: { type: String, enum: MATERIAL_KINDS, default: 'material' },
    lecturer: { type: String, default: '', trim: true },
    year: { type: String, default: '', trim: true },
  },
  { _id: true }
);

const courseSchema = new Schema(
  {
    title: { type: String, required: true, trim: true },
    code: { type: String, default: '', trim: true },
    lecturer: { type: String, default: '', trim: true },
    materials: { type: [materialSchema], default: [] },
  },
  { _id: true }
);

const spaceSchema = new Schema<ISpace>(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true },
    school: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    reason: { type: String, trim: true },
    // A small square data URL, like profile photos
    imageUrl: { type: String, default: null },
    privacy: { type: String, enum: SPACE_PRIVACY, default: 'private' },
    rules: {
      membersCanUpload: { type: Boolean, default: true },
      membersCanInvite: { type: Boolean, default: false },
      approveNewMembers: { type: Boolean, default: false },
      // Pre-class warm-up quizzes from each class's course materials
      warmups: { type: Boolean, default: true },
    },
    // Group chat: when onlyAdmins is on, members can read and react but not send
    chat: { onlyAdmins: { type: Boolean, default: false } },
    // A member an admin asked to host a brainstorm, and the session while it runs
    brainstorm: {
      invite: {
        type: {
          user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          topic: { type: String, default: '' },
          at: { type: Date, required: true },
          status: { type: String, enum: ['pending', 'accepted', 'declined'], default: 'pending' },
        },
        default: null,
        _id: false,
      },
      live: {
        type: {
          host: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          topic: { type: String, default: '' },
          // Short label for the live bar (5 words max); AI writes it for long topics
          title: { type: String, default: '' },
          startedAt: { type: Date, required: true },
          // Optional timer: the session ends itself at this time
          endsAt: { type: Date, default: null },
          // Who can open the recap link afterwards
          visibility: { type: String, enum: ['members', 'public'], default: 'members' },
        },
        default: null,
        _id: false,
      },
    },
    owner: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    timezone: { type: String, default: 'Africa/Lagos' },
    courses: { type: [courseSchema], default: [] },
    scheduleUpdates: {
      type: [
        {
          kind: { type: String, enum: SCHEDULE_KINDS, required: true },
          title: { type: String, required: true },
          detail: { type: String, default: '' },
          postedBy: { type: String, required: true },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    upcomingTests: {
      type: [{ title: { type: String, required: true }, source: { type: String, default: '' }, date: { type: Date, required: true } }],
      default: [],
    },
    quizActivity: {
      type: [{ title: { type: String, required: true }, detail: { type: String, default: '' }, at: { type: Date, default: Date.now } }],
      default: [],
    },
  },
  { timestamps: true }
);

export default model<ISpace>('Space', spaceSchema);
