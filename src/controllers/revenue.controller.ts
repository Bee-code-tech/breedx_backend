import { NextFunction, Response } from 'express';
import { PERIOD_MONTHS, BillingPeriod } from '../config/billing';
import Payment, { PAYMENT_STATUSES } from '../models/payment.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { sendSuccess } from '../utils/response';
import { PARTNER_COMMISSION, dayKey, lastDays } from '../utils/partners';

const DAY_MS = 24 * 60 * 60 * 1000;
const round = (value: number) => Math.round(value * 100) / 100;
const monthKey = (date: Date) => date.toISOString().slice(0, 7);

/** When a paid period ends. */
const endOf = (paidAt: Date, period: BillingPeriod) => {
  const end = new Date(paidAt);
  end.setUTCMonth(end.getUTCMonth() + (PERIOD_MONTHS[period] ?? 1));
  return end;
};

type Row = { key: string; total: number; count: number };
const tally = (map: Map<string, Row>, key: string, amount: number) => {
  const row = map.get(key) ?? { key, total: 0, count: 0 };
  row.total += amount;
  row.count += 1;
  map.set(key, row);
};
const rows = (map: Map<string, Row>, limit = 50) =>
  [...map.values()]
    .map((row) => ({ ...row, total: round(row.total) }))
    .sort((a, b) => b.total - a.total)
    .slice(0, limit);

const nameOf = (user?: { firstName?: string; lastName?: string | null } | null) =>
  user ? `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() : '';

// GET /admin/revenue: every money number, per currency (naira and dollars never add up)
export const adminRevenue = async (_req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const now = new Date();
    const nowMs = now.getTime();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const lastMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    // The same point in last month, to compare a month that isn't over yet
    const lastMonthSameDay = new Date(lastMonthStart.getTime() + (nowMs - monthStart.getTime()));
    const yearStart = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    const monthAgo = new Date(nowMs - 30 * DAY_MS);
    const inMonth = new Date(nowMs + 30 * DAY_MS);

    const [paid, checkoutRows] = await Promise.all([
      Payment.find({ status: 'paid' })
        .select('user plan period price discount amount coupon currency region paidAt createdAt')
        .sort({ paidAt: 1 })
        .lean(),
      Payment.aggregate<{ _id: string; count: number }>([
        { $match: { createdAt: { $gte: monthAgo } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    const payerIds = [...new Set(paid.map((payment) => String(payment.user)))];
    const payers = await User.find({ _id: { $in: payerIds } })
      .select('country referredBy')
      .lean();
    const payerOf = new Map(payers.map((user) => [String(user._id), user]));

    const months: string[] = [];
    for (let i = 11; i >= 0; i--) months.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
    const days = lastDays(30);

    type Money = {
      allTime: { total: number; count: number };
      month: { total: number; count: number };
      lastMonth: { total: number; count: number };
      lastMonthToDate: number;
      ytd: number;
      monthly: Map<string, { month: string; new: number; renewal: number; count: number }>;
      daily: Map<string, { date: string; total: number; count: number }>;
      plans: Map<string, Row>;
      periods: Map<string, Row>;
      regions: Map<string, Row>;
      countries: Map<string, Row>;
      coupons: Map<string, Row>;
      discount: number;
      discounted: number;
      commission: number;
      commissionMonth: number;
      payers: Set<string>;
    };
    const byCurrency = new Map<string, Money>();
    const moneyOf = (currency: string) => {
      let money = byCurrency.get(currency);
      if (!money) {
        money = {
          allTime: { total: 0, count: 0 },
          month: { total: 0, count: 0 },
          lastMonth: { total: 0, count: 0 },
          lastMonthToDate: 0,
          ytd: 0,
          monthly: new Map(months.map((month) => [month, { month, new: 0, renewal: 0, count: 0 }])),
          daily: new Map(days.map((date) => [date, { date, total: 0, count: 0 }])),
          plans: new Map(),
          periods: new Map(),
          regions: new Map(),
          countries: new Map(),
          coupons: new Map(),
          discount: 0,
          discounted: 0,
          commission: 0,
          commissionMonth: 0,
          payers: new Set(),
        };
        byCurrency.set(currency, money);
      }
      return money;
    };

    // Each student's payments in order: the first is new money, the rest renewals
    const seen = new Set<string>();
    const latest = new Map<string, (typeof paid)[number]>();
    const history = new Map<string, (typeof paid)[number][]>();
    for (const payment of paid) {
      const at = payment.paidAt ?? payment.createdAt;
      const userId = String(payment.user);
      const money = moneyOf(payment.currency);
      const amount = payment.amount;
      const fresh = !seen.has(userId);
      seen.add(userId);
      // Subscriptions come from plan payments; top-ups are one-off money
      if (payment.kind !== 'topup') {
        latest.set(userId, payment);
        history.set(userId, [...(history.get(userId) ?? []), payment]);
      }
      money.payers.add(userId);

      money.allTime.total += amount;
      money.allTime.count += 1;
      if (at >= monthStart) {
        money.month.total += amount;
        money.month.count += 1;
      } else if (at >= lastMonthStart) {
        money.lastMonth.total += amount;
        money.lastMonth.count += 1;
        if (at < lastMonthSameDay) money.lastMonthToDate += amount;
      }
      if (at >= yearStart) money.ytd += amount;

      const month = money.monthly.get(monthKey(at));
      if (month) {
        if (fresh) month.new += amount;
        else month.renewal += amount;
        month.count += 1;
      }
      const day = money.daily.get(dayKey(at));
      if (day) {
        day.total += amount;
        day.count += 1;
      }

      tally(money.plans, payment.plan ?? 'topup', amount);
      tally(money.periods, payment.period ?? 'topup', amount);
      tally(money.regions, payment.region || 'ng', amount);
      const user = payerOf.get(userId);
      tally(money.countries, (user?.country || '').toUpperCase() || '??', amount);
      if (payment.coupon) tally(money.coupons, payment.coupon, payment.discount ?? 0);
      if (payment.discount) {
        money.discount += payment.discount;
        money.discounted += 1;
      }
      if (user?.referredBy) {
        const cut = amount * PARTNER_COMMISSION;
        money.commission += cut;
        if (at >= monthStart) money.commissionMonth += cut;
      }
    }

    // Subscriptions: what's running now, what ended, what's about to
    type Subs = {
      mrr: number;
      active: number;
      byPlan: Map<string, number>;
      ended: number;
      renewed: number;
      upcoming: number;
      upcomingValue: number;
    };
    const subs = new Map<string, Subs>();
    const subsOf = (currency: string) => {
      let row = subs.get(currency);
      if (!row) {
        row = { mrr: 0, active: 0, byPlan: new Map(), ended: 0, renewed: 0, upcoming: 0, upcomingValue: 0 };
        subs.set(currency, row);
      }
      return row;
    };
    for (const [userId, payment] of latest) {
      // Plan payments only (see above), so plan and period are set
      const plan = payment.plan as string;
      const period = payment.period as BillingPeriod;
      const end = endOf(payment.paidAt ?? payment.createdAt, period);
      if (end.getTime() > nowMs) {
        const row = subsOf(payment.currency);
        row.mrr += payment.amount / (PERIOD_MONTHS[period] ?? 1);
        row.active += 1;
        row.byPlan.set(plan, (row.byPlan.get(plan) ?? 0) + 1);
        if (end <= inMonth) {
          row.upcoming += 1;
          row.upcomingValue += payment.amount;
        }
      }
      // Every period that ended in the last 30 days, and whether they paid again
      const list = history.get(userId) ?? [];
      list.forEach((item, index) => {
        const ended = endOf(item.paidAt ?? item.createdAt, item.period as BillingPeriod);
        if (ended >= monthAgo && ended <= now) {
          const row = subsOf(item.currency);
          row.ended += 1;
          if (index < list.length - 1) row.renewed += 1;
        }
      });
    }

    const currencies = [...byCurrency.keys()].sort((a, b) => (a === 'NGN' ? -1 : b === 'NGN' ? 1 : a.localeCompare(b)));
    const checkout = Object.fromEntries(PAYMENT_STATUSES.map((status) => [status, 0])) as Record<string, number>;
    for (const row of checkoutRows) checkout[row._id] = row.count;

    sendSuccess(res, {
      currencies,
      checkout,
      byCurrency: Object.fromEntries(
        currencies.map((currency) => {
          const money = byCurrency.get(currency)!;
          const sub = subs.get(currency) ?? subsOf(currency);
          return [
            currency,
            {
              allTime: { total: round(money.allTime.total), count: money.allTime.count },
              month: { total: round(money.month.total), count: money.month.count },
              lastMonth: { total: round(money.lastMonth.total), count: money.lastMonth.count },
              lastMonthToDate: round(money.lastMonthToDate),
              ytd: round(money.ytd),
              payers: money.payers.size,
              mrr: round(sub.mrr),
              subscribers: sub.active,
              subscribersByPlan: [...sub.byPlan.entries()].map(([key, count]) => ({ key, count })),
              renewals: {
                ended: sub.ended,
                renewed: sub.renewed,
                upcoming: sub.upcoming,
                upcomingValue: round(sub.upcomingValue),
              },
              monthly: [...money.monthly.values()].map((row) => ({
                ...row,
                new: round(row.new),
                renewal: round(row.renewal),
              })),
              daily: [...money.daily.values()].map((row) => ({ ...row, total: round(row.total) })),
              plans: rows(money.plans),
              periods: rows(money.periods),
              regions: rows(money.regions),
              countries: rows(money.countries, 8),
              discounts: {
                total: round(money.discount),
                count: money.discounted,
                coupons: rows(money.coupons, 6),
              },
              commission: { total: round(money.commission), month: round(money.commissionMonth) },
            },
          ];
        }),
      ),
    });
  } catch (error) {
    next(error);
  }
};

const PAGE_SIZES = [10, 25, 50];

// GET /admin/payments?page&pageSize&status&plan&period&currency&q: every checkout, newest first
export const adminPayments = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const size = PAGE_SIZES.includes(Number(req.query.pageSize)) ? Number(req.query.pageSize) : 25;
    const filter: Record<string, unknown> = {};
    const status = String(req.query.status ?? '');
    if ((PAYMENT_STATUSES as readonly string[]).includes(status)) filter.status = status;
    const plan = String(req.query.plan ?? '');
    if (plan === 'scholar' || plan === 'elite') filter.plan = plan;
    const period = String(req.query.period ?? '');
    if (period in PERIOD_MONTHS) filter.period = period;
    const currency = String(req.query.currency ?? '');
    if (currency === 'NGN' || currency === 'USD') filter.currency = currency;
    if (req.query.coupon === 'yes') filter.coupon = { $ne: null };
    const q = String(req.query.q ?? '').trim();
    if (q) {
      const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const users = await User.find({ $or: [{ firstName: pattern }, { lastName: pattern }, { email: pattern }] })
        .select('_id')
        .limit(500)
        .lean();
      filter.user = { $in: users.map((user) => user._id) };
    }

    // Counts per status for the tabs: everything but the status filter itself
    const { status: _status, ...rest } = filter;
    const [items, total, statusRows] = await Promise.all([
      Payment.find(filter)
        .select('user plan period price discount amount coupon currency region status paidAt createdAt')
        .sort({ createdAt: -1 })
        .skip((page - 1) * size)
        .limit(size)
        .populate<{ user: { _id: unknown; firstName: string; lastName?: string; email: string; avatar?: string; country?: string } | null }>(
          'user',
          'firstName lastName email avatar country',
        )
        .lean(),
      Payment.countDocuments(filter),
      Payment.aggregate<{ _id: string; count: number }>([{ $match: rest }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);
    const counts = Object.fromEntries(PAYMENT_STATUSES.map((key) => [key, 0])) as Record<string, number>;
    for (const row of statusRows) counts[row._id] = row.count;

    sendSuccess(res, {
      items: items.map((payment) => ({
        id: String(payment._id),
        user: payment.user
          ? {
              id: String(payment.user._id),
              name: nameOf(payment.user),
              email: payment.user.email,
              avatarUrl: payment.user.avatar ?? null,
              country: payment.user.country ?? '',
            }
          : null,
        plan: payment.plan,
        period: payment.period,
        price: payment.price,
        discount: payment.discount ?? 0,
        amount: payment.amount,
        coupon: payment.coupon,
        currency: payment.currency,
        region: payment.region,
        status: payment.status,
        paidAt: payment.paidAt,
        createdAt: payment.createdAt,
      })),
      total,
      page,
      pageSize: size,
      counts: { all: Object.values(counts).reduce((sum, count) => sum + count, 0), ...counts },
    });
  } catch (error) {
    next(error);
  }
};
