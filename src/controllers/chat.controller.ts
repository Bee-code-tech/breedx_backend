import { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import env from '../config/env';
import DirectChat, { IDirectChat } from '../models/directChat.model';
import { AuthRequest } from '../types/auth';
import { ISpace, SpaceRole } from '../types/space';
import {
  addIdea,
  brainstormOf,
  cancelInvite,
  closeActivity,
  createPoll,
  createPrompt,
  endBrainstorm,
  listRecaps,
  inviteHost,
  respondToInvite,
  startBrainstorm,
  suggestQuestions,
  voteIdea,
  votePoll,
} from '../utils/brainstorm';
import {
  ChatError,
  chatInbox,
  chatMembersOf,
  chatPeople,
  deleteMessage,
  editMessage,
  flushChatMarkers,
  historyOf,
  markRead,
  openDirectChat,
  reactToMessage,
  sendMessage,
  setMuted,
  setOnlyAdmins,
  startUpload,
  syncOf,
  unreadCounts,
  uploadByKey,
} from '../utils/chat';
import { sendError, sendSuccess } from '../utils/response';
import { getObject, isLocalStorage, readObject, takeLocalUpload, writeLocalObject } from '../utils/storage';
import { loadSpace } from './space.controller';

// Chat errors carry their own status; anything else goes to the error handler
const fail = (res: Response, next: NextFunction, error: unknown) => {
  if (error instanceof ChatError) return sendError(res, error.message, error.status, { code: error.code });
  next(error);
};

type LoadedChat = {
  userId: string;
  chatId: string;
  kind: 'space' | 'dm';
  role: SpaceRole;
  readId: Types.ObjectId | null;
  mutedUntil: Date | null;
  onlyAdmins: boolean;
  space: ISpace | null;
  peerId: string | null;
};

/**
 * Every chat route takes a :slug: a space's slug for its group chat, or
 * "dm-<id>" for a one-to-one chat. Answers 404 if you're not in it.
 */
const loadChat = async (req: AuthRequest, res: Response): Promise<LoadedChat | null> => {
  const slug = String(req.params.slug);
  const userId = req.user!.id;
  if (slug.startsWith('dm-')) {
    const id = slug.slice(3);
    const chat = Types.ObjectId.isValid(id) ? await DirectChat.findById(id).lean<IDirectChat>() : null;
    const me = chat?.members.find((member) => String(member.user) === userId);
    if (!chat || !me) {
      sendError(res, 'Chat not found', 404);
      return null;
    }
    const other = chat.members.find((member) => String(member.user) !== userId);
    return {
      userId,
      chatId: String(chat._id),
      kind: 'dm',
      role: 'member',
      readId: me.readId,
      mutedUntil: me.mutedUntil,
      onlyAdmins: false,
      space: null,
      peerId: other ? String(other.user) : null,
    };
  }
  const found = await loadSpace(req, res);
  if (!found) return null;
  return {
    userId,
    chatId: String(found.space._id),
    kind: 'space',
    role: found.membership.role,
    readId: found.membership.chatReadId ?? null,
    mutedUntil: found.membership.chatMutedUntil ?? null,
    onlyAdmins: Boolean(found.space.chat?.onlyAdmins),
    space: found.space as unknown as ISpace,
    peerId: null,
  };
};

const route =
  (run: (chat: LoadedChat, req: AuthRequest) => Promise<unknown>, status = 200) =>
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const chat = await loadChat(req, res);
      if (!chat) return;
      sendSuccess(res, await run(chat, req), undefined, status);
    } catch (error) {
      fail(res, next, error);
    }
  };

// GET /:slug/chat?before=<id> — the first page also brings members, settings and the brainstorm
export const getChat = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    // Read markers are written about once a second; make sure this answer has the latest
    if (!req.query.before) await flushChatMarkers();
    const chat = await loadChat(req, res);
    if (!chat) return;
    const before = req.query.before;
    const page = await historyOf(chat.chatId, before, Number(req.query.limit) || undefined, chat.userId);
    if (before) {
      sendSuccess(res, page);
      return;
    }
    const members = await chatMembersOf(chat.chatId);
    const peer = chat.peerId ? (members.find((member) => member.id === chat.peerId) ?? null) : null;
    sendSuccess(res, {
      ...page,
      spaceId: chat.chatId,
      kind: chat.kind,
      name: chat.space?.name ?? peer?.name ?? '',
      imageUrl: chat.space?.imageUrl ?? peer?.avatarUrl ?? null,
      description: chat.space?.description ?? null,
      spaceSlug: chat.space?.slug ?? null,
      peer: peer ? { id: peer.id, name: peer.name, username: peer.username, avatarUrl: peer.avatarUrl } : null,
      members,
      onlyAdmins: chat.onlyAdmins,
      role: chat.role,
      readId: chat.readId ? String(chat.readId) : null,
      mutedUntil: chat.mutedUntil ?? null,
      brainstorm: chat.space ? await brainstormOf(chat.space) : null,
      serverTime: new Date(),
    });
  } catch (error) {
    fail(res, next, error);
  }
};

export const getChatMembers = route((chat) => chatMembersOf(chat.chatId));
export const syncChat = route((chat, req) => syncOf(chat.chatId, req.query.after, req.query.since, chat.userId));

// The message routes below are the fallback for when the live connection is down
export const postChatMessage = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const chat = await loadChat(req, res);
    if (!chat) return;
    const { message, duplicate } = await sendMessage(chat.userId, chat.chatId, req.body ?? {});
    sendSuccess(res, message, undefined, duplicate ? 200 : 201);
  } catch (error) {
    fail(res, next, error);
  }
};
export const patchChatMessage = route((chat, req) => editMessage(chat.userId, req.params.id, req.body?.text));
export const removeChatMessage = route((chat, req) => deleteMessage(chat.userId, req.params.id));
export const reactChatMessage = route((chat, req) =>
  reactToMessage(chat.userId, req.params.id, req.body?.emoji ?? null)
);
export const readChat = route(async (chat, req) => {
  await markRead(chat.userId, chat.chatId, req.body?.messageId, true);
  return null;
});
export const updateChatSettings = route(async (chat, req) => {
  if (typeof req.body?.onlyAdmins !== 'boolean') throw new ChatError('bad_request');
  return setOnlyAdmins(chat.userId, chat.chatId, req.body.onlyAdmins);
});
export const muteChat = route((chat, req) => setMuted(chat.userId, chat.chatId, req.body?.for ?? null));

// POST /:slug/chat/uploads { kind, name, mime, size, duration?, width?, height?, waveform? }
export const startChatUpload = route((chat, req) => {
  const origin = req.headers.origin;
  return startUpload(
    chat.userId,
    chat.chatId,
    req.body ?? {},
    origin && env.CLIENT_ORIGINS.includes(origin) ? origin : undefined
  );
}, 201);

// Brainstorm (group chats only)
const groupOnly = (chat: LoadedChat) => {
  if (chat.kind !== 'space') throw new ChatError('bad_request');
  return chat.chatId;
};
export const brainstormInvite = route((chat, req) =>
  inviteHost(chat.userId, groupOnly(chat), req.body?.userId, req.body?.topic)
);
export const brainstormRespond = route((chat, req) => respondToInvite(chat.userId, groupOnly(chat), req.body?.accept));
export const brainstormStart = route((chat, req) =>
  startBrainstorm(chat.userId, groupOnly(chat), req.body?.topic, req.body?.minutes, req.body?.visibility)
);
export const brainstormPoll = route((chat, req) => createPoll(chat.userId, groupOnly(chat), req.body ?? {}), 201);
export const brainstormPrompt = route((chat, req) => createPrompt(chat.userId, groupOnly(chat), req.body ?? {}), 201);
export const brainstormSuggest = route(async (chat) => ({ items: await suggestQuestions(chat.userId, groupOnly(chat)) }));
export const activityVote = route((chat, req) =>
  votePoll(chat.userId, groupOnly(chat), req.params.messageId, req.body?.options)
);
export const activityIdea = route((chat, req) => addIdea(chat.userId, groupOnly(chat), req.params.messageId, req.body?.text));
export const activityIdeaVote = route((chat, req) =>
  voteIdea(chat.userId, groupOnly(chat), req.params.messageId, req.params.ideaId)
);
export const activityClose = route((chat, req) => closeActivity(chat.userId, groupOnly(chat), req.params.messageId));
export const brainstormList = route((chat) => listRecaps(groupOnly(chat)));
export const brainstormEnd = route((chat) => endBrainstorm(chat.userId, groupOnly(chat)));
export const brainstormCancel = route((chat) => cancelInvite(chat.userId, groupOnly(chat)));

const forUser =
  (run: (userId: string, req: AuthRequest) => Promise<unknown>, flush = false) =>
  async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (flush) await flushChatMarkers();
      sendSuccess(res, await run(req.user!.id, req));
    } catch (error) {
      fail(res, next, error);
    }
  };

// GET /spaces/chat/unread — badge counts for every chat
export const getUnreadChats = forUser((userId) => unreadCounts(userId), true);
// GET /spaces/chat/inbox — every chat I'm in with its last message
export const getChatInbox = forUser((userId) => chatInbox(userId), true);
// GET /spaces/chat/people — everyone you can message, grouped by space
export const getChatPeople = forUser((userId) => chatPeople(userId));
// POST /spaces/chat/direct { userId } — the one-to-one chat with someone, made the first time
export const openDirect = forUser((userId, req) => openDirectChat(userId, req.body?.userId));

// GET /api/v1/chat-media/:key — a chat file. Public by its long random key (as
// <img> tags need), with byte ranges so audio and video can seek (Safari needs it).
export const serveChatMedia = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const upload = await uploadByKey(String(req.params.key));
    const stored = upload ? await getObject(upload.path) : null;
    if (!upload || !stored) {
      res.status(404).end();
      return;
    }
    const size = stored.size;
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', upload.mime);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const inline = ['image', 'video', 'audio', 'voice'].includes(upload.kind) && !/svg|html|xml/i.test(upload.mime);
    res.setHeader(
      'Content-Disposition',
      `${inline && req.query.download === undefined ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(upload.name)}`
    );
    const range = typeof req.headers.range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(req.headers.range) : null;
    let start = 0;
    let end = size - 1;
    if (range) {
      if (range[1] === '' && range[2] !== '') {
        start = Math.max(0, size - Number(range[2]));
      } else {
        start = Number(range[1] || 0);
        end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      }
      if (start > end || start >= size) {
        res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
        return;
      }
      res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = readObject(upload.path, range ? { start, end } : undefined);
    stream.on('error', (error) => {
      console.error('Chat media failed:', error);
      res.destroy();
    });
    stream.pipe(res);
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/dev-upload/:token — local storage only, standing in for Google's upload URL
export const devUpload = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const target = isLocalStorage() ? takeLocalUpload(String(req.params.token)) : null;
    if (!target) {
      res.status(404).end();
      return;
    }
    await writeLocalObject(target.name, req, target.contentType);
    res.status(200).json({ ok: true });
  } catch (error) {
    next(error);
  }
};
