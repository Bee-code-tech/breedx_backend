import { NextFunction, Response } from 'express';
import Coupon, { ICoupon } from '../models/coupon.model';
import Payment from '../models/payment.model';
import { AuthRequest } from '../types/auth';
import {
  isValidCouponCode,
  normalizeCouponCode,
  normalizePeriods,
  normalizePlans,
} from '../utils/coupons';
import { isId } from '../utils/partners';
import { sendError, sendSuccess } from '../utils/response';

type RevenueRow = { currency: string; total: number; count: number };
type CouponStats = {
  redemptions: number;
  revenue: RevenueRow[];
  discountGiven: RevenueRow[];
};

const round = (value: number) => Math.round(value * 100) / 100;

const sortRows = (rows: RevenueRow[]) =>
  [...rows]
    .map((row) => ({ ...row, total: round(row.total) }))
    .sort((a, b) => (a.currency === 'NGN' ? -1 : b.currency === 'NGN' ? 1 : b.total - a.total));

const EMPTY_STATS: CouponStats = { redemptions: 0, revenue: [], discountGiven: [] };

const statsForCodes = async (codes: string[]): Promise<Map<string, CouponStats>> => {
  const map = new Map<string, CouponStats>();
  if (codes.length === 0) return map;

  const rows = await Payment.aggregate<{
    _id: { coupon: string; currency: string };
    count: number;
    revenue: number;
    discount: number;
  }>([
    { $match: { status: 'paid', coupon: { $in: codes } } },
    {
      $group: {
        _id: { coupon: '$coupon', currency: '$currency' },
        count: { $sum: 1 },
        revenue: { $sum: '$amount' },
        discount: { $sum: '$discount' },
      },
    },
  ]);

  for (const row of rows) {
    const code = row._id.coupon;
    const currency = row._id.currency || 'NGN';
    const entry = map.get(code) ?? { redemptions: 0, revenue: [], discountGiven: [] };
    entry.redemptions += row.count;
    entry.revenue.push({ currency, total: row.revenue, count: row.count });
    entry.discountGiven.push({ currency, total: row.discount, count: row.count });
    map.set(code, entry);
  }

  for (const entry of map.values()) {
    entry.revenue = sortRows(entry.revenue);
    entry.discountGiven = sortRows(entry.discountGiven);
  }
  return map;
};

const mergeRows = (lists: RevenueRow[][]): RevenueRow[] => {
  const byCurrency = new Map<string, RevenueRow>();
  for (const list of lists) {
    for (const row of list) {
      const existing = byCurrency.get(row.currency);
      if (existing) {
        existing.total += row.total;
        existing.count += row.count;
      } else {
        byCurrency.set(row.currency, { ...row });
      }
    }
  }
  return sortRows([...byCurrency.values()]);
};

const isCurrentlyActive = (coupon: Pick<ICoupon, 'active' | 'startsAt' | 'expiresAt' | 'maxRedemptions'>, redemptions: number, nowMs: number) => {
  if (!coupon.active) return false;
  if (coupon.expiresAt && coupon.expiresAt.getTime() <= nowMs) return false;
  if (coupon.maxRedemptions !== null && redemptions >= coupon.maxRedemptions) return false;
  if (coupon.startsAt && coupon.startsAt.getTime() > nowMs) return false;
  return true;
};

const toAdminCoupon = (coupon: ICoupon, stats: CouponStats = EMPTY_STATS) => ({
  id: String(coupon._id),
  code: coupon.code,
  label: coupon.label,
  percent: coupon.percent,
  plans: coupon.plans ?? [],
  periods: coupon.periods ?? [],
  maxRedemptions: coupon.maxRedemptions ?? null,
  perUserLimit: coupon.perUserLimit ?? null,
  newSubscribersOnly: Boolean(coupon.newSubscribersOnly),
  active: Boolean(coupon.active),
  startsAt: coupon.startsAt ? coupon.startsAt.toISOString() : null,
  expiresAt: coupon.expiresAt ? coupon.expiresAt.toISOString() : null,
  redemptions: stats.redemptions,
  revenue: stats.revenue,
  discountGiven: stats.discountGiven,
  createdAt: coupon.createdAt.toISOString(),
});

const parseOptionalLimit = (raw: unknown): { ok: true; value: number | null } | { ok: false } => {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) return { ok: false };
  return { ok: true, value: num };
};

const parseOptionalDate = (raw: unknown): { ok: true; value: Date | null } | { ok: false } => {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return { ok: false };
  return { ok: true, value: date };
};

// GET /admin/coupons
export const adminCoupons = async (_req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 });
    const statsByCode = await statsForCodes(coupons.map((c) => c.code));
    const nowMs = Date.now();

    let active = 0;
    let redemptions = 0;
    const items = coupons.map((coupon) => {
      const stats = statsByCode.get(coupon.code) ?? EMPTY_STATS;
      if (isCurrentlyActive(coupon, stats.redemptions, nowMs)) active += 1;
      redemptions += stats.redemptions;
      return toAdminCoupon(coupon, stats);
    });

    const summary = {
      active,
      redemptions,
      revenue: mergeRows(items.map((item) => item.revenue)),
      discountGiven: mergeRows(items.map((item) => item.discountGiven)),
    };

    sendSuccess(res, { items, summary });
  } catch (error) {
    next(error);
  }
};

// POST /admin/coupons
export const adminCreateCoupon = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const body = req.body ?? {};
    const code = normalizeCouponCode(body.code);
    if (!isValidCouponCode(code)) {
      sendError(res, 'Code must be 3–24 characters using letters, numbers, hyphens, or underscores', 400);
      return;
    }

    const percent = Math.round(Number(body.percent));
    if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
      sendError(res, 'Discount percent must be between 1 and 100', 400);
      return;
    }

    const plans = body.plans === undefined ? [] : normalizePlans(body.plans);
    if (plans === null) {
      sendError(res, 'Invalid plans list', 400);
      return;
    }

    const periods = body.periods === undefined ? [] : normalizePeriods(body.periods);
    if (periods === null) {
      sendError(res, 'Invalid billing periods list', 400);
      return;
    }

    const maxRedemptions = parseOptionalLimit(body.maxRedemptions);
    if (!maxRedemptions.ok) {
      sendError(res, 'Max redemptions must be a positive whole number or null', 400);
      return;
    }

    const perUserLimit = parseOptionalLimit(body.perUserLimit);
    if (!perUserLimit.ok) {
      sendError(res, 'Per-user limit must be a positive whole number or null', 400);
      return;
    }

    const startsAt = parseOptionalDate(body.startsAt);
    if (!startsAt.ok) {
      sendError(res, 'Invalid start date', 400);
      return;
    }

    const expiresAt = parseOptionalDate(body.expiresAt);
    if (!expiresAt.ok) {
      sendError(res, 'Invalid expiry date', 400);
      return;
    }

    if (startsAt.value && expiresAt.value && expiresAt.value.getTime() <= startsAt.value.getTime()) {
      sendError(res, 'Expiry date must be after start date', 400);
      return;
    }

    const existing = await Coupon.exists({ code });
    if (existing) {
      sendError(res, 'A coupon with that code already exists', 409, { code: 'COUPON_EXISTS' });
      return;
    }

    const rawLabel = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '';
    const coupon = await Coupon.create({
      code,
      label: rawLabel || `${percent}% off`,
      percent,
      plans,
      periods,
      maxRedemptions: maxRedemptions.value,
      perUserLimit: perUserLimit.value,
      newSubscribersOnly: Boolean(body.newSubscribersOnly),
      active: body.active === undefined ? true : Boolean(body.active),
      startsAt: startsAt.value,
      expiresAt: expiresAt.value,
      createdBy: req.user?.id ?? null,
    });

    const stats = (await statsForCodes([coupon.code])).get(coupon.code) ?? EMPTY_STATS;
    sendSuccess(res, { coupon: toAdminCoupon(coupon, stats) }, 'Coupon created', 201);
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      sendError(res, 'A coupon with that code already exists', 409, { code: 'COUPON_EXISTS' });
      return;
    }
    next(error);
  }
};

// PATCH /admin/coupons/:id
export const adminUpdateCoupon = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Coupon not found', 404);
      return;
    }

    const coupon = await Coupon.findById(id);
    if (!coupon) {
      sendError(res, 'Coupon not found', 404);
      return;
    }

    const body = req.body ?? {};

    if (body.code !== undefined) {
      const nextCode = normalizeCouponCode(body.code);
      if (!isValidCouponCode(nextCode)) {
        sendError(res, 'Code must be 3–24 characters using letters, numbers, hyphens, or underscores', 400);
        return;
      }
      if (nextCode !== coupon.code) {
        const clash = await Coupon.exists({ code: nextCode, _id: { $ne: coupon._id } });
        if (clash) {
          sendError(res, 'A coupon with that code already exists', 409, { code: 'COUPON_EXISTS' });
          return;
        }
        coupon.code = nextCode;
      }
    }

    if (body.percent !== undefined) {
      const percent = Math.round(Number(body.percent));
      if (!Number.isFinite(percent) || percent < 1 || percent > 100) {
        sendError(res, 'Discount percent must be between 1 and 100', 400);
        return;
      }
      coupon.percent = percent;
    }

    if (body.label !== undefined) {
      const rawLabel = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : '';
      coupon.label = rawLabel || `${coupon.percent}% off`;
    }

    if (body.plans !== undefined) {
      const plans = normalizePlans(body.plans);
      if (plans === null) {
        sendError(res, 'Invalid plans list', 400);
        return;
      }
      coupon.plans = plans;
    }

    if (body.periods !== undefined) {
      const periods = normalizePeriods(body.periods);
      if (periods === null) {
        sendError(res, 'Invalid billing periods list', 400);
        return;
      }
      coupon.periods = periods;
    }

    if (body.maxRedemptions !== undefined) {
      const parsed = parseOptionalLimit(body.maxRedemptions);
      if (!parsed.ok) {
        sendError(res, 'Max redemptions must be a positive whole number or null', 400);
        return;
      }
      coupon.maxRedemptions = parsed.value;
    }

    if (body.perUserLimit !== undefined) {
      const parsed = parseOptionalLimit(body.perUserLimit);
      if (!parsed.ok) {
        sendError(res, 'Per-user limit must be a positive whole number or null', 400);
        return;
      }
      coupon.perUserLimit = parsed.value;
    }

    if (body.newSubscribersOnly !== undefined) {
      coupon.newSubscribersOnly = Boolean(body.newSubscribersOnly);
    }

    if (body.active !== undefined) {
      coupon.active = Boolean(body.active);
    }

    if (body.startsAt !== undefined) {
      const parsed = parseOptionalDate(body.startsAt);
      if (!parsed.ok) {
        sendError(res, 'Invalid start date', 400);
        return;
      }
      coupon.startsAt = parsed.value;
    }

    if (body.expiresAt !== undefined) {
      const parsed = parseOptionalDate(body.expiresAt);
      if (!parsed.ok) {
        sendError(res, 'Invalid expiry date', 400);
        return;
      }
      coupon.expiresAt = parsed.value;
    }

    if (coupon.startsAt && coupon.expiresAt && coupon.expiresAt.getTime() <= coupon.startsAt.getTime()) {
      sendError(res, 'Expiry date must be after start date', 400);
      return;
    }

    await coupon.save();
    const stats = (await statsForCodes([coupon.code])).get(coupon.code) ?? EMPTY_STATS;
    sendSuccess(res, { coupon: toAdminCoupon(coupon, stats) });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      sendError(res, 'A coupon with that code already exists', 409, { code: 'COUPON_EXISTS' });
      return;
    }
    next(error);
  }
};

// DELETE /admin/coupons/:id
export const adminDeleteCoupon = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Coupon not found', 404);
      return;
    }

    const deleted = await Coupon.findByIdAndDelete(id);
    if (!deleted) {
      sendError(res, 'Coupon not found', 404);
      return;
    }

    sendSuccess(res, null);
  } catch (error) {
    next(error);
  }
};
