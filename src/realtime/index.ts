import type { Server as HttpServer } from 'http';
import { Server, Socket } from 'socket.io';
import env from '../config/env';
import Session from '../models/session.model';
import DirectChat from '../models/directChat.model';
import SpaceMember from '../models/spaceMember.model';
import {
  ChatError,
  deleteMessage,
  editMessage,
  markRead,
  membershipOf,
  reactToMessage,
  sendMessage,
  syncOf,
} from '../utils/chat';
import { verifyToken } from '../utils/token';
import { setIo, spaceRoom, startViewing, stopViewing, userRoom } from './io';
import { attachTutorLive } from './tutorLive';

type Ack = (response: { ok: true; data: unknown } | { ok: false; error: string; message: string }) => void;

type SocketData = { userId: string; viewing: string | null };

// Typing pings from one person, at most this often
const TYPING_GAP_MS = 1_500;

const spaceIdOf = (payload: unknown) =>
  payload && typeof payload === 'object' && typeof (payload as { spaceId?: unknown }).spaceId === 'string'
    ? (payload as { spaceId: string }).spaceId
    : '';

/**
 * Runs an event handler and answers through the socket's acknowledgement, so
 * the app always hears back: the result, or why it didn't work.
 */
const handle = (
  socket: Socket,
  event: string,
  run: (payload: Record<string, unknown>, data: SocketData) => Promise<unknown>
) => {
  socket.on(event, async (payload: unknown, ack?: unknown) => {
    const reply = typeof ack === 'function' ? (ack as Ack) : null;
    try {
      const body = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      const data = await run(body, socket.data as SocketData);
      reply?.({ ok: true, data });
    } catch (error) {
      if (error instanceof ChatError) {
        reply?.({ ok: false, error: error.code, message: error.message });
      } else {
        console.error(`Socket ${event} failed:`, error);
        reply?.({ ok: false, error: 'server', message: 'Something went wrong. Try again' });
      }
    }
  });
};

const requireMember = async (userId: string, spaceId: string) => {
  const membership = await membershipOf(userId, spaceId);
  if (!membership) throw new ChatError('not_member');
  return membership;
};

/**
 * Live updates over the same address and port as the API (path /socket.io),
 * so nginx and pm2 need nothing extra. Everything is saved to the database
 * first; the socket only carries it to whoever's online.
 */
export const initRealtime = (server: HttpServer) => {
  const io = new Server(server, {
    path: '/socket.io',
    cors: { origin: env.CLIENT_ORIGINS, credentials: true },
    // Pings keep proxies from closing a quiet connection and spot dead ones
    pingInterval: 25_000,
    pingTimeout: 20_000,
    // Chat messages + live 16kHz PCM audio chunks for Gemini Live Tutor
    maxHttpBufferSize: 256 * 1024,
    // A short drop (tunnel, lift, network switch) picks up where it left off
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000, skipMiddlewares: true },
  });
  setIo(io);

  // Same token as the API. A stale one gets "unauthorized" and the app refreshes it
  io.use(async (socket, next) => {
    try {
      const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
      const payload = token ? verifyToken(token, 'access') : null;
      const session =
        payload?.sid &&
        (await Session.exists({ _id: payload.sid, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } }));
      if (!payload || !session) return next(new Error('unauthorized'));
      socket.data = { userId: payload.id, viewing: null } satisfies SocketData;
      next();
    } catch (error) {
      console.error('Socket auth failed:', error);
      next(new Error('server'));
    }
  });

  io.on('connection', async (socket) => {
    const data = socket.data as SocketData;
    const userId = data.userId;

    // Every space you're in, so new messages and badges reach you anywhere in the app
    if (!socket.recovered) {
      socket.join(userRoom(userId));
      try {
        const [spaces, directs] = await Promise.all([
          SpaceMember.find({ user: userId, status: 'active' }).select('space').lean(),
          DirectChat.find({ 'members.user': userId }).select('_id').lean(),
        ]);
        socket.join([
          ...spaces.map((member) => spaceRoom(String(member.space))),
          ...directs.map((chat) => spaceRoom(String(chat._id))),
        ]);
      } catch (error) {
        console.error('Socket rooms failed:', error);
      }
    }
    socket.emit('ready', { userId });
    attachTutorLive(socket, userId);

    const stopView = () => {
      if (data.viewing) stopViewing(data.viewing, userId);
      data.viewing = null;
    };

    // The chat that's open and on screen, or null when it's closed or hidden
    handle(socket, 'chat:view', async (payload) => {
      const spaceId = spaceIdOf(payload);
      stopView();
      if (spaceId) {
        await requireMember(userId, spaceId);
        socket.join(spaceRoom(spaceId));
        data.viewing = spaceId;
        startViewing(spaceId, userId);
      }
      return null;
    });

    handle(socket, 'chat:send', async (payload) => {
      const { message } = await sendMessage(userId, spaceIdOf(payload), payload);
      return message;
    });

    handle(socket, 'chat:edit', (payload) => editMessage(userId, payload.messageId, payload.text));
    handle(socket, 'chat:delete', (payload) => deleteMessage(userId, payload.messageId));
    handle(socket, 'chat:react', (payload) => reactToMessage(userId, payload.messageId, payload.emoji ?? null));
    handle(socket, 'chat:read', (payload) => markRead(userId, spaceIdOf(payload), payload.messageId, true));
    handle(socket, 'chat:delivered', (payload) => markRead(userId, spaceIdOf(payload), payload.messageId, false));

    handle(socket, 'chat:sync', async (payload) => {
      const spaceId = spaceIdOf(payload);
      await requireMember(userId, spaceId);
      return syncOf(spaceId, payload.after, payload.since, userId);
    });

    // Who's online in a space right now
    handle(socket, 'chat:online', async (payload) => {
      const spaceId = spaceIdOf(payload);
      await requireMember(userId, spaceId);
      const sockets = await io.in(spaceRoom(spaceId)).fetchSockets();
      return [...new Set(sockets.map((peer) => (peer.data as SocketData).userId))];
    });

    let lastTyping = 0;
    socket.on('chat:typing', async (payload: unknown) => {
      const spaceId = spaceIdOf(payload);
      const typing = Boolean((payload as { typing?: unknown })?.typing);
      const now = Date.now();
      if (typing && now - lastTyping < TYPING_GAP_MS) return;
      lastTyping = typing ? now : 0;
      if (!spaceId || !(await membershipOf(userId, spaceId))) return;
      socket.to(spaceRoom(spaceId)).emit('chat:typing', { spaceId, userId, typing });
    });

    socket.on('disconnect', stopView);
  });

  return io;
};
