import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import { PLAN_LIMITS } from '../config/plans';
import AiSession from '../models/aiSession.model';
import Announcement from '../models/announcement.model';
import CourseMastery from '../models/courseMastery.model';
import FlashcardDeck from '../models/flashcardDeck.model';
import Library from '../models/library.model';
import LibraryFile from '../models/libraryFile.model';
import Material from '../models/material.model';
import Quiz from '../models/quiz.model';
import QuizAttempt from '../models/quizAttempt.model';
import ReadingProgress from '../models/readingProgress.model';
import Space from '../models/space.model';
import SpaceMember from '../models/spaceMember.model';
import StudyDay from '../models/studyDay.model';
import TopicMastery from '../models/topicMastery.model';
import { TutorSession } from '../models/tutor.model';
import User from '../models/user.model';
import Warmup from '../models/warmup.model';
import { AuthRequest } from '../types/auth';
import { addDays, today } from '../utils/activity';
import { activePlan } from '../utils/plan';
import { sendSuccess } from '../utils/response';

const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEZONE = 'Africa/Lagos';
const RANGES = { '7d': 7, '30d': 30, '90d': 90 } as const;
const KINDS = ['reading', 'ai', 'quiz', 'flashcards'] as const;

const rangeOf = (value: unknown) => RANGES[(String(value) in RANGES ? String(value) : '30d') as keyof typeof RANGES];
const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;
const nameOf = (user: { firstName?: string; lastName?: string | null }) =>
  `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();

type Person = { firstName?: string; lastName?: string | null; avatar?: string | null; country?: string; plan?: string; planExpiresAt?: Date | null; email?: string };
const people = async (ids: (string | Types.ObjectId)[]) => {
  const rows = ids.length
    ? await User.find({ _id: { $in: ids } })
        .select('firstName lastName email avatar country plan planExpiresAt')
        .lean<(Person & { _id: Types.ObjectId })[]>()
    : [];
  return new Map(
    rows.map((user) => [
      String(user._id),
      {
        id: String(user._id),
        name: nameOf(user),
        avatarUrl: user.avatar ?? null,
        country: user.country ?? '',
        plan: activePlan(user as never),
      },
    ]),
  );
};

/** Days in a row up to today (or yesterday: not studying yet today doesn't break it). */
const streakOf = (days: Set<string>, todayKey: string) => {
  let current = 0;
  let cursor = days.has(todayKey) ? todayKey : addDays(todayKey, -1);
  while (days.has(cursor)) {
    current++;
    cursor = addDays(cursor, -1);
  }
  return current;
};

const STREAK_BUCKETS = [
  { key: '1', min: 1, max: 1 },
  { key: '2-3', min: 2, max: 3 },
  { key: '4-7', min: 4, max: 7 },
  { key: '8-14', min: 8, max: 14 },
  { key: '15-30', min: 15, max: 30 },
  { key: '31+', min: 31, max: Infinity },
];

// GET /admin/engagement/habits?range: how often students come back, and the habits they build
export const engagementHabits = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const span = rangeOf(req.query.range);
    const { date: todayKey } = today(TIMEZONE);
    const history = Math.max(span, 120);
    const from = addDays(todayKey, -(history - 1));
    const rangeFrom = addDays(todayKey, -(span - 1));

    const rows = await StudyDay.find({ day: { $gte: from } })
      .select('user day counts')
      .lean();

    const byUser = new Map<string, Set<string>>();
    const perDay = new Map<string, { day: string; students: number; reading: number; ai: number; quiz: number; flashcards: number }>();
    const kindDays = { reading: 0, ai: 0, quiz: 0, flashcards: 0 };
    let rangeStudyDays = 0;
    for (let i = span - 1; i >= 0; i--) {
      const day = addDays(todayKey, -i);
      perDay.set(day, { day, students: 0, reading: 0, ai: 0, quiz: 0, flashcards: 0 });
    }
    for (const row of rows) {
      const id = String(row.user);
      const days = byUser.get(id) ?? new Set<string>();
      days.add(row.day);
      byUser.set(id, days);
      const day = perDay.get(row.day);
      if (day) {
        day.students += 1;
        rangeStudyDays += 1;
        for (const kind of KINDS) {
          const count = row.counts?.[kind] ?? 0;
          day[kind] += count;
          if (count) kindDays[kind] += 1;
        }
      }
    }

    // Who studied today, this week, this month
    const activeSince = (start: string) => [...byUser.values()].filter((days) => [...days].some((day) => day >= start)).length;
    const dau = perDay.get(todayKey)?.students ?? 0;
    const wau = activeSince(addDays(todayKey, -6));
    const mau = activeSince(addDays(todayKey, -29));
    const last30 = Array.from({ length: 30 }, (_, i) => addDays(todayKey, -i));
    const dailyCounts = new Map<string, number>();
    for (const days of byUser.values()) for (const day of days) if (day >= last30[29]) dailyCounts.set(day, (dailyCounts.get(day) ?? 0) + 1);
    const avgDau = last30.reduce((sum, day) => sum + (dailyCounts.get(day) ?? 0), 0) / 30;

    // Streaks running right now
    const streaks: { id: string; days: number }[] = [];
    for (const [id, days] of byUser) {
      const current = streakOf(days, todayKey);
      if (current) streaks.push({ id, days: current });
    }
    streaks.sort((a, b) => b.days - a.days);
    const atRisk = streaks.filter((streak) => streak.days >= 3 && !byUser.get(streak.id)?.has(todayKey)).length;

    // How many days a week the students who came back this week studied
    const weekStart = addDays(todayKey, -6);
    const daysPerWeek = Array.from({ length: 7 }, (_, i) => ({ days: i + 1, students: 0 }));
    for (const days of byUser.values()) {
      const count = [...days].filter((day) => day >= weekStart).length;
      if (count) daysPerWeek[count - 1].students += 1;
    }

    // Busiest weekdays in the range (1 = Monday)
    const weekdays = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, total: 0, days: 0 }));
    for (const day of perDay.values()) {
      const weekday = ((new Date(`${day.day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
      weekdays[weekday - 1].total += day.students;
      weekdays[weekday - 1].days += 1;
    }

    // Cohorts: of each week's new students, how many came back after 1 day, 1 week and 4 weeks
    const cohortStart = new Date(Date.now() - 12 * 7 * DAY_MS);
    const newcomers = await User.find({ createdAt: { $gte: cohortStart } })
      .select('createdAt')
      .lean();
    const localDay = (date: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(date);
    const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
    const cohorts = new Map<string, { week: string; size: number; d1: number; w1: number; w4: number; d1Ready: number; w1Ready: number; w4Ready: number }>();
    for (const user of newcomers) {
      const joined = localDay(user.createdAt);
      const week = mondayOf(joined);
      const cohort = cohorts.get(week) ?? { week, size: 0, d1: 0, w1: 0, w4: 0, d1Ready: 0, w1Ready: 0, w4Ready: 0 };
      cohort.size += 1;
      const days = byUser.get(String(user._id)) ?? new Set<string>();
      const has = (fromOffset: number, toOffset: number) => {
        for (let i = fromOffset; i <= toOffset; i++) if (days.has(addDays(joined, i))) return true;
        return false;
      };
      // Only count a window once it's over, so young cohorts don't look bad
      if (addDays(joined, 1) < todayKey) {
        cohort.d1Ready += 1;
        if (has(1, 1)) cohort.d1 += 1;
      }
      if (addDays(joined, 7) < todayKey) {
        cohort.w1Ready += 1;
        if (has(1, 7)) cohort.w1 += 1;
      }
      if (addDays(joined, 28) < todayKey) {
        cohort.w4Ready += 1;
        if (has(22, 28)) cohort.w4 += 1;
      }
      cohorts.set(week, cohort);
    }

    // The habit effect: do students who study 3+ days in their first week stick around?
    const older = await User.find({ createdAt: { $gte: new Date(Date.now() - 118 * DAY_MS), $lt: new Date(Date.now() - 35 * DAY_MS) } })
      .select('createdAt')
      .lean();
    const habit = { formed: 0, formedKept: 0, notFormed: 0, notFormedKept: 0 };
    for (const user of older) {
      const joined = localDay(user.createdAt);
      const days = byUser.get(String(user._id)) ?? new Set<string>();
      let firstWeek = 0;
      for (let i = 0; i <= 6; i++) if (days.has(addDays(joined, i))) firstWeek++;
      let kept = false;
      for (let i = 28; i <= 34 && !kept; i++) if (days.has(addDays(joined, i))) kept = true;
      if (firstWeek >= 3) {
        habit.formed += 1;
        if (kept) habit.formedKept += 1;
      } else {
        habit.notFormed += 1;
        if (kept) habit.notFormedKept += 1;
      }
    }

    const top = streaks.slice(0, 8);
    const who = await people(top.map((streak) => streak.id));

    sendSuccess(res, {
      range: span,
      students: await User.countDocuments(),
      dau,
      wau,
      mau,
      stickiness: mau ? round(avgDau / mau, 3) : 0,
      streaks: {
        active: streaks.length,
        average: streaks.length ? round(streaks.reduce((sum, streak) => sum + streak.days, 0) / streaks.length) : 0,
        longest: streaks[0]?.days ?? 0,
        atRisk,
        buckets: STREAK_BUCKETS.map((bucket) => ({
          key: bucket.key,
          students: streaks.filter((streak) => streak.days >= bucket.min && streak.days <= bucket.max).length,
        })),
        top: top.map((streak) => ({ ...(who.get(streak.id) ?? { id: streak.id, name: '', avatarUrl: null, country: '', plan: 'free' }), days: streak.days })),
      },
      daily: [...perDay.values()],
      mix: Object.fromEntries(KINDS.map((kind) => [kind, rangeStudyDays ? round(kindDays[kind] / rangeStudyDays, 3) : 0])),
      daysPerWeek,
      weekdays: weekdays.map((row) => ({ weekday: row.weekday, average: row.days ? round(row.total / row.days) : 0 })),
      cohorts: [...cohorts.values()].sort((a, b) => a.week.localeCompare(b.week)),
      habit,
      rangeFrom,
    });
  } catch (error) {
    next(error);
  }
};

const SCORE_BUCKETS = Array.from({ length: 10 }, (_, i) => i * 10);

// GET /admin/engagement/learning?range: quizzes, mastery, flashcards and the tutor
export const engagementLearning = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const span = rangeOf(req.query.range);
    const now = new Date();
    const from = new Date(now.getTime() - span * DAY_MS);
    const before = new Date(from.getTime() - span * DAY_MS);
    const day = { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: TIMEZONE } };

    const [attempts, previousAttempts, created, retakes, warmups, topicStatus, courseStatus, overdue, decks, tutor, chats] = await Promise.all([
      QuizAttempt.aggregate<{
        totals: { count: number; score: number; passed: number; seconds: number; questions: number; guests: number; own: number }[];
        users: { users: number }[];
        scores: { _id: number; count: number }[];
        daily: { _id: string; count: number; score: number }[];
      }>([
        { $match: { createdAt: { $gte: from } } },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  count: { $sum: 1 },
                  score: { $avg: '$score' },
                  passed: { $sum: { $cond: [{ $gte: ['$score', 50] }, 1, 0] } },
                  seconds: { $sum: '$seconds' },
                  questions: { $sum: '$total' },
                  guests: { $sum: { $cond: [{ $eq: ['$user', null] }, 1, 0] } },
                  own: { $sum: { $cond: ['$own', 1, 0] } },
                },
              },
            ],
            users: [{ $match: { user: { $ne: null } } }, { $group: { _id: '$user' } }, { $count: 'users' }],
            scores: [{ $group: { _id: { $min: [90, { $multiply: [{ $floor: { $divide: ['$score', 10] } }, 10] }] }, count: { $sum: 1 } } }],
            daily: [{ $group: { _id: day, count: { $sum: 1 }, score: { $avg: '$score' } } }],
          },
        },
      ]).then((rows) => rows[0]),
      QuizAttempt.aggregate<{ count: number; score: number }>([
        { $match: { createdAt: { $gte: before, $lt: from } } },
        { $group: { _id: null, count: { $sum: 1 }, score: { $avg: '$score' } } },
      ]).then((rows) => rows[0] ?? { count: 0, score: 0 }),
      Quiz.aggregate<{
        method: { _id: string; count: number }[];
        difficulty: { _id: string; count: number }[];
        totals: { count: number; questions: number }[];
      }>([
        { $match: { createdAt: { $gte: from } } },
        {
          $facet: {
            method: [{ $group: { _id: '$method', count: { $sum: 1 } } }],
            difficulty: [{ $group: { _id: '$difficulty', count: { $sum: 1 } } }],
            totals: [{ $group: { _id: null, count: { $sum: 1 }, questions: { $avg: { $size: '$questions' } } } }],
          },
        },
      ]).then((rows) => rows[0]),
      // Students who took the same quiz again: did they do better?
      QuizAttempt.aggregate<{ pairs: number; first: number; last: number; improved: number }>([
        { $match: { user: { $ne: null }, createdAt: { $gte: from } } },
        { $sort: { createdAt: 1 } },
        { $group: { _id: { user: '$user', quiz: '$quiz' }, first: { $first: '$score' }, last: { $last: '$score' }, count: { $sum: 1 } } },
        { $match: { count: { $gte: 2 } } },
        {
          $group: {
            _id: null,
            pairs: { $sum: 1 },
            first: { $avg: '$first' },
            last: { $avg: '$last' },
            improved: { $sum: { $cond: [{ $gt: ['$last', '$first'] }, 1, 0] } },
          },
        },
      ]).then((rows) => rows[0] ?? { pairs: 0, first: 0, last: 0, improved: 0 }),
      Warmup.aggregate<{ _id: string; count: number; score: number }>([
        { $match: { createdAt: { $gte: from } } },
        { $group: { _id: '$status', count: { $sum: 1 }, score: { $avg: '$score' } } },
      ]),
      TopicMastery.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      CourseMastery.aggregate<{ _id: string; count: number }>([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Promise.all([
        TopicMastery.countDocuments({ status: { $ne: 'new' }, reviewAt: { $lt: now } }),
        CourseMastery.countDocuments({ status: { $ne: 'new' }, reviewAt: { $lt: now } }),
      ]).then(([a, b]) => a + b),
      FlashcardDeck.aggregate<{ decks: number; cards: number; reviews: number; due: number; owners: number }>([
        { $project: { owner: 1, cards: { $size: '$cards' }, reviews: { $sum: '$cards.reviews' }, due: { $size: { $filter: { input: '$cards', cond: { $lte: ['$$this.dueAt', now] } } } } } },
        { $group: { _id: null, decks: { $sum: 1 }, cards: { $sum: '$cards' }, reviews: { $sum: '$reviews' }, due: { $sum: '$due' }, owners: { $addToSet: '$owner' } } },
        { $project: { decks: 1, cards: 1, reviews: 1, due: 1, owners: { $size: '$owners' } } },
      ]).then((rows) => rows[0] ?? { decks: 0, cards: 0, reviews: 0, due: 0, owners: 0 }),
      TutorSession.aggregate<{ sessions: number; ended: number; minutes: number; users: number; beats: number }>([
        { $match: { createdAt: { $gte: from } } },
        {
          $group: {
            _id: null,
            sessions: { $sum: 1 },
            ended: { $sum: { $cond: [{ $eq: ['$status', 'ended'] }, 1, 0] } },
            minutes: {
              $avg: {
                $cond: [
                  { $and: ['$startedAt', '$endedAt'] },
                  { $divide: [{ $subtract: ['$endedAt', '$startedAt'] }, 60_000] },
                  null,
                ],
              },
            },
            users: { $addToSet: '$user' },
            beats: { $avg: '$taughtBeats' },
          },
        },
        { $project: { sessions: 1, ended: 1, minutes: 1, beats: 1, users: { $size: '$users' } } },
      ]).then((rows) => rows[0] ?? { sessions: 0, ended: 0, minutes: 0, users: 0, beats: 0 }),
      AiSession.aggregate<{ chats: number; messages: number; deep: number; users: number }>([
        { $match: { createdAt: { $gte: from } } },
        {
          $group: {
            _id: null,
            chats: { $sum: 1 },
            messages: { $avg: '$messageCount' },
            deep: { $sum: { $cond: [{ $gte: ['$messageCount', 10] }, 1, 0] } },
            users: { $addToSet: '$owner' },
          },
        },
        { $project: { chats: 1, messages: 1, deep: 1, users: { $size: '$users' } } },
      ]).then((rows) => rows[0] ?? { chats: 0, messages: 0, deep: 0, users: 0 }),
    ]);

    const totals = attempts.totals[0] ?? { count: 0, score: 0, passed: 0, seconds: 0, questions: 0, guests: 0, own: 0 };
    const days: string[] = [];
    const todayKey = today(TIMEZONE).date;
    for (let i = span - 1; i >= 0; i--) days.push(addDays(todayKey, -i));
    const daily = new Map(attempts.daily.map((row) => [row._id, row]));
    const status = (rows: { _id: string; count: number }[], key: string) => rows.find((row) => row._id === key)?.count ?? 0;
    const warm = (key: string) => warmups.find((row) => row._id === key);

    sendSuccess(res, {
      range: span,
      quizzes: {
        attempts: totals.count,
        previousAttempts: previousAttempts.count,
        students: attempts.users[0]?.users ?? 0,
        guests: totals.guests,
        own: totals.own,
        score: round(totals.score ?? 0),
        previousScore: round(previousAttempts.score ?? 0),
        passRate: totals.count ? round(totals.passed / totals.count, 3) : 0,
        secondsPerQuestion: totals.questions ? round(totals.seconds / totals.questions) : 0,
        scores: SCORE_BUCKETS.map((bucket) => ({ from: bucket, count: attempts.scores.find((row) => row._id === bucket)?.count ?? 0 })),
        daily: days.map((key) => ({ day: key, attempts: daily.get(key)?.count ?? 0, score: round(daily.get(key)?.score ?? 0) })),
        created: created.totals[0]?.count ?? 0,
        questionsPerQuiz: round(created.totals[0]?.questions ?? 0),
        methods: created.method.map((row) => ({ key: row._id, count: row.count })).sort((a, b) => b.count - a.count),
        difficulty: created.difficulty.map((row) => ({ key: row._id, count: row.count })),
        retakes: {
          pairs: retakes.pairs,
          first: round(retakes.first ?? 0),
          last: round(retakes.last ?? 0),
          improved: retakes.improved,
        },
      },
      warmups: {
        made: warmups.reduce((sum, row) => sum + row.count, 0),
        sent: (warm('sent')?.count ?? 0) + (warm('taken')?.count ?? 0),
        taken: warm('taken')?.count ?? 0,
        score: round(warm('taken')?.score ?? 0),
      },
      mastery: {
        new: status(topicStatus, 'new') + status(courseStatus, 'new'),
        learning: status(topicStatus, 'learning') + status(courseStatus, 'learning'),
        mastered: status(topicStatus, 'mastered') + status(courseStatus, 'mastered'),
        overdue,
      },
      flashcards: decks,
      tutor: { ...tutor, minutes: round(tutor.minutes ?? 0), beats: round(tutor.beats ?? 0) },
      chats: { ...chats, messages: round(chats.messages ?? 0) },
    });
  } catch (error) {
    next(error);
  }
};

// GET /admin/engagement/spaces: every space, how alive it is, and how much it stores
export const engagementSpaces = async (_req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const now = Date.now();
    const monthAgo = new Date(now - 30 * DAY_MS);
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7) - 11 * 7);

    const [spaces, members, announcements, chats, warmups, quizzes] = await Promise.all([
      Space.find()
        .select('name slug school privacy imageUrl owner courses.materials.size courses._id createdAt')
        .lean(),
      SpaceMember.aggregate<{ _id: Types.ObjectId; active: number; invited: number; joined30: number }>([
        {
          $group: {
            _id: '$space',
            active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
            invited: { $sum: { $cond: [{ $eq: ['$status', 'invited'] }, 1, 0] } },
            joined30: { $sum: { $cond: [{ $gte: ['$joinedAt', monthAgo] }, 1, 0] } },
          },
        },
      ]),
      Announcement.aggregate<{ _id: Types.ObjectId; count: number; last: Date }>([
        { $match: { createdAt: { $gte: monthAgo } } },
        { $group: { _id: '$space', count: { $sum: 1 }, last: { $max: '$createdAt' } } },
      ]),
      AiSession.aggregate<{ _id: Types.ObjectId; count: number; last: Date }>([
        { $match: { space: { $ne: null }, lastMessageAt: { $gte: monthAgo } } },
        { $group: { _id: '$space', count: { $sum: 1 }, last: { $max: '$lastMessageAt' } } },
      ]),
      Warmup.aggregate<{ _id: Types.ObjectId; sent: number; taken: number; last: Date }>([
        { $match: { createdAt: { $gte: monthAgo } } },
        {
          $group: {
            _id: '$space',
            sent: { $sum: { $cond: [{ $in: ['$status', ['sent', 'taken']] }, 1, 0] } },
            taken: { $sum: { $cond: [{ $eq: ['$status', 'taken'] }, 1, 0] } },
            last: { $max: '$createdAt' },
          },
        },
      ]),
      Quiz.aggregate<{ _id: Types.ObjectId; ids: Types.ObjectId[] }>([
        { $match: { space: { $ne: null } } },
        { $group: { _id: '$space', ids: { $push: '$_id' } } },
      ]),
    ]);

    // Quiz attempts in the last 30 days, per space
    const quizSpace = new Map<string, string>();
    for (const row of quizzes) for (const id of row.ids) quizSpace.set(String(id), String(row._id));
    const attemptRows = quizSpace.size
      ? await QuizAttempt.aggregate<{ _id: Types.ObjectId; count: number; last: Date }>([
          { $match: { quiz: { $in: [...quizSpace.keys()].map((id) => new Types.ObjectId(id)) }, createdAt: { $gte: monthAgo } } },
          { $group: { _id: '$quiz', count: { $sum: 1 }, last: { $max: '$createdAt' } } },
        ])
      : [];
    const spaceAttempts = new Map<string, { count: number; last: Date }>();
    for (const row of attemptRows) {
      const space = quizSpace.get(String(row._id));
      if (!space) continue;
      const item = spaceAttempts.get(space) ?? { count: 0, last: row.last };
      item.count += row.count;
      if (row.last > item.last) item.last = row.last;
      spaceAttempts.set(space, item);
    }

    const map = <T extends { _id: Types.ObjectId }>(rows: T[]) => new Map(rows.map((row) => [String(row._id), row]));
    const memberOf = map(members);
    const announceOf = map(announcements);
    const chatOf = map(chats);
    const warmOf = map(warmups);
    const quizCount = new Map(quizzes.map((row) => [String(row._id), row.ids.length]));
    const owners = await people(spaces.map((space) => space.owner));

    const weekly = Array.from({ length: 12 }, (_, i) => ({
      week: new Date(start.getTime() + i * 7 * DAY_MS).toISOString().slice(0, 10),
      spaces: 0,
    }));

    const items = spaces.map((space) => {
      const id = String(space._id);
      const courses = space.courses ?? [];
      const materials = courses.reduce((sum, course) => sum + (course.materials?.length ?? 0), 0);
      const storage = courses.reduce(
        (sum, course) => sum + (course.materials ?? []).reduce((total: number, material: { size?: number }) => total + (material.size ?? 0), 0),
        0,
      );
      const member = memberOf.get(id);
      const announce = announceOf.get(id);
      const chat = chatOf.get(id);
      const warm = warmOf.get(id);
      const tried = spaceAttempts.get(id);
      const activity = (announce?.count ?? 0) + (chat?.count ?? 0) + (warm?.taken ?? 0) + (tried?.count ?? 0);
      const last = [announce?.last, chat?.last, warm?.last, tried?.last]
        .filter((date): date is Date => Boolean(date))
        .sort((a, b) => b.getTime() - a.getTime())[0];
      const week = Math.floor((space.createdAt.getTime() - start.getTime()) / (7 * DAY_MS));
      if (week >= 0 && week < 12) weekly[week].spaces += 1;
      return {
        id,
        name: space.name,
        slug: space.slug,
        school: space.school,
        privacy: space.privacy,
        imageUrl: space.imageUrl ?? null,
        owner: owners.get(String(space.owner)) ?? null,
        members: member?.active ?? 0,
        invited: member?.invited ?? 0,
        joined30: member?.joined30 ?? 0,
        courses: courses.length,
        materials,
        storage,
        quizzes: quizCount.get(id) ?? 0,
        announcements30: announce?.count ?? 0,
        chats30: chat?.count ?? 0,
        warmupsSent30: warm?.sent ?? 0,
        warmupsTaken30: warm?.taken ?? 0,
        attempts30: tried?.count ?? 0,
        activity30: activity,
        lastActivityAt: last ?? null,
        createdAt: space.createdAt,
      };
    });

    const active = items.filter((item) => item.activity30 > 0);
    const totalMembers = items.reduce((sum, item) => sum + item.members, 0);
    const sizes = [
      { key: '1', min: 0, max: 1 },
      { key: '2-5', min: 2, max: 5 },
      { key: '6-20', min: 6, max: 20 },
      { key: '21-50', min: 21, max: 50 },
      { key: '51+', min: 51, max: Infinity },
    ];
    const warmSent = items.reduce((sum, item) => sum + item.warmupsSent30, 0);
    const warmTaken = items.reduce((sum, item) => sum + item.warmupsTaken30, 0);

    sendSuccess(res, {
      total: items.length,
      active30: active.length,
      public: items.filter((item) => item.privacy === 'public').length,
      members: totalMembers,
      averageMembers: items.length ? round(totalMembers / items.length) : 0,
      solo: items.filter((item) => item.members <= 1).length,
      storage: items.reduce((sum, item) => sum + item.storage, 0),
      materials: items.reduce((sum, item) => sum + item.materials, 0),
      warmups: { sent: warmSent, taken: warmTaken },
      sizes: sizes.map((size) => ({ key: size.key, spaces: items.filter((item) => item.members >= size.min && item.members <= size.max).length })),
      weekly,
      items: items.sort((a, b) => b.activity30 - a.activity30 || b.members - a.members),
    });
  } catch (error) {
    next(error);
  }
};

// GET /admin/engagement/library: what students upload, how much it stores, and whether they read it
export const engagementLibrary = async (_req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const now = Date.now();
    const monthAgo = new Date(now - 30 * DAY_MS);
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7) - 11 * 7);

    const [files, libraries, materials, failures, reading, owners] = await Promise.all([
      LibraryFile.aggregate<{
        totals: { files: number; bytes: number; owners: number }[];
        categories: { _id: string; files: number; bytes: number }[];
        weekly: { _id: number; files: number; bytes: number }[];
      }>([
        { $match: { status: 'ready' } },
        {
          $facet: {
            totals: [
              { $group: { _id: null, files: { $sum: 1 }, bytes: { $sum: '$size' }, owners: { $addToSet: '$owner' } } },
              { $project: { files: 1, bytes: 1, owners: { $size: '$owners' } } },
            ],
            categories: [{ $group: { _id: '$category', files: { $sum: 1 }, bytes: { $sum: '$size' } } }],
            weekly: [
              { $match: { createdAt: { $gte: start } } },
              {
                $group: {
                  _id: { $floor: { $divide: [{ $subtract: ['$createdAt', start] }, 7 * DAY_MS] } },
                  files: { $sum: 1 },
                  bytes: { $sum: '$size' },
                },
              },
            ],
          },
        },
      ]).then((rows) => rows[0]),
      Library.countDocuments(),
      Material.aggregate<{ _id: string; count: number; pages: number; scanned: number }>([
        { $group: { _id: '$status', count: { $sum: 1 }, pages: { $sum: { $ifNull: ['$pageCount', 0] } }, scanned: { $sum: '$scannedPages' } } },
      ]),
      Material.aggregate<{ _id: string; count: number }>([
        { $match: { status: 'failed', updatedAt: { $gte: new Date(now - 90 * DAY_MS) } } },
        { $group: { _id: { $substrCP: [{ $ifNull: ['$error', 'Unknown'] }, 0, 90] }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ]),
      ReadingProgress.aggregate<{
        totals: { opened: number; readers: number; depth: number; finished: number; withPages: number }[];
        depth: { _id: number; count: number }[];
      }>([
        { $match: { lastOpenedAt: { $gte: monthAgo } } },
        {
          $addFields: {
            depth: {
              $cond: [
                { $gt: ['$pageCount', 0] },
                { $min: [1, { $divide: ['$furthestPage', '$pageCount'] }] },
                null,
              ],
            },
          },
        },
        {
          $facet: {
            totals: [
              {
                $group: {
                  _id: null,
                  opened: { $sum: 1 },
                  readers: { $addToSet: '$user' },
                  depth: { $avg: '$depth' },
                  finished: { $sum: { $cond: [{ $gte: ['$depth', 0.9] }, 1, 0] } },
                  withPages: { $sum: { $cond: [{ $ne: ['$depth', null] }, 1, 0] } },
                },
              },
              { $project: { opened: 1, depth: 1, finished: 1, withPages: 1, readers: { $size: '$readers' } } },
            ],
            depth: [
              { $match: { depth: { $ne: null } } },
              { $group: { _id: { $min: [3, { $floor: { $multiply: ['$depth', 4] } }] }, count: { $sum: 1 } } },
            ],
          },
        },
      ]).then((rows) => rows[0]),
      LibraryFile.aggregate<{ _id: Types.ObjectId; bytes: number; files: number }>([
        { $match: { status: 'ready' } },
        { $group: { _id: '$owner', bytes: { $sum: '$size' }, files: { $sum: 1 } } },
        { $sort: { bytes: -1 } },
        { $limit: 200 },
      ]),
    ]);

    // Who is close to their plan's storage limit
    const who = await people(owners.map((row) => row._id));
    const withQuota = owners.map((row) => {
      const person = who.get(String(row._id));
      const plan = (person?.plan ?? 'free') as keyof typeof PLAN_LIMITS;
      const limit = PLAN_LIMITS[plan].storageBytes;
      return { ...(person ?? { id: String(row._id), name: '', avatarUrl: null, country: '', plan }), bytes: row.bytes, files: row.files, limit, share: limit ? row.bytes / limit : 0 };
    });

    const totals = files.totals[0] ?? { files: 0, bytes: 0, owners: 0 };
    const readingTotals = reading.totals[0] ?? { opened: 0, readers: 0, depth: 0, finished: 0, withPages: 0 };
    const status = (key: string) => materials.find((row) => row._id === key);
    const processed = materials.reduce((sum, row) => sum + row.count, 0);

    sendSuccess(res, {
      files: totals.files,
      bytes: totals.bytes,
      uploaders: totals.owners,
      libraries,
      students: await User.countDocuments(),
      categories: files.categories
        .map((row) => ({ key: row._id, files: row.files, bytes: row.bytes }))
        .sort((a, b) => b.bytes - a.bytes),
      weekly: Array.from({ length: 12 }, (_, i) => ({
        week: new Date(start.getTime() + i * 7 * DAY_MS).toISOString().slice(0, 10),
        files: files.weekly.find((row) => row._id === i)?.files ?? 0,
        bytes: files.weekly.find((row) => row._id === i)?.bytes ?? 0,
      })),
      processing: {
        total: processed,
        ready: status('ready')?.count ?? 0,
        failed: status('failed')?.count ?? 0,
        working: (status('processing')?.count ?? 0) + (status('stored')?.count ?? 0),
        pages: materials.reduce((sum, row) => sum + row.pages, 0),
        scanned: materials.reduce((sum, row) => sum + row.scanned, 0),
        errors: failures.map((row) => ({ message: row._id, count: row.count })),
      },
      reading: {
        opened: readingTotals.opened,
        readers: readingTotals.readers,
        depth: round(readingTotals.depth ?? 0, 3),
        finished: readingTotals.finished,
        withPages: readingTotals.withPages,
        buckets: [0, 1, 2, 3].map((bucket) => ({ bucket, count: reading.depth.find((row) => row._id === bucket)?.count ?? 0 })),
      },
      nearLimit: withQuota.filter((row) => row.share >= 0.8).length,
      top: withQuota.slice(0, 10),
    });
  } catch (error) {
    next(error);
  }
};
