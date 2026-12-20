import { BILLING_PERIODS, BillingPeriod, PaidPlan } from '../config/billing';
import Coupon, { COUPON_PLANS, ICoupon } from '../models/coupon.model';
import Payment from '../models/payment.model';

export const COUPON_CODE_RE = /^[A-Z0-9_-]{3,24}$/;

const PLAN_LABELS: Record<PaidPlan, string> = {
  scholar: 'Scholar',
  elite: 'Elite',
};

const PERIOD_LABELS: Record<BillingPeriod, string> = {
  monthly: 'Monthly',
  semester: 'Semester',
  session: 'Session',
};

export const normalizeCouponCode = (raw: unknown): string =>
  typeof raw === 'string' ? raw.trim().toUpperCase() : '';

export const isValidCouponCode = (code: string): boolean => COUPON_CODE_RE.test(code);

export const normalizePlans = (plans: unknown): PaidPlan[] | null => {
  if (!Array.isArray(plans)) return null;
  const unique: PaidPlan[] = [];
  for (const item of plans) {
    if (item !== 'scholar' && item !== 'elite') return null;
    if (!unique.includes(item)) unique.push(item);
  }
  return unique.length === COUPON_PLANS.length ? [] : unique;
};

export const normalizePeriods = (periods: unknown): BillingPeriod[] | null => {
  if (!Array.isArray(periods)) return null;
  const unique: BillingPeriod[] = [];
  for (const item of periods) {
    if (!(BILLING_PERIODS as readonly string[]).includes(String(item))) return null;
    const period = item as BillingPeriod;
    if (!unique.includes(period)) unique.push(period);
  }
  return unique.length === BILLING_PERIODS.length ? [] : unique;
};

const joinLabels = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

export type CouponValidationResult =
  | { ok: true; coupon: ICoupon }
  | { ok: false; status: number; code: string; message: string };

/**
 * Validates a coupon code against all eligibility rules for a user's checkout:
 * active flag, schedule window, plan/period scope, new-subscribers-only, and
 * global + per-user redemption limits.
 */
export const validateCoupon = async (
  rawCode: unknown,
  context: { userId: string; plan: PaidPlan; period: BillingPeriod }
): Promise<CouponValidationResult> => {
  const code = normalizeCouponCode(rawCode);
  if (!code) {
    return { ok: false, status: 404, code: 'COUPON_INVALID', message: "That code isn't valid" };
  }

  const coupon = await Coupon.findOne({ code });
  if (!coupon) {
    return { ok: false, status: 404, code: 'COUPON_INVALID', message: "That code isn't valid" };
  }

  const nowMs = Date.now();
  if (!coupon.active) {
    return { ok: false, status: 400, code: 'COUPON_INACTIVE', message: 'This coupon is no longer active' };
  }
  if (coupon.startsAt && coupon.startsAt.getTime() > nowMs) {
    return { ok: false, status: 400, code: 'COUPON_NOT_STARTED', message: "This coupon isn't active yet" };
  }
  if (coupon.expiresAt && coupon.expiresAt.getTime() <= nowMs) {
    return { ok: false, status: 400, code: 'COUPON_EXPIRED', message: 'This coupon has expired' };
  }
  if (coupon.plans.length > 0 && !coupon.plans.includes(context.plan)) {
    const names = joinLabels(coupon.plans.map((p) => PLAN_LABELS[p]));
    return {
      ok: false,
      status: 400,
      code: 'COUPON_PLAN_MISMATCH',
      message: `This coupon only applies to ${names} plans`,
    };
  }
  if (coupon.periods.length > 0 && !coupon.periods.includes(context.period)) {
    const names = joinLabels(coupon.periods.map((p) => PERIOD_LABELS[p]));
    return {
      ok: false,
      status: 400,
      code: 'COUPON_PERIOD_MISMATCH',
      message: `This coupon only applies to ${names} billing`,
    };
  }

  const [hasPaidBefore, totalRedemptions, userRedemptions] = await Promise.all([
    coupon.newSubscribersOnly
      ? Payment.exists({ user: context.userId, kind: { $ne: 'topup' }, status: 'paid' })
      : Promise.resolve(null),
    coupon.maxRedemptions !== null
      ? Payment.countDocuments({ coupon: coupon.code, status: 'paid' })
      : Promise.resolve(0),
    coupon.perUserLimit !== null
      ? Payment.countDocuments({ coupon: coupon.code, user: context.userId, status: 'paid' })
      : Promise.resolve(0),
  ]);

  if (coupon.newSubscribersOnly && hasPaidBefore) {
    return {
      ok: false,
      status: 400,
      code: 'COUPON_NEW_SUBSCRIBERS_ONLY',
      message: 'This coupon is only for first-time subscribers',
    };
  }
  if (coupon.maxRedemptions !== null && totalRedemptions >= coupon.maxRedemptions) {
    return {
      ok: false,
      status: 400,
      code: 'COUPON_EXHAUSTED',
      message: 'This coupon has reached its redemption limit',
    };
  }
  if (coupon.perUserLimit !== null && userRedemptions >= coupon.perUserLimit) {
    return {
      ok: false,
      status: 400,
      code: 'COUPON_USER_LIMIT',
      message:
        coupon.perUserLimit === 1
          ? "You've already used this coupon"
          : "You've reached the usage limit for this coupon",
    };
  }

  return { ok: true, coupon };
};
