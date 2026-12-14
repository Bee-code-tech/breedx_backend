import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import env from '../config/env';
import { SPEECH_PRICES, costOf } from '../config/aiPrices';
import { AI_MODELS, isModelId } from '../config/models';
import { PLAN_LIMITS } from '../config/plans';
import AiUsage from '../models/aiUsage.model';
import { SpeechDay, SpeechMonth } from '../models/speechUsage.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { activePlan } from '../utils/plan';
import { sendSuccess } from '../utils/response';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TIMEZONE = 'Africa/Lagos';
const RANGES = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS, '90d': 90 * DAY_MS } as const;
type Range = keyof typeof RANGES;

const round = (value: number, places = 4) => Math.round(value * 10 ** places) / 10 ** places;

type Tokens = { requests: number; input: number; output: number; energy: number; cost: number };
const empty = (): Tokens => ({ requests: 0, input: 0, output: 0, energy: 0, cost: 0 });
const add = (into: Tokens, row: { count: number; input: number; output: number; energy: number }, engine: string) => {
  into.requests += row.count;
  into.input += row.input;
  into.output += row.output;
  into.energy += row.energy;
  into.cost += costOf(engine, row.input, row.output);
};
const out = (row: Tokens) => ({ ...row, cost: round(row.cost) });

type Group<K> = { _id: K & { engine: string }; count: number; input: number; output: number; energy: number };
const sums = { count: { $sum: 1 }, input: { $sum: '$inputTokens' }, output: { $sum: '$outputTokens' }, energy: { $sum: '$energy' } };

/** Totals for a window, cost worked out per engine. */
const totalsFor = async (from: Date, to: Date) => {
  const [rows, users] = await Promise.all([
    AiUsage.aggregate<Group<object>>([
      { $match: { createdAt: { $gte: from, $lt: to } } },
      { $group: { _id: { engine: '$engine' }, ...sums } },
    ]),
    AiUsage.distinct('user', { createdAt: { $gte: from, $lt: to } }),
  ]);
  const total = empty();
  for (const row of rows) add(total, row, row._id.engine);
  return { ...out(total), users: users.length };
};

/**
 * Everything AI has cost since the first request: text models from the usage
 * log, voice from the monthly character counts (at list price, before Google's
 * free tier). Doesn't follow the page's time range.
 */
const allTimeSpend = async (now: Date) => {
  const [byMonth, byFeature, first, voiceMonths] = await Promise.all([
    AiUsage.aggregate<Group<{ month: string }>>([
      { $group: { _id: { month: { $dateToString: { date: '$createdAt', format: '%Y-%m' } }, engine: '$engine' }, ...sums } },
    ]),
    AiUsage.aggregate<Group<{ feature: string }>>([{ $group: { _id: { feature: '$feature', engine: '$engine' }, ...sums } }]),
    AiUsage.findOne().sort({ createdAt: 1 }).select('createdAt').lean(),
    SpeechMonth.find().lean(),
  ]);

  const text = empty();
  const engines = new Map<string, Tokens>();
  const months = new Map<string, { month: string; text: number; voice: number; requests: number }>();
  const monthOf = (month: string) => {
    let row = months.get(month);
    if (!row) {
      row = { month, text: 0, voice: 0, requests: 0 };
      months.set(month, row);
    }
    return row;
  };
  for (const row of byMonth) {
    add(text, row, row._id.engine);
    const engine = engines.get(row._id.engine) ?? empty();
    add(engine, row, row._id.engine);
    engines.set(row._id.engine, engine);
    const month = monthOf(row._id.month);
    month.text += costOf(row._id.engine, row.input, row.output);
    month.requests += row.count;
  }
  const features = new Map<string, Tokens>();
  for (const row of byFeature) {
    const item = features.get(row._id.feature) ?? empty();
    add(item, row, row._id.engine);
    features.set(row._id.feature, item);
  }

  let voice = 0;
  let voiceChars = 0;
  for (const row of voiceMonths) {
    const cost = ((row.hd ?? 0) * SPEECH_PRICES.hd + (row.wavenet ?? 0) * SPEECH_PRICES.wavenet) / 1_000_000;
    voice += cost;
    voiceChars += (row.hd ?? 0) + (row.wavenet ?? 0);
    monthOf(row.month).voice += cost;
  }

  // This month so far, and where it lands at today's pace
  const thisMonth = now.toISOString().slice(0, 7);
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const current = months.get(thisMonth);
  const currentTotal = current ? current.text + current.voice : 0;
  const elapsed = Math.max(1, (now.getTime() - monthStart) / DAY_MS);
  const previous = months.get(lastMonth);
  const since = first?.createdAt ?? null;
  const days = since ? Math.max(1, (now.getTime() - since.getTime()) / DAY_MS) : 1;
  const total = text.cost + voice;

  return {
    since,
    total: round(total, 2),
    text: round(text.cost, 2),
    voice: round(voice, 2),
    voiceChars,
    requests: text.requests,
    input: text.input,
    output: text.output,
    perDay: round(total / days, 2),
    thisMonth: round(currentTotal, 2),
    projected: round((currentTotal / elapsed) * ((monthEnd - monthStart) / DAY_MS), 2),
    lastMonth: round(previous ? previous.text + previous.voice : 0, 2),
    months: [...months.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((row) => ({ ...row, text: round(row.text, 2), voice: round(row.voice, 2) })),
    engines: [...engines.entries()]
      .map(([key, item]) => ({ key, ...out(item) }))
      .sort((a, b) => b.cost - a.cost),
    features: [...features.entries()]
      .map(([key, item]) => ({ key, ...out(item) }))
      .sort((a, b) => b.cost - a.cost),
  };
};

// GET /admin/ai?range=24h|7d|30d|90d: what AI costs us, who uses it, and when
export const adminAi = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const range: Range = (String(req.query.range) in RANGES ? String(req.query.range) : '7d') as Range;
    const span = RANGES[range];
    const now = new Date();
    const from = new Date(now.getTime() - span);
    const before = new Date(from.getTime() - span);
    const hourly = range === '24h';
    const bucket = hourly
      ? { $dateToString: { date: '$createdAt', format: '%Y-%m-%dT%H:00', timezone: TIMEZONE } }
      : { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: TIMEZONE } };
    const match = { $match: { createdAt: { $gte: from, $lte: now } } };

    const [spend, current, previous, facets, students] = await Promise.all([
      allTimeSpend(now),
      totalsFor(from, now),
      totalsFor(before, from),
      AiUsage.aggregate<{
        features: Group<{ feature: string }>[];
        featureUsers: { _id: string; users: number }[];
        models: Group<{ model: string | null }>[];
        engines: Group<object>[];
        series: Group<{ at: string }>[];
        heat: { _id: { day: number; hour: number }; count: number }[];
        users: Group<{ user: Types.ObjectId }>[];
        biggest: {
          _id: Types.ObjectId;
          user: Types.ObjectId;
          feature: string;
          aiModel: string | null;
          engine: string;
          inputTokens: number;
          outputTokens: number;
          energy: number;
          createdAt: Date;
        }[];
      }>([
        match,
        {
          $facet: {
            features: [{ $group: { _id: { feature: '$feature', engine: '$engine' }, ...sums } }],
            featureUsers: [
              { $group: { _id: { feature: '$feature', user: '$user' } } },
              { $group: { _id: '$_id.feature', users: { $sum: 1 } } },
            ],
            models: [{ $group: { _id: { model: '$aiModel', engine: '$engine' }, ...sums } }],
            engines: [{ $group: { _id: { engine: '$engine' }, ...sums } }],
            series: [{ $group: { _id: { at: bucket, engine: '$engine' }, ...sums } }],
            heat: [
              {
                $group: {
                  _id: {
                    day: { $dayOfWeek: { date: '$createdAt', timezone: TIMEZONE } },
                    hour: { $hour: { date: '$createdAt', timezone: TIMEZONE } },
                  },
                  count: { $sum: 1 },
                },
              },
            ],
            users: [{ $group: { _id: { user: '$user', engine: '$engine' }, ...sums } }],
            biggest: [
              { $addFields: { tokens: { $add: ['$inputTokens', '$outputTokens'] } } },
              { $sort: { tokens: -1 } },
              { $limit: 40 },
            ],
          },
        },
      ]).then((rows) => rows[0]),
      User.countDocuments(),
    ]);

    // ── Features ──
    const featureUsers = new Map(facets.featureUsers.map((row) => [row._id, row.users]));
    const features = new Map<string, Tokens>();
    for (const row of facets.features) {
      const item = features.get(row._id.feature) ?? empty();
      add(item, row, row._id.engine);
      features.set(row._id.feature, item);
    }

    // ── BreedX models (null = background work the student doesn't pay for) ──
    const models = new Map<string, Tokens & { engines: Set<string> }>();
    for (const row of facets.models) {
      const key = row._id.model ?? 'background';
      const item = models.get(key) ?? { ...empty(), engines: new Set<string>() };
      add(item, row, row._id.engine);
      item.engines.add(row._id.engine);
      models.set(key, item);
    }

    // ── Over time ──
    const buckets: string[] = [];
    const fmt = (date: Date) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hour12: false,
      })
        .formatToParts(date)
        .reduce<Record<string, string>>((parts, part) => ({ ...parts, [part.type]: part.value }), {});
    const steps = hourly ? 24 : span / DAY_MS;
    for (let i = steps - 1; i >= 0; i--) {
      const parts = fmt(new Date(now.getTime() - i * (hourly ? HOUR_MS : DAY_MS)));
      const day = `${parts.year}-${parts.month}-${parts.day}`;
      buckets.push(hourly ? `${day}T${parts.hour === '24' ? '00' : parts.hour}:00` : day);
    }
    const series = new Map(buckets.map((at) => [at, { at, ...empty() }]));
    for (const row of facets.series) {
      const item = series.get(row._id.at);
      if (item) add(item, row, row._id.engine);
    }

    // ── Students ──
    const perUser = new Map<string, Tokens>();
    for (const row of facets.users) {
      const id = String(row._id.user);
      const item = perUser.get(id) ?? empty();
      add(item, row, row._id.engine);
      perUser.set(id, item);
    }
    const userIds = [...perUser.keys()];
    const people = await User.find({ _id: { $in: userIds } })
      .select('firstName lastName email avatar country plan planExpiresAt aiTanks aiReserve')
      .lean();
    const personOf = new Map(people.map((person) => [String(person._id), person]));

    // Cost and use per plan, so we can see what a free student costs us
    const plans = new Map<string, Tokens & { users: number }>();
    let empties = 0;
    let low = 0;
    for (const [id, usage] of perUser) {
      const person = personOf.get(id);
      const plan = person ? activePlan(person) : 'free';
      const item = plans.get(plan) ?? { ...empty(), users: 0 };
      item.requests += usage.requests;
      item.input += usage.input;
      item.output += usage.output;
      item.energy += usage.energy;
      item.cost += usage.cost;
      item.users += 1;
      plans.set(plan, item);
      // Energy right now: the last balance plus what has refilled since
      // Counted on the everyday model's tank, which every plan has
      const saved = (person?.aiTanks as Record<string, { level: number; at: Date }> | undefined)?.vega;
      const allowance = PLAN_LIMITS[plan].ai.vega;
      if (person && saved && allowance) {
        const { tank, refillPerDay } = allowance;
        const level = Math.min(tank, saved.level + ((now.getTime() - new Date(saved.at).getTime()) / DAY_MS) * refillPerDay);
        if (level <= 0 && !(person.aiReserve ?? 0)) empties += 1;
        else if (level <= tank * 0.1) low += 1;
      }
    }

    const ranked = [...perUser.entries()].sort((a, b) => b[1].cost - a[1].cost);
    const topShare = (share: number) => {
      const count = Math.max(1, Math.ceil(ranked.length * share));
      const spent = ranked.slice(0, count).reduce((sum, [, usage]) => sum + usage.cost, 0);
      return { users: count, share: current.cost ? spent / current.cost : 0 };
    };
    const personOut = (id: string) => {
      const person = personOf.get(id);
      return person
        ? {
            id,
            name: `${person.firstName} ${person.lastName ?? ''}`.trim(),
            email: person.email,
            avatarUrl: person.avatar ?? null,
            country: person.country ?? '',
            plan: activePlan(person),
          }
        : { id, name: '', email: '', avatarUrl: null, country: '', plan: 'free' };
    };

    // ── Biggest single requests ──
    const biggest = facets.biggest
      .map((row) => ({ ...row, cost: costOf(row.engine, row.inputTokens, row.outputTokens) }))
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 10);
    const missing = biggest.map((row) => String(row.user)).filter((id) => !personOf.has(id));
    if (missing.length) {
      const more = await User.find({ _id: { $in: missing } })
        .select('firstName lastName email avatar country plan planExpiresAt aiEnergy aiEnergyAt aiReserve')
        .lean();
      for (const person of more) personOf.set(String(person._id), person);
    }

    // ── Free daily limits hit today (Lyra on the free plan) ──
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const limited = await AiUsage.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { aiModel: 'lyra', energy: { $gt: 0 }, createdAt: { $gte: today } } },
      { $group: { _id: '$user', count: { $sum: 1 } } },
      { $match: { count: { $gte: AI_MODELS.lyra.access.free?.daily ?? 5 } } },
    ]);
    const limitedUsers = limited.length
      ? await User.find({ _id: { $in: limited.map((row) => row._id) } })
          .select('plan planExpiresAt')
          .lean()
      : [];
    const lyraLimitHits = limitedUsers.filter((user) => activePlan(user) === 'free').length;

    // ── Voice ──
    const month = now.toISOString().slice(0, 7);
    const day = now.toISOString().slice(0, 10);
    const [speechMonth, speechToday] = await Promise.all([
      SpeechMonth.findOne({ month }).lean(),
      SpeechDay.aggregate<{ _id: Types.ObjectId; chars: number }>([
        { $match: { day } },
        { $sort: { chars: -1 } },
        { $limit: 6 },
        {
          $unionWith: {
            coll: SpeechDay.collection.name,
            pipeline: [{ $match: { day } }, { $group: { _id: null, chars: { $sum: '$chars' } } }],
          },
        },
      ]),
    ]);
    const speechTotal = speechToday.find((row) => row._id === null)?.chars ?? 0;
    const speakers = speechToday.filter((row) => row._id !== null);
    const speakerPeople = speakers.length
      ? await User.find({ _id: { $in: speakers.map((row) => row._id) } })
          .select('firstName lastName email avatar country plan planExpiresAt')
          .lean()
      : [];
    for (const person of speakerPeople) if (!personOf.has(String(person._id))) personOf.set(String(person._id), person as never);

    const sortByCost = <T extends { cost: number }>(items: T[]) => items.sort((a, b) => b.cost - a.cost);

    sendSuccess(res, {
      spend,
      range,
      from,
      to: now,
      hourly,
      totals: { ...current, students },
      previous,
      engines: sortByCost(
        facets.engines.map((row) => {
          const item = empty();
          add(item, row, row._id.engine);
          return { key: row._id.engine, ...out(item) };
        }),
      ),
      features: sortByCost(
        [...features.entries()].map(([key, item]) => ({ key, ...out(item), users: featureUsers.get(key) ?? 0 })),
      ),
      models: sortByCost(
        [...models.entries()].map(([key, item]) => ({
          key,
          name: isModelId(key) ? AI_MODELS[key].name : null,
          rate: isModelId(key) ? AI_MODELS[key].energy : 0,
          ...out(item),
          engines: [...item.engines],
        })),
      ),
      plans: ['free', 'scholar', 'elite'].map((key) => {
        const item = plans.get(key) ?? { ...empty(), users: 0 };
        return { key, ...out(item), users: item.users };
      }),
      series: [...series.values()].map(out),
      heat: facets.heat.map((row) => ({ day: row._id.day, hour: row._id.hour, count: row.count })),
      top: ranked.slice(0, 15).map(([id, usage]) => ({ ...personOut(id), ...out(usage) })),
      concentration: { top1: topShare(0.01), top10: topShare(0.1) },
      biggest: biggest.map((row) => ({
        id: String(row._id),
        user: personOut(String(row.user)),
        feature: row.feature,
        model: row.aiModel,
        engine: row.engine,
        input: row.inputTokens,
        output: row.outputTokens,
        energy: row.energy,
        cost: round(row.cost),
        createdAt: row.createdAt,
      })),
      energy: { empty: empties, low, lyraLimitHits },
      speech: {
        month,
        hd: { used: speechMonth?.hd ?? 0, cap: env.SPEECH_HD_MONTHLY, price: SPEECH_PRICES.hd },
        wavenet: { used: speechMonth?.wavenet ?? 0, cap: env.SPEECH_WAVENET_MONTHLY, price: SPEECH_PRICES.wavenet },
        today: speechTotal,
        speakers: speakers.map((row) => ({ ...personOut(String(row._id)), chars: row.chars })),
      },
    });
  } catch (error) {
    next(error);
  }
};
