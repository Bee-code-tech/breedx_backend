import { NextFunction, Request, Response, Router } from 'express';
import { protect } from '../middleware/auth';
import Session from '../models/session.model';
import { AuthRequest } from '../types/auth';
import { recapFor, setRecapVisibility } from '../utils/brainstorm';
import { ChatError } from '../utils/chat';
import { sendError, sendSuccess } from '../utils/response';
import { verifyToken } from '../utils/token';

const router = Router();

/** Who's asking, if they're signed in; recap links also open without an account. */
const viewerOf = async (req: Request): Promise<string | null> => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  const payload = verifyToken(header.split(' ')[1], 'access');
  if (!payload?.sid) return null;
  const live = await Session.exists({ _id: payload.sid, revokedAt: { $exists: false }, expiresAt: { $gt: new Date() } });
  return live ? payload.id : null;
};

const fail = (res: Response, next: NextFunction, error: unknown) => {
  if (error instanceof ChatError) {
    const space = (error as ChatError & { space?: unknown }).space;
    return sendError(res, error.message, error.status, { code: error.code, ...(space ? { data: { space } } : {}) });
  }
  next(error);
};

// GET /api/v1/brainstorms/:code — a recap page
router.get('/:code', async (req: Request, res: Response, next: NextFunction) => {
  try {
    sendSuccess(res, await recapFor(req.params.code, await viewerOf(req)));
  } catch (error) {
    fail(res, next, error);
  }
});

// PATCH /api/v1/brainstorms/:code { visibility: 'public' | 'members' }
router.patch('/:code', protect, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    sendSuccess(res, await setRecapVisibility(req.params.code, req.user!.id, req.body?.visibility));
  } catch (error) {
    fail(res, next, error);
  }
});

export default router;
