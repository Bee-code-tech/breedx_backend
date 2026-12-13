import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import Announcement, { IAnnouncement } from '../models/announcement.model';
import AnnouncementReply, { IAnnouncementReply } from '../models/announcementReply.model';
import { isReactionEmoji } from '../models/spaceMessage.model';
import { emitToSpace } from '../realtime/io';
import { pushEnabled, pushToUsers } from '../utils/push';
import { avatarUrlOf } from '../utils/username';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { sendError, sendSuccess } from '../utils/response';
import { notifySpace } from '../utils/spaceNotify';
import { loadSpace } from './space.controller';

const TITLE_MAX = 120;
const REPLY_MAX = 1000;
const BODY_MAX = 2000;
const PAGE = 50;

const canPost = (role: string) => role === 'owner' || role === 'admin';
const isId = (value: unknown): value is string => typeof value === 'string' && Types.ObjectId.isValid(value);

const toPublic = (
  item: IAnnouncement,
  viewerId: string,
  avatars: Map<string, string | null>
) => ({
  id: String(item._id),
  title: item.title,
  body: item.body,
  important: item.important,
  pinned: item.pinned,
  authorName: String(item.author) === viewerId ? 'You' : item.authorName,
  authorAvatar: avatars.get(String(item.author)) ?? null,
  isMine: String(item.author) === viewerId,
  createdAt: item.createdAt.toISOString(),
  reactions: summarize(item.reactions ?? [], viewerId),
  myReaction: (item.reactions ?? []).find((reaction) => String(reaction.user) === viewerId)?.emoji ?? null,
  replyCount: item.replyCount ?? 0,
});

/** Emoji with counts, most used first. */
const summarize = (reactions: { user: Types.ObjectId; emoji: string }[], viewerId: string) => {
  const counts = new Map<string, { emoji: string; count: number; mine: boolean }>();
  for (const reaction of reactions) {
    const entry = counts.get(reaction.emoji) ?? { emoji: reaction.emoji, count: 0, mine: false };
    entry.count += 1;
    if (String(reaction.user) === viewerId) entry.mine = true;
    counts.set(reaction.emoji, entry);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
};

const loadItem = async (spaceId: Types.ObjectId, id: unknown) =>
  isId(id) ? Announcement.findOne({ _id: id, space: spaceId }) : null;

const toReply = (reply: IAnnouncementReply, viewerId: string, people: Map<string, { avatarUrl: string | null; username: string | null }>) => ({
  id: String(reply._id),
  text: reply.text,
  authorId: String(reply.author),
  authorName: reply.authorName,
  authorUsername: people.get(String(reply.author))?.username ?? null,
  authorAvatar: people.get(String(reply.author))?.avatarUrl ?? null,
  isMine: String(reply.author) === viewerId,
  createdAt: reply.createdAt.toISOString(),
});

const repliesFor = async (announcementId: Types.ObjectId, viewerId: string) => {
  const replies = await AnnouncementReply.find({ announcement: announcementId }).sort({ createdAt: 1 }).limit(200).lean<IAnnouncementReply[]>();
  const users = await User.find({ _id: { $in: [...new Set(replies.map((reply) => String(reply.author)))] } })
    .select('avatar username')
    .lean();
  const people = new Map(
    users.map((user) => [String(user._id), { avatarUrl: avatarUrlOf(user as never), username: (user as { username?: string }).username ?? null }])
  );
  return replies.map((reply) => toReply(reply, viewerId, people));
};

// Everyone in the space sees reactions and replies arrive
const announceChange = (spaceId: Types.ObjectId, id: string) =>
  emitToSpace(String(spaceId), 'announcement:update', { spaceId: String(spaceId), id });

// PUT /api/v1/spaces/:slug/announcements/:id/reaction { emoji | null } — anyone in the space
export const reactToAnnouncement = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const emoji = req.body?.emoji ?? null;
    if (emoji !== null && !isReactionEmoji(emoji)) return sendError(res, 'Pick an emoji', 400);
    const item = await loadItem(found.space._id as Types.ObjectId, req.params.id);
    if (!item) return sendError(res, 'Announcement not found', 404);
    const me = new Types.ObjectId(found.userId);
    // One step, so two quick taps can't leave two reactions from the same person
    const updated = await Announcement.findOneAndUpdate(
      { _id: item._id },
      [
        {
          $set: {
            reactions: {
              $concatArrays: [
                { $filter: { input: { $ifNull: ['$reactions', []] }, cond: { $ne: ['$$this.user', me] } } },
                emoji ? [{ user: me, emoji }] : [],
              ],
            },
          },
        },
      ],
      { new: true }
    ).lean<IAnnouncement>();
    if (!updated) return sendError(res, 'Announcement not found', 404);
    sendSuccess(res, {
      id: String(updated._id),
      reactions: summarize(updated.reactions ?? [], found.userId),
      myReaction: emoji,
    });
    announceChange(found.space._id as Types.ObjectId, String(updated._id));
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/spaces/:slug/announcements/:id/replies
export const listReplies = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const item = await loadItem(found.space._id as Types.ObjectId, req.params.id);
    if (!item) return sendError(res, 'Announcement not found', 404);
    sendSuccess(res, await repliesFor(item._id, found.userId));
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces/:slug/announcements/:id/replies { text } — anyone in the space
export const postReply = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, userId } = found;
    const text = typeof req.body?.text === 'string' ? req.body.text.replace(/\r\n?/g, '\n').trim() : '';
    if (!text) return sendError(res, 'Write a reply', 400);
    if (text.length > REPLY_MAX) return sendError(res, `Keep replies under ${REPLY_MAX} characters`, 400);
    const item = await loadItem(space._id as Types.ObjectId, req.params.id);
    if (!item) return sendError(res, 'Announcement not found', 404);
    const author = await User.findById(userId).select('firstName lastName username').lean();
    const authorName = author ? `${author.firstName} ${author.lastName ?? ''}`.trim() : 'A student';
    await AnnouncementReply.create({ announcement: item._id, space: space._id, author: userId, authorName, text });
    await Announcement.updateOne({ _id: item._id }, { $inc: { replyCount: 1 } });
    sendSuccess(res, await repliesFor(item._id, userId), 'Reply sent', 201);
    announceChange(space._id as Types.ObjectId, String(item._id));
    // The person who posted it hears about replies
    if (pushEnabled && String(item.author) !== userId) {
      void pushToUsers([String(item.author)], {
        title: `${author?.username ?? author?.firstName ?? 'Someone'} replied · ${space.name}`,
        body: text.replace(/\s+/g, ' ').slice(0, 160),
        url: `/classes/${space.slug}?tab=announcements`,
        tag: `announcement:${item._id}`,
        kind: 'space-announcement',
      });
    }
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug/announcements/:id/replies/:replyId — its author, or the owner and admins
export const deleteReply = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    const item = await loadItem(space._id as Types.ObjectId, req.params.id);
    const reply = item && isId(req.params.replyId)
      ? await AnnouncementReply.findOne({ _id: req.params.replyId, announcement: item._id })
      : null;
    if (!item || !reply) return sendError(res, 'Reply not found', 404);
    if (String(reply.author) !== userId && !canPost(membership.role)) return sendError(res, "You can't remove this reply", 403);
    await reply.deleteOne();
    await Announcement.updateOne({ _id: item._id, replyCount: { $gt: 0 } }, { $inc: { replyCount: -1 } });
    sendSuccess(res, await repliesFor(item._id, userId));
    announceChange(space._id as Types.ObjectId, String(item._id));
  } catch (error) {
    next(error);
  }
};

const listFor = async (spaceId: Types.ObjectId, viewerId: string) => {
  const items = await Announcement.find({ space: spaceId }).sort({ pinned: -1, createdAt: -1 }).limit(PAGE).lean<IAnnouncement[]>();
  const authors = await User.find({ _id: { $in: [...new Set(items.map((item) => String(item.author)))] } })
    .select('avatar')
    .lean();
  const avatars = new Map(authors.map((author) => [String(author._id), (author as { avatar?: string }).avatar ?? null]));
  return items.map((item) => toPublic(item, viewerId, avatars));
};

// GET /api/v1/spaces/:slug/announcements: newest first, pinned on top
export const listAnnouncements = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    sendSuccess(res, {
      announcements: await listFor(found.space._id as Types.ObjectId, found.userId),
      canPost: canPost(found.membership.role),
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces/:slug/announcements { title?, body, important? }
export const createAnnouncement = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canPost(membership.role)) return sendError(res, 'Only the owner and admins can post announcements', 403);

    const title = typeof req.body?.title === 'string' ? req.body.title.trim().replace(/\s+/g, ' ') : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    const important = req.body?.important === true;
    if (!body) return sendError(res, 'Write the announcement', 400);
    if (title.length > TITLE_MAX) return sendError(res, `Keep the title under ${TITLE_MAX} characters`, 400);
    if (body.length > BODY_MAX) return sendError(res, `Keep it under ${BODY_MAX} characters`, 400);

    const author = await User.findById(userId).select('firstName lastName').lean();
    const authorName = author ? `${author.firstName} ${author.lastName ?? ''}`.trim() : 'A student';
    await Announcement.create({ space: space._id, author: userId, authorName, title, body, important });

    sendSuccess(
      res,
      { announcements: await listFor(space._id as Types.ObjectId, userId), canPost: true },
      'Announcement sent',
      201
    );

    // Everyone else hears it straight away; important ones even in quiet hours
    const preview = body.replace(/\s+/g, ' ');
    void notifySpace(space, userId, {
      kind: 'space-announcement',
      title: (who) => `${important ? '📢 ' : ''}${title || `${who} posted in ${space.name}`}`,
      body: (title ? `${author?.firstName ?? 'Someone'}: ${preview}` : preview).slice(0, 180),
      tab: 'announcements',
      urgent: important,
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/spaces/:slug/announcements/:id { pinned }
export const updateAnnouncement = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canPost(membership.role)) return sendError(res, 'Only the owner and admins can manage announcements', 403);
    const item = isId(req.params.id) ? await Announcement.findOne({ _id: req.params.id, space: space._id }) : null;
    if (!item) return sendError(res, 'Announcement not found', 404);
    if (typeof req.body?.pinned === 'boolean') item.pinned = req.body.pinned;
    await item.save();
    sendSuccess(res, { announcements: await listFor(space._id as Types.ObjectId, userId), canPost: true });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug/announcements/:id: the author, owner or admins
export const deleteAnnouncement = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    const item = isId(req.params.id) ? await Announcement.findOne({ _id: req.params.id, space: space._id }) : null;
    if (!item) return sendError(res, 'Announcement not found', 404);
    if (!canPost(membership.role) && String(item.author) !== userId) {
      return sendError(res, 'Only the owner and admins can remove announcements', 403);
    }
    await item.deleteOne();
    await AnnouncementReply.deleteMany({ announcement: item._id });
    sendSuccess(res, { announcements: await listFor(space._id as Types.ObjectId, userId), canPost: canPost(membership.role) });
  } catch (error) {
    next(error);
  }
};
