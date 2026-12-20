import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import Session from '../models/session.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { isId } from '../utils/partners';
import { activePlan } from '../utils/plan';
import { sendError, sendSuccess } from '../utils/response';
import { DEVICE_LIMIT, DEVICE_SWAP_LIMIT } from '../utils/session';
import { avatarUrlOf } from '../utils/username';

const SWAP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const escapeRegex = (raw: string) => raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// GET /admin/devices?q&filter=all|locked|swaps
export const adminDevices = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const q = String(req.query.q ?? '').trim();
    const filter = String(req.query.filter ?? 'all');
    const now = new Date();
    const cutoff = new Date(now.getTime() - SWAP_WINDOW_MS);

    // Overall summary counts across the platform
    const [allSwapUsers, activeSessionsCount] = await Promise.all([
      User.find({ deviceSwaps: { $elemMatch: { $gt: cutoff } } })
        .select('deviceSwaps')
        .lean(),
      Session.countDocuments({ revokedAt: { $exists: false }, expiresAt: { $gt: now } }),
    ]);

    let lockedUsers = 0;
    for (const u of allSwapUsers) {
      const recent = (u.deviceSwaps ?? []).filter((d) => new Date(d).getTime() > cutoff.getTime());
      if (recent.length >= DEVICE_SWAP_LIMIT) lockedUsers += 1;
    }

    const userQuery: Record<string, unknown> = {};
    if (q) {
      const re = new RegExp(escapeRegex(q.replace(/^@/, '')), 'i');
      userQuery.$or = [{ email: re }, { firstName: re }, { lastName: re }, { username: re }];
    } else if (filter === 'locked' || filter === 'swaps') {
      userQuery.deviceSwaps = { $elemMatch: { $gt: cutoff } };
    }

    const users = await User.find(userQuery)
      .select('firstName lastName email username avatar role plan planExpiresAt +deviceSwaps createdAt')
      .sort({ updatedAt: -1 })
      .limit(q ? 40 : 120)
      .lean();

    const userIds = users.map((u) => u._id);
    const sessions = await Session.find({
      user: { $in: userIds },
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
    })
      .select('user deviceName lastSeenAt createdAt')
      .sort({ lastSeenAt: -1 })
      .lean();

    const sessionsByUser = new Map<
      string,
      { id: string; deviceName: string; lastSeenAt: string; createdAt: string }[]
    >();
    for (const s of sessions) {
      const uid = String(s.user);
      const list = sessionsByUser.get(uid) ?? [];
      list.push({
        id: String(s._id),
        deviceName: s.deviceName || 'Unknown device',
        lastSeenAt: s.lastSeenAt.toISOString(),
        createdAt: s.createdAt.toISOString(),
      });
      sessionsByUser.set(uid, list);
    }

    let items = users.map((u) => {
      const recent = (u.deviceSwaps ?? [])
        .map((d) => new Date(d))
        .filter((d) => d.getTime() > cutoff.getTime())
        .sort((a, b) => a.getTime() - b.getTime());
      const swapsUsed = recent.length;
      const swapsRemaining = Math.max(0, DEVICE_SWAP_LIMIT - swapsUsed);
      const locked = swapsUsed >= DEVICE_SWAP_LIMIT;
      const nextSwapFreeAt = recent[0] ? new Date(recent[0].getTime() + SWAP_WINDOW_MS).toISOString() : null;
      const devices = sessionsByUser.get(String(u._id)) ?? [];

      return {
        id: String(u._id),
        name: `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email,
        email: u.email,
        username: u.username ?? null,
        avatarUrl: avatarUrlOf(u),
        role: u.role,
        plan: activePlan(u),
        swapsUsed,
        swapLimit: DEVICE_SWAP_LIMIT,
        swapsRemaining,
        locked,
        nextSwapFreeAt,
        deviceLimit: DEVICE_LIMIT,
        devices,
      };
    });

    if (filter === 'locked') {
      items = items.filter((item) => item.locked);
    } else if (filter === 'swaps') {
      items = items.filter((item) => item.swapsUsed > 0);
    }

    // Sort locked users first, then highest swapsUsed, then most active devices
    items.sort((a, b) => {
      if (a.locked !== b.locked) return a.locked ? -1 : 1;
      if (b.swapsUsed !== a.swapsUsed) return b.swapsUsed - a.swapsUsed;
      return b.devices.length - a.devices.length;
    });

    sendSuccess(res, {
      items: items.slice(0, 50),
      summary: {
        lockedUsers,
        usersWithSwaps: allSwapUsers.length,
        activeSessions: activeSessionsCount,
        deviceLimit: DEVICE_LIMIT,
        swapLimit: DEVICE_SWAP_LIMIT,
      },
    });
  } catch (error) {
    next(error);
  }
};

// POST /admin/devices/:userId/reset-swaps
export const adminResetDeviceSwaps = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = String(req.params.userId ?? '');
    if (!isId(userId)) {
      sendError(res, 'User not found', 404);
      return;
    }
    const updated = await User.findByIdAndUpdate(userId, { $set: { deviceSwaps: [] } }, { new: true }).lean();
    if (!updated) {
      sendError(res, 'User not found', 404);
      return;
    }
    sendSuccess(res, { userId, swapsUsed: 0, swapsRemaining: DEVICE_SWAP_LIMIT }, 'Device swap limit reset');
  } catch (error) {
    next(error);
  }
};

// DELETE /admin/devices/:userId/sessions/:sessionId
export const adminRevokeUserDevice = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = String(req.params.userId ?? '');
    const sessionId = String(req.params.sessionId ?? '');
    if (!isId(userId) || !isId(sessionId)) {
      sendError(res, 'Device session not found', 404);
      return;
    }
    const result = await Session.findOneAndUpdate(
      { _id: new Types.ObjectId(sessionId), user: new Types.ObjectId(userId), revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() } }
    );
    if (!result) {
      sendError(res, 'Device session not found', 404);
      return;
    }
    sendSuccess(res, null, 'Device removed');
  } catch (error) {
    next(error);
  }
};

// DELETE /admin/devices/:userId/sessions — clears all active devices AND resets swaps
export const adminClearUserDevices = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = String(req.params.userId ?? '');
    if (!isId(userId)) {
      sendError(res, 'User not found', 404);
      return;
    }
    const exists = await User.exists({ _id: userId });
    if (!exists) {
      sendError(res, 'User not found', 404);
      return;
    }
    await Promise.all([
      Session.updateMany(
        { user: new Types.ObjectId(userId), revokedAt: { $exists: false } },
        { $set: { revokedAt: new Date() } }
      ),
      User.updateOne({ _id: userId }, { $set: { deviceSwaps: [] } }),
    ]);
    sendSuccess(res, null, 'All devices cleared and swap limit reset');
  } catch (error) {
    next(error);
  }
};
