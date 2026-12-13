import { Types } from 'mongoose';
import Space from '../models/space.model';
import SpaceMember from '../models/spaceMember.model';
import SpaceMessage, { IActivity, IAttachment, ISpaceMessage, isReactionEmoji } from '../models/spaceMessage.model';
import DirectChat, { IDirectChat, directKey } from '../models/directChat.model';
import ChatUpload, { ATTACHMENT_KINDS, AttachmentKind, IChatUpload } from '../models/chatUpload.model';
import crypto from 'crypto';
import env from '../config/env';
import { deleteObject, getObject, createUploadUrl } from './storage';
import { planFor, storageUsed } from './plan';
import User from '../models/user.model';
import { SpaceRole } from '../types/space';
import { IUser } from '../types/user';
import { closeSpaceRoom, emitBatched, emitToSpace, isViewing, joinSpaceRoom, leaveSpaceRoom } from '../realtime/io';
import { DEFAULT_TIMEZONE, isTimeZone } from './activity';
import { prefsOf } from './notify';
import { pushEnabled, pushToUsers } from './push';
import { zonedParts } from './schedule';
import { HANDLE_CHARS, avatarUrlOf, usernameKey } from './username';

export const MESSAGE_MAX = 4000;
export const PAGE_SIZE = 50;
const SYNC_LIMIT = 300;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const REPLY_SNIPPET = 200;
const PREVIEW_MAX = 140;
// Per person: at most this many messages in the window
const RATE_COUNT = 20;
const RATE_WINDOW_MS = 10_000;
// A push this soon after the last one in the same chat shows without a buzz
const BUZZ_GAP_MS = 6_000;
const QUIET_FROM = '22:00';
const QUIET_UNTIL = '07:00';
const CACHE_MS = 30_000;
const CLIENT_ID_REGEX = /^[A-Za-z0-9_-]{8,64}$/;
// "@Tobi_✨" in a message; a trailing "." is the end of the sentence
const MENTION_REGEX = new RegExp(`(^|[^${HANDLE_CHARS}])@([${HANDLE_CHARS}]{2,120})`, 'gu');

export type ChatErrorCode =
  | 'not_member'
  | 'admins_only'
  | 'empty'
  | 'too_long'
  | 'bad_request'
  | 'slow_down'
  | 'not_found'
  | 'forbidden'
  | 'edit_window'
  | 'too_big'
  | 'no_storage'
  | 'ai_unavailable';

const CHAT_ERROR_MESSAGES: Record<ChatErrorCode, string> = {
  not_member: "You're not in this space",
  admins_only: 'Only admins can send messages right now',
  empty: 'Type a message first',
  too_long: `Messages can be up to ${MESSAGE_MAX.toLocaleString('en')} characters`,
  bad_request: 'Something about that message was off',
  slow_down: "You're sending messages too fast. Wait a moment",
  not_found: 'That message is gone',
  forbidden: "You can't do that",
  edit_window: 'Messages can only be edited for 15 minutes',
  too_big: 'Files can be up to 25 MB, and voice notes up to 5 minutes',
  no_storage: "You're out of storage. Free some up or upgrade your plan",
  ai_unavailable: "Couldn't get ideas right now. Try again in a moment",
};

const CHAT_ERROR_STATUS: Record<ChatErrorCode, number> = {
  not_member: 404,
  admins_only: 403,
  empty: 400,
  too_long: 400,
  bad_request: 400,
  slow_down: 429,
  not_found: 404,
  forbidden: 403,
  edit_window: 403,
  too_big: 413,
  no_storage: 403,
  ai_unavailable: 503,
};

export class ChatError extends Error {
  code: ChatErrorCode;
  status: number;
  constructor(code: ChatErrorCode) {
    super(CHAT_ERROR_MESSAGES[code]);
    this.code = code;
    this.status = CHAT_ERROR_STATUS[code];
  }
}

const isId = (value: unknown): value is string => typeof value === 'string' && Types.ObjectId.isValid(value);
const oid = (value: string | Types.ObjectId) => new Types.ObjectId(String(value));

// ── Small caches: the same few rows are read on every message ───────────────

type Cached<T> = { value: T; at: number };

const cached = <T>(store: Map<string, Cached<T>>, key: string, load: () => Promise<T>) => {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.value);
  return load().then((value) => {
    store.set(key, { value, at: Date.now() });
    return value;
  });
};

type Membership = { role: SpaceRole } | null;
const memberships = new Map<string, Cached<Membership>>();

// A chat is a space's group chat or a one-to-one chat (DirectChat); both use
// the same messages, delivery and receipts. "spaceId" below means either id.
type SpaceInfo = {
  id: string;
  kind: 'space' | 'dm';
  name: string;
  slug: string;
  onlyAdmins: boolean;
  /** One-to-one chats: the two people in it. */
  memberIds: string[];
} | null;
const spaces = new Map<string, Cached<SpaceInfo>>();

export const spaceInfo = (spaceId: string): Promise<SpaceInfo> =>
  !isId(spaceId)
    ? Promise.resolve(null)
    : cached(spaces, spaceId, async () => {
        const space = await Space.findById(spaceId).select('name slug chat').lean();
        if (space)
          return {
            id: String(space._id),
            kind: 'space',
            name: space.name,
            slug: space.slug,
            onlyAdmins: Boolean(space.chat?.onlyAdmins),
            memberIds: [],
          };
        const direct = await DirectChat.findById(spaceId).select('members.user').lean<IDirectChat>();
        return direct
          ? {
              id: String(direct._id),
              kind: 'dm',
              name: '',
              slug: `dm-${direct._id}`,
              onlyAdmins: false,
              memberIds: direct.members.map((member) => String(member.user)),
            }
          : null;
      });

export const membershipOf = (userId: string, spaceId: string): Promise<Membership> => {
  if (!isId(userId) || !isId(spaceId)) return Promise.resolve(null);
  return cached(memberships, `${userId}:${spaceId}`, async () => {
    const info = await spaceInfo(spaceId);
    if (!info) return null;
    if (info.kind === 'dm') return info.memberIds.includes(userId) ? { role: 'member' as SpaceRole } : null;
    const member = await SpaceMember.findOne({ space: spaceId, user: userId, status: 'active' }).select('role').lean();
    return member ? { role: member.role } : null;
  });
};

type Author = { name: string; firstName: string; username: string | null; avatarUrl: string | null };
const authors = new Map<string, Cached<Author | null>>();

export const authorOf = (userId: string) =>
  cached(authors, userId, async () => {
    const user = await User.findById(userId).select('firstName lastName username avatar').lean();
    return user
      ? {
          name: `${user.firstName} ${user.lastName ?? ''}`.trim(),
          firstName: user.firstName,
          username: user.username ?? null,
          avatarUrl: avatarUrlOf(user),
        }
      : null;
  });

/** Call after someone joins, leaves, changes role, or a space's chat settings change. */
export const forgetChatCache = (input: { userId?: string; spaceId?: string }) => {
  if (input.userId && input.spaceId) memberships.delete(`${input.userId}:${input.spaceId}`);
  else if (input.spaceId) {
    for (const key of memberships.keys()) if (key.endsWith(`:${input.spaceId}`)) memberships.delete(key);
  }
  if (input.spaceId) {
    spaces.delete(input.spaceId);
    recipientsCache.delete(input.spaceId);
  }
  if (input.userId && !input.spaceId) authors.delete(input.userId);
};

export const canModerate = (role: SpaceRole) => role === 'owner' || role === 'admin';

// ── Rate limit ───────────────────────────────────────────────────────────────

const recentSends = new Map<string, number[]>();

const checkRate = (userId: string) => {
  const now = Date.now();
  const times = (recentSends.get(userId) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (times.length >= RATE_COUNT) throw new ChatError('slow_down');
  times.push(now);
  recentSends.set(userId, times);
};

// Old entries would otherwise pile up
setInterval(() => {
  const now = Date.now();
  for (const [userId, times] of recentSends) {
    if (!times.some((at) => now - at < RATE_WINDOW_MS)) recentSends.delete(userId);
  }
}, 60_000).unref();

// ── Shape sent to the app ────────────────────────────────────────────────────

/** Where a chat file is served from. The key is long and random. */
export const mediaUrl = (key: string) => `${env.API_URL}/api/v1/chat-media/${key}`;

const toAttachment = (item: IAttachment) => ({
  id: item.key,
  kind: item.kind,
  name: item.name,
  mime: item.mime,
  size: item.size,
  width: item.width ?? null,
  height: item.height ?? null,
  duration: item.duration ?? null,
  waveform: item.waveform ?? [],
  url: mediaUrl(item.key),
});

/** "📷 Photo" and friends, for previews, replies and pushes. */
export const attachmentLabel = (message: Pick<ISpaceMessage, 'text' | 'attachments'> & { activity?: IActivity | null }) => {
  if (message.activity) return `${message.activity.type === 'poll' ? '📊 Poll' : '💡 Question'}: ${message.activity.question}`;
  const first = message.attachments?.[0];
  if (!first) return message.text;
  const count = message.attachments.length;
  const minutes = (seconds: number | null) =>
    seconds ? ` (${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')})` : '';
  const label =
    first.kind === 'image'
      ? count > 1 ? `📷 ${count} photos` : '📷 Photo'
      : first.kind === 'video'
        ? '🎥 Video'
        : first.kind === 'voice'
          ? `🎤 Voice note${minutes(first.duration)}`
          : first.kind === 'audio'
            ? `🎵 ${first.name}`
            : `📄 ${first.name}`;
  return message.text ? `${label} · ${message.text}` : label;
};

/** A poll or open question as the app shows it. With a viewer, also what they picked. */
export const toActivity = (activity: IActivity, viewer?: string) => {
  const voters = new Set(activity.votes.map((vote) => String(vote.user)));
  const ideas = [...(activity.ideas ?? [])]
    .map((idea) => ({
      id: idea.id,
      text: idea.text,
      author: activity.anonymous ? null : idea.name,
      authorId: activity.anonymous ? null : String(idea.user),
      votes: idea.votes.length,
      at: idea.at,
      ...(viewer && {
        mine: String(idea.user) === viewer,
        voted: idea.votes.some((user) => String(user) === viewer),
      }),
    }))
    .sort((a, b) => b.votes - a.votes || new Date(a.at).getTime() - new Date(b.at).getTime());
  return {
    type: activity.type,
    question: activity.question,
    anonymous: activity.anonymous,
    multiple: activity.multiple,
    closed: activity.closed,
    options: activity.options.map((option) => {
      const picked = activity.votes.filter((vote) => vote.option === option.id);
      return {
        id: option.id,
        text: option.text,
        count: picked.length,
        // Who chose it, unless the poll is anonymous
        voters: activity.anonymous ? [] : picked.slice(0, 50).map((vote) => String(vote.user)),
      };
    }),
    voters: voters.size,
    ideas,
    ...(viewer && {
      mine: activity.votes.filter((vote) => String(vote.user) === viewer).map((vote) => vote.option),
    }),
  };
};

export const toChatMessage = (message: ISpaceMessage, viewer?: string) => {
  const deleted = Boolean(message.deletedAt);
  return {
    id: String(message._id),
    spaceId: String(message.space),
    clientId: message.clientId ?? null,
    author: message.author ? String(message.author) : null,
    authorName: message.authorName,
    authorUsername: message.authorUsername ?? null,
    kind: message.kind,
    text: deleted ? '' : message.text,
    event: message.event ?? null,
    reply:
      message.reply && !deleted
        ? {
            id: String(message.reply.id),
            author: message.reply.author ? String(message.reply.author) : null,
            authorName: message.reply.authorName,
            text: message.reply.text,
          }
        : null,
    mentions: deleted ? [] : message.mentions.map(String),
    attachments: deleted ? [] : (message.attachments ?? []).map(toAttachment),
    activity: message.activity && !deleted ? toActivity(message.activity, viewer) : null,
    reactions: deleted ? [] : message.reactions.map((reaction) => ({ user: String(reaction.user), emoji: reaction.emoji })),
    editedAt: message.editedAt ?? null,
    deletedAt: message.deletedAt ?? null,
    deletedBy: message.deletedBy ? String(message.deletedBy) : null,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
};

export type ChatMessage = ReturnType<typeof toChatMessage>;

// ── Reading ──────────────────────────────────────────────────────────────────

/** A page of history, oldest first. `before` pages back from a message id. */
export const historyOf = async (spaceId: string, before?: unknown, limit = PAGE_SIZE, viewer?: string) => {
  const size = Math.min(Math.max(Number(limit) || PAGE_SIZE, 1), 100);
  const filter: Record<string, unknown> = { space: oid(spaceId) };
  if (isId(before)) filter._id = { $lt: oid(before) };
  const rows = await SpaceMessage.find(filter).sort({ _id: -1 }).limit(size + 1).lean<ISpaceMessage[]>();
  const hasMore = rows.length > size;
  return { messages: rows.slice(0, size).reverse().map((row) => toChatMessage(row, viewer)), hasMore };
};

/**
 * What changed since the app last had the chat: new messages after `after`,
 * and edits, deletes and reactions on older ones since `since`. When too much
 * is new, `reset` tells the app to reload the latest page instead.
 */
export const syncOf = async (spaceId: string, after: unknown, since: unknown, viewer?: string) => {
  const serverTime = new Date();
  if (!isId(after)) {
    const page = await historyOf(spaceId, undefined, undefined, viewer);
    return { reset: true, ...page, changed: [] as ChatMessage[], serverTime };
  }
  const sinceDate = typeof since === 'string' || typeof since === 'number' ? new Date(since) : null;
  const [fresh, changed] = await Promise.all([
    SpaceMessage.find({ space: oid(spaceId), _id: { $gt: oid(after) } })
      .sort({ _id: 1 })
      .limit(SYNC_LIMIT + 1)
      .lean<ISpaceMessage[]>(),
    sinceDate && !Number.isNaN(sinceDate.getTime())
      ? SpaceMessage.find({ space: oid(spaceId), _id: { $lte: oid(after) }, updatedAt: { $gt: sinceDate } })
          .limit(SYNC_LIMIT)
          .lean<ISpaceMessage[]>()
      : Promise.resolve([] as ISpaceMessage[]),
  ]);
  if (fresh.length > SYNC_LIMIT) {
    const page = await historyOf(spaceId, undefined, undefined, viewer);
    return { reset: true, ...page, changed: [] as ChatMessage[], serverTime };
  }
  return {
    reset: false,
    messages: fresh.map((row) => toChatMessage(row, viewer)),
    hasMore: false,
    changed: changed.map((row) => toChatMessage(row, viewer)),
    serverTime,
  };
};

/** Everyone in the chat, with how far each has read. */
export const chatMembersOf = async (spaceId: string) => {
  const info = await spaceInfo(spaceId);
  if (info?.kind === 'dm') {
    const direct = await DirectChat.findById(spaceId).lean<IDirectChat>();
    if (!direct) return [];
    const users = await User.find({ _id: { $in: direct.members.map((member) => member.user) } })
      .select('firstName lastName username avatar')
      .lean<IUser[]>();
    return direct.members
      .map((member) => {
        const user = users.find((item) => String(item._id) === String(member.user));
        if (!user) return null;
        return {
          id: String(user._id),
          name: `${user.firstName} ${user.lastName ?? ''}`.trim(),
          username: user.username ?? null,
          avatarUrl: avatarUrlOf(user),
          role: 'member' as SpaceRole,
          readId: member.readId ? String(member.readId) : null,
          deliveredId: member.deliveredId ? String(member.deliveredId) : null,
        };
      })
      .filter((member): member is NonNullable<typeof member> => Boolean(member));
  }
  const members = await SpaceMember.find({ space: spaceId, status: 'active', user: { $exists: true } })
    .select('user role chatReadId chatDeliveredId')
    .populate<{ user: Pick<IUser, '_id' | 'firstName' | 'lastName' | 'username' | 'avatar'> | null }>(
      'user',
      'firstName lastName username avatar'
    )
    .lean();
  return members
    .filter((member) => member.user)
    .map((member) => ({
      id: String(member.user!._id),
      memberId: String(member._id),
      name: `${member.user!.firstName} ${member.user!.lastName ?? ''}`.trim(),
      username: member.user!.username ?? null,
      avatarUrl: avatarUrlOf(member.user!),
      role: member.role,
      readId: member.chatReadId ? String(member.chatReadId) : null,
      deliveredId: member.chatDeliveredId ? String(member.chatDeliveredId) : null,
    }));
};

// ── Writing ──────────────────────────────────────────────────────────────────

const cleanText = (value: unknown, allowEmpty = false) => {
  if (allowEmpty && (value === undefined || value === null)) return '';
  if (typeof value !== 'string') throw new ChatError('bad_request');
  // Keep line breaks, but not runs of blank lines or trailing space
  const text = value.replace(/\r\n?/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
  if (!text && !allowEmpty) throw new ChatError('empty');
  if (text.length > MESSAGE_MAX) throw new ChatError('too_long');
  return text;
};

/** Handles that tag the whole group at once. */
const EVERYONE = new Set(['all', 'everyone']);

const mentionsIn = async (spaceId: string, text: string) => {
  const names = new Set<string>();
  for (const match of text.matchAll(MENTION_REGEX)) names.add(usernameKey(match[2].replace(/\.+$/, '')));
  if (!names.size) return [] as Types.ObjectId[];
  if ((await spaceInfo(spaceId))?.kind === 'dm') return [];
  const members = await SpaceMember.find({ space: spaceId, status: 'active' }).select('user').lean();
  // @all tags every member
  if ([...names].some((name) => EVERYONE.has(name))) return members.map((member) => member.user as Types.ObjectId);
  const wanted = [...names].slice(0, 20);
  const users = await User.find({
    _id: { $in: members.map((member) => member.user) },
    $or: [
      { usernameKey: { $in: wanted } },
      // Members without a username are tagged by first name
      { username: { $in: [null, ''] }, firstName: { $in: wanted.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) } },
    ],
  })
    .select('_id')
    .lean();
  return users.map((user) => user._id as Types.ObjectId);
};

const requireMember = async (userId: string, spaceId: string) => {
  const membership = await membershipOf(userId, spaceId);
  if (!membership) throw new ChatError('not_member');
  return membership;
};

// ── Delivery order ───────────────────────────────────────────────────────────
// Saves run in parallel, but each space's messages go out in id order: the
// app syncs "everything after the last id I have", so a message must never
// arrive before an older one. Ids are made in order (one process), each takes
// a slot, and a slot is sent once every slot before it is done.

type Slot = { done: boolean; message: ChatMessage | null };
const outboxes = new Map<string, Slot[]>();

const takeSlot = (spaceId: string): Slot => {
  const slot: Slot = { done: false, message: null };
  const queue = outboxes.get(spaceId) ?? [];
  queue.push(slot);
  outboxes.set(spaceId, queue);
  return slot;
};

const settleSlot = (spaceId: string, slot: Slot, message: ChatMessage | null) => {
  slot.done = true;
  slot.message = message;
  const queue = outboxes.get(spaceId);
  if (!queue) return;
  while (queue.length && queue[0].done) {
    const next = queue.shift()!;
    if (next.message) emitBatched(spaceId, 'chat:messages', next.message);
  }
  if (!queue.length) outboxes.delete(spaceId);
};

/** Saves a new message and sends it to the space in order. Null if the save failed. */
export const saveInOrder = async (spaceId: string, fields: Partial<ISpaceMessage>): Promise<ISpaceMessage> => {
  // Id and slot together, with nothing in between, so their order matches
  const _id = new Types.ObjectId();
  const slot = takeSlot(spaceId);
  try {
    const created = await SpaceMessage.create({ ...fields, _id, space: spaceId });
    const saved = created.toObject() as ISpaceMessage;
    settleSlot(spaceId, slot, toChatMessage(saved));
    return saved;
  } catch (error) {
    settleSlot(spaceId, slot, null);
    throw error;
  }
};

// Read and delivered markers. Every phone reports them as messages arrive, so
// in a big busy space that would be a database write per message per member.
// Instead the newest marker per person is kept here and written in bulk about
// once a second, then sent to the space as one list of receipts.
const MARKER_FLUSH_MS = 1_000;
type Marker = {
  spaceId: string;
  userId: string;
  dm: boolean;
  readId: Types.ObjectId | null;
  deliveredId: Types.ObjectId | null;
};
const markers = new Map<string, Marker>();
let markerTimer: NodeJS.Timeout | null = null;

const later = (a: Types.ObjectId | null, b: Types.ObjectId | null) => (!a ? b : !b ? a : a > b ? a : b);

const flushMarkers = async () => {
  markerTimer = null;
  if (!markers.size) return;
  const batch = [...markers.values()];
  markers.clear();
  const groups = batch.filter((marker) => !marker.dm);
  const directs = batch.filter((marker) => marker.dm);
  try {
    if (directs.length)
      await DirectChat.bulkWrite(
        directs.map((marker) => ({
          updateOne: {
            filter: { _id: oid(marker.spaceId), 'members.user': oid(marker.userId) },
            update: {
              $max: {
                ...(marker.readId ? { 'members.$.readId': marker.readId } : {}),
                'members.$.deliveredId': later(marker.readId, marker.deliveredId)!,
              },
            },
          },
        })),
        { ordered: false }
      );
  } catch (error) {
    console.error('Direct chat markers failed:', error);
  }
  try {
    if (groups.length)
    await SpaceMember.bulkWrite(
      groups.map((marker) => ({
        updateOne: {
          filter: { space: oid(marker.spaceId), user: oid(marker.userId), status: 'active' },
          // $max only ever moves a marker forward
          update: {
            $max: {
              ...(marker.readId ? { chatReadId: marker.readId } : {}),
              chatDeliveredId: later(marker.readId, marker.deliveredId)!,
            },
          },
        },
      })),
      { ordered: false }
    );
  } catch (error) {
    console.error('Chat markers failed:', error);
  }
  for (const marker of batch) {
    emitBatched(marker.spaceId, 'chat:receipts', {
      spaceId: marker.spaceId,
      userId: marker.userId,
      readId: marker.readId ? String(marker.readId) : null,
      deliveredId: String(later(marker.readId, marker.deliveredId)),
    });
  }
};

/** Writes any waiting read markers now, e.g. before a read query or on shutdown. */
export const flushChatMarkers = () => flushMarkers();

/** Moves someone's read (or just delivered) marker forward, never back. Written within a second. */
export const markRead = async (userId: string, spaceId: string, messageId: unknown, readToo = true) => {
  if (!isId(messageId)) throw new ChatError('bad_request');
  await requireMember(userId, spaceId);
  const dm = (await spaceInfo(spaceId))?.kind === 'dm';
  const id = oid(messageId);
  const key = `${userId}:${spaceId}`;
  const current = markers.get(key) ?? { spaceId, userId, dm, readId: null, deliveredId: null };
  if (readToo) current.readId = later(current.readId, id);
  else current.deliveredId = later(current.deliveredId, id);
  markers.set(key, current);
  if (readToo) clearPushCount(userId, spaceId);
  markerTimer ??= setTimeout(() => void flushMarkers(), MARKER_FLUSH_MS);
  return true;
};

export const sendMessage = async (
  userId: string,
  spaceId: string,
  input: { clientId?: unknown; text?: unknown; replyTo?: unknown; attachments?: unknown }
): Promise<{ message: ChatMessage; duplicate: boolean }> => {
  if (!isId(spaceId)) throw new ChatError('bad_request');
  if (typeof input.clientId !== 'string' || !CLIENT_ID_REGEX.test(input.clientId)) throw new ChatError('bad_request');
  const clientId = input.clientId;

  // A retry of something already saved: hand back the saved one
  const existing = await SpaceMessage.findOne({ author: userId, clientId }).lean<ISpaceMessage>();
  if (existing) {
    if (String(existing.space) !== spaceId) throw new ChatError('bad_request');
    return { message: toChatMessage(existing), duplicate: true };
  }

  const keys = Array.isArray(input.attachments) ? input.attachments : [];
  if (keys.length > ATTACHMENTS_MAX || keys.some((key) => typeof key !== 'string' || key.length > 64)) {
    throw new ChatError('bad_request');
  }
  const text = cleanText(input.text, keys.length > 0);
  const [membership, space, author] = await Promise.all([
    requireMember(userId, spaceId),
    spaceInfo(spaceId),
    authorOf(userId),
  ]);
  if (!space || !author) throw new ChatError('not_member');
  if (space.onlyAdmins && !canModerate(membership.role)) throw new ChatError('admins_only');
  if (space.kind === 'dm') {
    const other = space.memberIds.find((id) => id !== userId);
    if (!other || !(await sharesSpace(userId, other))) throw new ChatError('forbidden');
  }
  checkRate(userId);
  const attachments = keys.length ? await claimUploads(userId, spaceId, keys as string[]) : [];

  let reply: ISpaceMessage['reply'] = null;
  if (input.replyTo !== undefined && input.replyTo !== null) {
    if (!isId(input.replyTo)) throw new ChatError('bad_request');
    const original = await SpaceMessage.findOne({ _id: input.replyTo, space: spaceId })
      .select('author authorName text kind deletedAt attachments')
      .lean<ISpaceMessage>();
    if (original && !original.deletedAt && original.kind === 'text') {
      reply = {
        id: original._id,
        author: original.author,
        authorName: original.authorName,
        text: attachmentLabel(original).slice(0, REPLY_SNIPPET),
      };
    }
  }

  const mentions = await mentionsIn(spaceId, text);
  let saved: ISpaceMessage;
  try {
    saved = await saveInOrder(spaceId, {
      author: new Types.ObjectId(userId),
      authorName: author.name,
      authorUsername: author.username,
      kind: 'text',
      text,
      reply,
      mentions,
      attachments,
      clientId,
    });
  } catch (error) {
    // The same send arrived twice at once; the other one won
    if ((error as { code?: number }).code === 11000) {
      const winner = await SpaceMessage.findOne({ author: userId, clientId }).lean<ISpaceMessage>();
      if (winner) return { message: toChatMessage(winner), duplicate: true };
    }
    throw error;
  }

  if (attachments.length) {
    void ChatUpload.updateMany(
      { _id: { $in: attachments.map((item) => item.upload) } },
      { $set: { message: saved._id, status: 'ready' } }
    ).catch(() => {});
  }
  const message = toChatMessage(saved);
  // Sending means you've seen everything up to it
  void markRead(userId, spaceId, message.id).catch(() => {});
  if (pushEnabled) void pushChat(space, saved, author).catch((error) => console.error('Chat push failed:', error));
  return { message, duplicate: false };
};

const loadOwn = async (userId: string, messageId: unknown) => {
  if (!isId(messageId)) throw new ChatError('bad_request');
  const message = await SpaceMessage.findById(messageId);
  if (!message || message.deletedAt) throw new ChatError('not_found');
  const membership = await requireMember(userId, String(message.space));
  return { message, membership };
};

export const broadcastUpdate = (message: ISpaceMessage) => {
  const shaped = toChatMessage(message);
  emitToSpace(shaped.spaceId, 'chat:update', shaped);
  return shaped;
};

export const editMessage = async (userId: string, messageId: unknown, value: unknown) => {
  const { message } = await loadOwn(userId, messageId);
  if (message.kind !== 'text' || String(message.author) !== userId) throw new ChatError('forbidden');
  if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) throw new ChatError('edit_window');
  const text = cleanText(value, (message.attachments?.length ?? 0) > 0);
  if (text === message.text) return toChatMessage(message.toObject() as ISpaceMessage);
  message.text = text;
  message.mentions = await mentionsIn(String(message.space), text);
  message.editedAt = new Date();
  await message.save();
  return broadcastUpdate(message.toObject() as ISpaceMessage);
};

export const deleteMessage = async (userId: string, messageId: unknown) => {
  const { message, membership } = await loadOwn(userId, messageId);
  const own = String(message.author) === userId;
  if (message.kind === 'system' || (!own && !canModerate(membership.role))) throw new ChatError('forbidden');
  message.deletedAt = new Date();
  message.deletedBy = new Types.ObjectId(userId);
  message.text = '';
  message.reactions = [];
  message.mentions = [];
  message.reply = null;
  const files = message.attachments ?? [];
  message.attachments = [];
  await message.save();
  if (files.length) void removeUploads(files.map((file) => file.upload));
  return broadcastUpdate(message.toObject() as ISpaceMessage);
};

export const reactToMessage = async (userId: string, messageId: unknown, emoji: unknown) => {
  if (!isId(messageId)) throw new ChatError('bad_request');
  if (emoji !== null && !isReactionEmoji(emoji)) throw new ChatError('bad_request');
  const found = await SpaceMessage.findById(messageId).select('space deletedAt kind').lean();
  if (!found || found.deletedAt || found.kind !== 'text') throw new ChatError('not_found');
  await requireMember(userId, String(found.space));
  const me = oid(userId);
  // One step, so two quick taps can't leave two reactions from the same person
  const updated = await SpaceMessage.findOneAndUpdate(
    { _id: found._id, deletedAt: null },
    [
      {
        $set: {
          reactions: {
            $concatArrays: [
              { $filter: { input: '$reactions', cond: { $ne: ['$$this.user', me] } } },
              emoji ? [{ user: me, emoji }] : [],
            ],
          },
          updatedAt: '$$NOW',
        },
      },
    ],
    { new: true }
  ).lean<ISpaceMessage>();
  if (!updated) throw new ChatError('not_found');
  const reactions = updated.reactions.map((reaction) => ({ user: String(reaction.user), emoji: reaction.emoji }));
  emitToSpace(String(updated.space), 'chat:reactions', {
    spaceId: String(updated.space),
    messageId: String(updated._id),
    reactions,
    updatedAt: updated.updatedAt,
  });
  return { messageId: String(updated._id), reactions };
};

/** A line like "Ada turned on admins only", in the chat itself. */
export const postSystemMessage = async (
  spaceId: string,
  event: { type: string; actor?: string; target?: string; value?: unknown }
) => {
  const saved = await saveInOrder(spaceId, { author: null, kind: 'system', text: '', event });
  return toChatMessage(saved);
};

export const setOnlyAdmins = async (userId: string, spaceId: string, onlyAdmins: boolean) => {
  const membership = await requireMember(userId, spaceId);
  if (!canModerate(membership.role) || (await spaceInfo(spaceId))?.kind !== 'space') throw new ChatError('forbidden');
  const result = await Space.updateOne({ _id: spaceId }, { $set: { 'chat.onlyAdmins': onlyAdmins } });
  forgetChatCache({ spaceId });
  emitToSpace(spaceId, 'chat:settings', { spaceId, onlyAdmins });
  if (result.modifiedCount) {
    const author = await authorOf(userId);
    await postSystemMessage(spaceId, {
      type: onlyAdmins ? 'admins-only-on' : 'admins-only-off',
      actor: author?.name ?? 'An admin',
    });
  }
  return { onlyAdmins };
};

const MUTE_LENGTHS: Record<string, number | null> = {
  '8h': 8 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
  always: null,
};

export const setMuted = async (userId: string, spaceId: string, length: unknown) => {
  await requireMember(userId, spaceId);
  let until: Date | null = null;
  if (length !== null) {
    if (typeof length !== 'string' || !(length in MUTE_LENGTHS)) throw new ChatError('bad_request');
    const span = MUTE_LENGTHS[length];
    until = span === null ? new Date('9999-12-31T00:00:00Z') : new Date(Date.now() + span);
  }
  if ((await spaceInfo(spaceId))?.kind === 'dm') {
    await DirectChat.updateOne(
      { _id: spaceId, 'members.user': oid(userId) },
      { $set: { 'members.$.mutedUntil': until } }
    );
  } else {
    await SpaceMember.updateOne({ space: spaceId, user: userId }, { $set: { chatMutedUntil: until } });
  }
  recipientsCache.delete(spaceId);
  return { mutedUntil: until };
};

/** Unread chat messages per space, for badges. */
export const unreadCounts = async (userId: string) => {
  const members = await SpaceMember.find({ user: userId, status: 'active' }).select('space chatReadId').lean();
  const counts = await Promise.all(
    members.map(async (member) => {
      const filter: Record<string, unknown> = { space: member.space, author: { $ne: oid(userId) }, deletedAt: null };
      if (member.chatReadId) filter._id = { $gt: member.chatReadId };
      // Badges stop counting at 99+
      const unread = await SpaceMessage.countDocuments(filter).limit(100);
      return { spaceId: String(member.space), unread };
    })
  );
  const directs = await directChatsOf(userId);
  const directCounts = await Promise.all(
    directs.map(async ({ chat, me }) => {
      const filter: Record<string, unknown> = { space: chat._id, author: { $ne: oid(userId) }, deletedAt: null };
      if (me.readId) filter._id = { $gt: me.readId };
      return { spaceId: String(chat._id), unread: await SpaceMessage.countDocuments(filter).limit(100) };
    })
  );
  return [...counts, ...directCounts].filter((row) => row.unread > 0);
};

const directChatsOf = async (userId: string) => {
  const chats = await DirectChat.find({ 'members.user': oid(userId) }).lean<IDirectChat[]>();
  return chats.map((chat) => ({
    chat,
    me: chat.members.find((member) => String(member.user) === userId)!,
    other: chat.members.find((member) => String(member.user) !== userId)!,
  }));
};

// Every chat I'm in, newest activity first: the list beside the conversation
export const chatInbox = async (userId: string) => {
  const members = await SpaceMember.find({ user: userId, status: 'active' })
    .select('space role chatReadId chatMutedUntil joinedAt')
    .lean();
  if (!members.length) return [];
  const spaces = await Space.find({ _id: { $in: members.map((member) => member.space) } })
    .select('name slug imageUrl chat')
    .lean();
  const spaceById = new Map(spaces.map((space) => [String(space._id), space]));
  const rows = await Promise.all(
    members.map(async (member) => {
      const space = spaceById.get(String(member.space));
      if (!space) return null;
      const unreadFilter: Record<string, unknown> = {
        space: member.space,
        author: { $ne: oid(userId) },
        deletedAt: null,
      };
      if (member.chatReadId) unreadFilter._id = { $gt: member.chatReadId };
      const [last, unread] = await Promise.all([
        SpaceMessage.findOne({ space: member.space }).sort({ _id: -1 }).lean<ISpaceMessage>(),
        SpaceMessage.countDocuments(unreadFilter).limit(100),
      ]);
      const mutedUntil = member.chatMutedUntil && member.chatMutedUntil.getTime() > Date.now() ? member.chatMutedUntil : null;
      return {
        spaceId: String(space._id),
        slug: space.slug,
        name: space.name,
        imageUrl: space.imageUrl ?? null,
        kind: 'space' as const,
        peer: null as null | { id: string; name: string; username: string | null; avatarUrl: string | null },
        role: member.role,
        onlyAdmins: Boolean(space.chat?.onlyAdmins),
        mutedUntil,
        unread,
        last: last ? toChatMessage(last) : null,
        // Chats with no messages yet sort by when I joined
        activeAt: last ? last.createdAt : member.joinedAt ?? null,
      };
    })
  );
  const directs = await directChatsOf(userId);
  const peers = await User.find({ _id: { $in: directs.map((item) => item.other.user) } })
    .select('firstName lastName username avatar')
    .lean<IUser[]>();
  const directRows = await Promise.all(
    directs.map(async ({ chat, me, other }) => {
      const peer = peers.find((user) => String(user._id) === String(other.user));
      const unreadFilter: Record<string, unknown> = { space: chat._id, author: { $ne: oid(userId) }, deletedAt: null };
      if (me.readId) unreadFilter._id = { $gt: me.readId };
      const [last, unread] = await Promise.all([
        SpaceMessage.findOne({ space: chat._id }).sort({ _id: -1 }).lean<ISpaceMessage>(),
        SpaceMessage.countDocuments(unreadFilter).limit(100),
      ]);
      // A chat nobody has written in yet stays out of the list
      if (!last || !peer) return null;
      const name = `${peer.firstName} ${peer.lastName ?? ''}`.trim();
      const mutedUntil = me.mutedUntil && me.mutedUntil.getTime() > Date.now() ? me.mutedUntil : null;
      return {
        spaceId: String(chat._id),
        slug: `dm-${chat._id}`,
        name,
        imageUrl: avatarUrlOf(peer),
        kind: 'dm' as const,
        peer: { id: String(peer._id), name, username: peer.username ?? null, avatarUrl: avatarUrlOf(peer) },
        role: 'member' as SpaceRole,
        onlyAdmins: false,
        mutedUntil,
        unread,
        last: toChatMessage(last),
        activeAt: last.createdAt,
      };
    })
  );
  return [...rows, ...directRows]
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => new Date(b.activeAt ?? 0).getTime() - new Date(a.activeAt ?? 0).getTime());
};

// ── Push ─────────────────────────────────────────────────────────────────────
// A busy chat must not mean a push per message: each person gets at most one
// push per chat every few seconds. The first buzzes; anything newer in that
// window is folded into one quiet update ("tobi · CSC 301 · 5 new") at its end.

const recipientsCache = new Map<string, Cached<{ user: string; mutedUntil: number }[]>>();
const pushUsers = new Map<string, Cached<{ push: boolean; timeZone: string } | null>>();

const recipientsOf = (spaceId: string) =>
  cached(recipientsCache, spaceId, async () => {
    if ((await spaceInfo(spaceId))?.kind === 'dm') {
      const direct = await DirectChat.findById(spaceId).lean<IDirectChat>();
      return (direct?.members ?? []).map((member) => ({
        user: String(member.user),
        mutedUntil: member.mutedUntil ? member.mutedUntil.getTime() : 0,
      }));
    }
    const members = await SpaceMember.find({ space: spaceId, status: 'active', user: { $exists: true } })
      .select('user chatMutedUntil')
      .lean();
    return members.map((member) => ({
      user: String(member.user),
      mutedUntil: member.chatMutedUntil ? member.chatMutedUntil.getTime() : 0,
    }));
  });

const pushSettingsOf = async (userIds: string[]) => {
  const missing = userIds.filter((id) => {
    const hit = pushUsers.get(id);
    return !hit || Date.now() - hit.at > CACHE_MS * 2;
  });
  if (missing.length) {
    const users = await User.find({ _id: { $in: missing } }).select('timezone notificationPrefs').lean<IUser[]>();
    const found = new Set<string>();
    for (const user of users) {
      found.add(String(user._id));
      pushUsers.set(String(user._id), {
        value: {
          push: prefsOf(user).spaces.push,
          timeZone: user.timezone && isTimeZone(user.timezone) ? user.timezone : DEFAULT_TIMEZONE,
        },
        at: Date.now(),
      });
    }
    for (const id of missing) if (!found.has(id)) pushUsers.set(id, { value: null, at: Date.now() });
  }
  return userIds.map((id) => ({ id, settings: pushUsers.get(id)?.value ?? null }));
};

type PushState = {
  count: number;
  lastSentAt: number;
  timer: NodeJS.Timeout | null;
  latest: { handle: string; body: string; icon?: string; mention: boolean } | null;
};
const pushStates = new Map<string, PushState>();

/** They opened the chat: the next push starts counting from one again. */
const clearPushCount = (userId: string, spaceId: string) => {
  const state = pushStates.get(`${userId}:${spaceId}`);
  if (state) state.count = 0;
};

setInterval(() => {
  const now = Date.now();
  for (const [key, state] of pushStates) {
    if (!state.timer && now - state.lastSentAt > 30 * 60 * 1000) pushStates.delete(key);
  }
}, 5 * 60_000).unref();

const inQuietHours = (timeZone: string) => {
  const { time } = zonedParts(new Date(), timeZone);
  return time >= QUIET_FROM || time < QUIET_UNTIL;
};

const preview = (text: string) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > PREVIEW_MAX ? `${flat.slice(0, PREVIEW_MAX - 1)}…` : flat;
};

const deliverPush = (space: NonNullable<SpaceInfo>, userId: string, state: PushState, silent: boolean) => {
  const latest = state.latest;
  if (!latest) return;
  state.lastSentAt = Date.now();
  state.latest = null;
  const where = space.kind === 'dm' ? '' : ` · ${space.name}`;
  const title = state.count > 1 ? `${latest.handle}${where} · ${state.count} new` : `${latest.handle}${where}`;
  void pushToUsers(
    [userId],
    {
      title,
      body: latest.mention ? `Mentioned you: ${latest.body}` : latest.body,
      url: `/chats/${space.slug}`,
      tag: `chat:${space.id}`,
      kind: 'chat',
      icon: latest.icon,
      silent,
    },
    { ttl: 6 * 60 * 60, urgency: 'high' }
  );
};

/** A poll or question just went up: tell the group like any message. */
export const pushActivity = async (spaceId: string, message: ISpaceMessage) => {
  if (!pushEnabled || !message.author) return;
  const [space, author] = await Promise.all([spaceInfo(spaceId), authorOf(String(message.author))]);
  if (space && author) await pushChat(space, message, author);
};

const pushChat = async (space: NonNullable<SpaceInfo>, message: ISpaceMessage, author: Author) => {
  const authorId = String(message.author);
  const now = Date.now();
  const mentioned = new Set(message.mentions.map(String));
  const repliedTo = message.reply?.author ? String(message.reply.author) : null;
  const members = await recipientsOf(space.id);

  const candidates = members.filter((member) => {
    if (member.user === authorId || isViewing(space.id, member.user)) return false;
    const direct = mentioned.has(member.user) || repliedTo === member.user;
    return direct || member.mutedUntil <= now;
  });
  if (!candidates.length) return;

  const handle = author.username ?? author.firstName;
  const body = preview(attachmentLabel(message));
  const settings = await pushSettingsOf(candidates.map((member) => member.user));

  for (const { id: userId, settings: user } of settings) {
    if (!user?.push) continue;
    const key = `${userId}:${space.id}`;
    const state = pushStates.get(key) ?? { count: 0, lastSentAt: 0, timer: null, latest: null };
    pushStates.set(key, state);
    const mention = mentioned.has(userId);
    const direct = mention || repliedTo === userId || space.kind === 'dm';
    state.count += 1;
    state.latest = { handle, body, icon: author.avatarUrl ?? undefined, mention: mention || Boolean(state.latest?.mention) };
    if (state.timer) continue;
    const wait = state.lastSentAt + BUZZ_GAP_MS - now;
    if (wait <= 0) {
      // Night-time messages still show, just without a buzz; a mention or reply always buzzes
      deliverPush(space, userId, state, !direct && inQuietHours(user.timeZone));
    } else {
      state.timer = setTimeout(() => {
        state.timer = null;
        deliverPush(space, userId, state, !state.latest?.mention);
      }, wait);
      state.timer.unref();
    }
  }
};

// ── Membership changes ───────────────────────────────────────────────────────
// Called by the space routes so live rooms and caches follow who's in a space

export const chatMemberJoined = (userId: string, spaceId: string) => {
  forgetChatCache({ userId, spaceId });
  joinSpaceRoom(userId, spaceId);
  emitToSpace(spaceId, 'chat:members', { spaceId });
};

export const chatMemberLeft = (userId: string, spaceId: string) => {
  forgetChatCache({ userId, spaceId });
  for (const key of shared.keys()) if (key.includes(userId)) shared.delete(key);
  emitToSpace(spaceId, 'chat:members', { spaceId });
  leaveSpaceRoom(userId, spaceId);
};

export const chatMemberChanged = (userId: string, spaceId: string) => {
  forgetChatCache({ userId, spaceId });
  emitToSpace(spaceId, 'chat:members', { spaceId });
};

export const chatSpaceDeleted = async (spaceId: string) => {
  forgetChatCache({ spaceId });
  emitToSpace(spaceId, 'chat:closed', { spaceId });
  closeSpaceRoom(spaceId);
  await SpaceMessage.deleteMany({ space: spaceId });
};

// ── One-to-one chats ─────────────────────────────────────────────────────────

const shared = new Map<string, Cached<boolean>>();

/** Two people can message each other while they share a space. */
export const sharesSpace = (a: string, b: string) =>
  cached(shared, directKey(a, b), async () => {
    const mine = await SpaceMember.find({ user: a, status: 'active' }).select('space').lean();
    if (!mine.length) return false;
    return Boolean(
      await SpaceMember.exists({ user: b, status: 'active', space: { $in: mine.map((member) => member.space) } })
    );
  });

/** The chat with someone, made the first time. */
export const openDirectChat = async (userId: string, otherId: unknown) => {
  if (!isId(otherId) || otherId === userId) throw new ChatError('bad_request');
  if (!(await sharesSpace(userId, otherId))) throw new ChatError('forbidden');
  const key = directKey(userId, otherId);
  const blank = (user: string) => ({ user: oid(user), readId: null, deliveredId: null, mutedUntil: null });
  let chat = await DirectChat.findOne({ key }).lean<IDirectChat>();
  if (!chat) {
    try {
      chat = (await DirectChat.create({ key, members: [blank(userId), blank(otherId)] })).toObject() as IDirectChat;
    } catch (error) {
      // Both opened it at once
      if ((error as { code?: number }).code !== 11000) throw error;
      chat = await DirectChat.findOne({ key }).lean<IDirectChat>();
    }
    if (chat) {
      joinSpaceRoom(userId, String(chat._id));
      joinSpaceRoom(otherId, String(chat._id));
    }
  }
  if (!chat) throw new ChatError('not_found');
  return { spaceId: String(chat._id), slug: `dm-${chat._id}` };
};

/** Everyone you can message, by space: the directory beside the chats list. */
export const chatPeople = async (userId: string) => {
  const mine = await SpaceMember.find({ user: userId, status: 'active' }).select('space role').lean();
  const spaceRows = await Space.find({ _id: { $in: mine.map((member) => member.space) } })
    .select('name slug imageUrl')
    .lean();
  const members = await SpaceMember.find({
    space: { $in: spaceRows.map((space) => space._id) },
    status: 'active',
    user: { $exists: true },
  })
    .select('space user role')
    .populate<{ user: Pick<IUser, '_id' | 'firstName' | 'lastName' | 'username' | 'avatar'> | null }>(
      'user',
      'firstName lastName username avatar'
    )
    .lean();
  return spaceRows
    .map((space) => {
      const people = members
        .filter((member) => member.user && String(member.space) === String(space._id))
        .map((member) => ({
          id: String(member.user!._id),
          name: `${member.user!.firstName} ${member.user!.lastName ?? ''}`.trim(),
          username: member.user!.username ?? null,
          avatarUrl: avatarUrlOf(member.user!),
          role: member.role,
        }))
        .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.name.localeCompare(b.name));
      return {
        spaceId: String(space._id),
        slug: space.slug,
        name: space.name,
        imageUrl: space.imageUrl ?? null,
        role: mine.find((member) => String(member.space) === String(space._id))?.role ?? 'member',
        members: people,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

const ROLE_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2 };

// ── Files ────────────────────────────────────────────────────────────────────

const ATTACHMENTS_MAX = 10;
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const VOICE_MAX_SECONDS = 5 * 60;
const NAME_MAX = 160;

const safeName = (value: unknown) =>
  (typeof value === 'string' ? value : '')
    .replace(/[\u0000-\u001f\\/]+/g, ' ')
    .trim()
    .slice(0, NAME_MAX) || 'file';

/** Starts a chat upload: the browser PUTs the file to uploadUrl, then sends a message with the key. */
export const startUpload = async (
  userId: string,
  spaceId: string,
  input: Record<string, unknown>,
  origin?: string
) => {
  await requireMember(userId, spaceId);
  const kind = input.kind as AttachmentKind;
  if (!ATTACHMENT_KINDS.includes(kind)) throw new ChatError('bad_request');
  const size = Number(input.size);
  const duration = input.duration === undefined || input.duration === null ? null : Number(input.duration);
  if (!Number.isFinite(size) || size <= 0) throw new ChatError('bad_request');
  if (size > UPLOAD_MAX_BYTES) throw new ChatError('too_big');
  if (kind === 'voice' && (duration === null || !Number.isFinite(duration) || duration <= 0)) throw new ChatError('bad_request');
  if (kind === 'voice' && duration! > VOICE_MAX_SECONDS + 1) throw new ChatError('too_big');
  const mime = typeof input.mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(input.mime) ? input.mime : 'application/octet-stream';
  if ((kind === 'image' && !mime.startsWith('image/')) || (kind === 'video' && !mime.startsWith('video/'))) {
    throw new ChatError('bad_request');
  }
  const { limits } = await planFor(userId);
  if ((await storageUsed(userId)) + size > limits.storageBytes) throw new ChatError('no_storage');

  const key = crypto.randomBytes(24).toString('base64url');
  const path = `chat/${spaceId}/${key}`;
  const number = (value: unknown) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : null);
  const waveform = Array.isArray(input.waveform)
    ? input.waveform.slice(0, 64).map((value) => Math.max(0, Math.min(100, Math.round(Number(value) || 0))))
    : [];
  await ChatUpload.create({
    chat: oid(spaceId),
    owner: oid(userId),
    key,
    path,
    kind,
    name: safeName(input.name),
    mime,
    size,
    width: number(input.width),
    height: number(input.height),
    duration: duration !== null && Number.isFinite(duration) ? Math.round(duration * 10) / 10 : null,
    waveform,
  });
  const uploadUrl = await createUploadUrl(path, mime, origin);
  return { key, uploadUrl, url: mediaUrl(key) };
};

/** Checks each upload arrived whole, then attaches it to the message. */
const claimUploads = async (userId: string, spaceId: string, keys: string[]): Promise<IAttachment[]> => {
  const uploads = await ChatUpload.find({ key: { $in: keys }, owner: oid(userId), chat: oid(spaceId), message: null }).lean<IChatUpload[]>();
  if (uploads.length !== new Set(keys).size) throw new ChatError('bad_request');
  const stored = await Promise.all(uploads.map((upload) => getObject(upload.path)));
  if (stored.some((object, index) => !object || object.size > UPLOAD_MAX_BYTES || object.size === 0 || Math.abs(object.size - uploads[index].size) > 1024)) {
    throw new ChatError('bad_request');
  }
  return keys.map((key) => {
    const upload = uploads.find((item) => item.key === key)!;
    return {
      upload: upload._id,
      key: upload.key,
      kind: upload.kind,
      name: upload.name,
      mime: upload.mime,
      size: upload.size,
      width: upload.width,
      height: upload.height,
      duration: upload.duration,
      waveform: upload.waveform,
    };
  });
};

const removeUploads = async (ids: Types.ObjectId[]) => {
  try {
    const uploads = await ChatUpload.find({ _id: { $in: ids } }).lean<IChatUpload[]>();
    await Promise.all(uploads.map((upload) => deleteObject(upload.path).catch(() => {})));
    await ChatUpload.deleteMany({ _id: { $in: ids } });
  } catch (error) {
    console.error('Chat file cleanup failed:', error);
  }
};

/** A file by its key, for serving. */
export const uploadByKey = (key: string) =>
  typeof key === 'string' && /^[\w-]{20,64}$/.test(key) ? ChatUpload.findOne({ key }).lean<IChatUpload>() : null;

// Uploads never sent within a day are removed
setInterval(async () => {
  try {
    const stale = await ChatUpload.find({ message: null, createdAt: { $lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } })
      .select('_id')
      .limit(200)
      .lean();
    if (stale.length) await removeUploads(stale.map((item) => item._id));
  } catch {}
}, 60 * 60 * 1000).unref();
