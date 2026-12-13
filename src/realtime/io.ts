import type { Server } from 'socket.io';

// The Socket.IO server, set once at startup. Code that only emits imports this
// instead of the server setup, so there are no import cycles.
let io: Server | null = null;

export const setIo = (server: Server) => {
  io = server;
};

export const getIo = () => io;

export const spaceRoom = (spaceId: string) => `space:${spaceId}`;
export const userRoom = (userId: string) => `user:${userId}`;

/** Sends to everyone in a space who's online. Does nothing before startup. */
export const emitToSpace = (spaceId: string, event: string, data: unknown) => {
  io?.to(spaceRoom(spaceId)).emit(event, data);
};

// Events that come in bursts (new messages, receipts) are gathered for a moment
// and sent as one array: under load that's far fewer network writes per phone
const BATCH_MS = 25;
const batches = new Map<string, { items: unknown[]; timer: NodeJS.Timeout }>();

/** Sends `item` to a space inside an array event, together with others from the next few ms. */
export const emitBatched = (spaceId: string, event: string, item: unknown) => {
  const key = `${spaceId}|${event}`;
  const batch = batches.get(key);
  if (batch) {
    batch.items.push(item);
    return;
  }
  const timer = setTimeout(() => {
    const ready = batches.get(key);
    batches.delete(key);
    if (ready) emitToSpace(spaceId, event, ready.items);
  }, BATCH_MS);
  batches.set(key, { items: [item], timer });
};

// Who has each space's chat open right now, so they don't also get a push
const viewing = new Map<string, Map<string, number>>();

export const startViewing = (spaceId: string, userId: string) => {
  const people = viewing.get(spaceId) ?? new Map<string, number>();
  people.set(userId, (people.get(userId) ?? 0) + 1);
  viewing.set(spaceId, people);
};

export const stopViewing = (spaceId: string, userId: string) => {
  const people = viewing.get(spaceId);
  if (!people) return;
  const count = (people.get(userId) ?? 0) - 1;
  if (count > 0) people.set(userId, count);
  else people.delete(userId);
  if (!people.size) viewing.delete(spaceId);
};

export const isViewing = (spaceId: string, userId: string) => Boolean(viewing.get(spaceId)?.get(userId));

/** Puts someone's open connections into (or out of) a space's room after they join or leave. */
export const joinSpaceRoom = (userId: string, spaceId: string) => {
  io?.in(userRoom(userId)).socketsJoin(spaceRoom(spaceId));
};

export const leaveSpaceRoom = (userId: string, spaceId: string) => {
  io?.in(userRoom(userId)).socketsLeave(spaceRoom(spaceId));
};

export const closeSpaceRoom = (spaceId: string) => {
  io?.in(spaceRoom(spaceId)).socketsLeave(spaceRoom(spaceId));
};

/** True if the person has the app open somewhere. */
export const isOnline = async (userId: string) => {
  if (!io) return false;
  const sockets = await io.in(userRoom(userId)).fetchSockets();
  return sockets.length > 0;
};
