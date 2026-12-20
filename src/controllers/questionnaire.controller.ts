import crypto from 'crypto';
import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import { BACKGROUND_ENGINE } from '../config/models';
import Questionnaire, {
  IQuestion,
  IQuestionnaire,
  QUESTION_TYPES,
  QUESTIONNAIRE_STATUSES,
  QuestionType,
  QuestionnaireStatus,
} from '../models/questionnaire.model';
import QuestionnaireResponse from '../models/questionnaireResponse.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { generateJson } from '../utils/ai/vertex';
import { notify } from '../utils/notify';
import { dayKey, isId, lastDays } from '../utils/partners';
import { sendError, sendSuccess } from '../utils/response';

const DAY_MS = 24 * 60 * 60 * 1000;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const round1 = (value: number) => Math.round(value * 10) / 10;

const slugify = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

const uniqueSlug = async (title: string, customSlug?: unknown, excludeId?: Types.ObjectId): Promise<string> => {
  if (typeof customSlug === 'string' && customSlug.trim()) {
    const clean = slugify(customSlug.trim());
    if (clean.length >= 3 && SLUG_RE.test(clean)) {
      const clash = await Questionnaire.exists({
        slug: clean,
        ...(excludeId ? { _id: { $ne: excludeId } } : {}),
      });
      if (!clash) return clean;
    }
  }
  const base = slugify(title) || 'form';
  const candidate = base.length >= 3 ? base : `${base}-form`;
  const clash = await Questionnaire.exists({
    slug: candidate,
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
  });
  if (!clash) return candidate;
  const suffix = crypto.randomBytes(2).toString('hex');
  return `${candidate.slice(0, 56)}-${suffix}`;
};

const parseQuestions = (raw: unknown): { ok: true; questions: IQuestion[] } | { ok: false; message: string } => {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, message: 'Add at least one question' };
  }
  if (raw.length > 50) {
    return { ok: false, message: 'A questionnaire can have at most 50 questions' };
  }

  const seenIds = new Set<string>();
  const questions: IQuestion[] = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') {
      return { ok: false, message: `Question ${i + 1} is invalid` };
    }
    const type = String(item.type ?? '') as QuestionType;
    if (!(QUESTION_TYPES as readonly string[]).includes(type)) {
      return { ok: false, message: `Question ${i + 1} has an unsupported type` };
    }
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 300) : '';
    if (!label) {
      return { ok: false, message: `Question ${i + 1} needs a prompt` };
    }
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 64) : `q_${i + 1}`;
    while (seenIds.has(id)) id = `${id}_${crypto.randomBytes(2).toString('hex')}`;
    seenIds.add(id);

    const description = typeof item.description === 'string' ? item.description.trim().slice(0, 500) : '';
    const required = Boolean(item.required);

    let options: string[] = [];
    if (type === 'single_choice' || type === 'multiple_choice') {
      const rawOpts = Array.isArray(item.options) ? item.options : [];
      options = rawOpts
        .map((opt) => (typeof opt === 'string' ? opt.trim().slice(0, 160) : ''))
        .filter(Boolean);
      // Deduplicate while preserving order
      options = [...new Set(options)];
      if (options.length < 2) {
        return { ok: false, message: `Question "${label}" needs at least 2 options` };
      }
    }

    let min = 1;
    let max = 5;
    if (type === 'rating') {
      min = 1;
      max = 5;
    } else if (type === 'scale') {
      const parsedMin = Math.round(Number(item.min ?? 1));
      const parsedMax = Math.round(Number(item.max ?? 10));
      min = Number.isFinite(parsedMin) ? Math.max(0, Math.min(1, parsedMin)) : 1;
      max = Number.isFinite(parsedMax) ? Math.max(min + 1, Math.min(10, parsedMax)) : 10;
    }

    const minLabel = typeof item.minLabel === 'string' ? item.minLabel.trim().slice(0, 60) : '';
    const maxLabel = typeof item.maxLabel === 'string' ? item.maxLabel.trim().slice(0, 60) : '';

    questions.push({
      id,
      type,
      label,
      description,
      required,
      options,
      min,
      max,
      minLabel,
      maxLabel,
    });
  }

  return { ok: true, questions };
};

const toAdminQuestionnaire = (
  doc: IQuestionnaire,
  stats: { responses: number; lastResponseAt: Date | null } = { responses: 0, lastResponseAt: null }
) => ({
  id: String(doc._id),
  title: doc.title,
  description: doc.description ?? '',
  slug: doc.slug,
  status: doc.status,
  allowAnonymous: Boolean(doc.allowAnonymous),
  limitOnePerUser: Boolean(doc.limitOnePerUser),
  questions: doc.questions,
  responses: stats.responses,
  lastResponseAt: stats.lastResponseAt ? stats.lastResponseAt.toISOString() : null,
  createdAt: doc.createdAt.toISOString(),
  updatedAt: doc.updatedAt.toISOString(),
});

// ── Admin Endpoints ────────────────────────────────────────────────────────────

// GET /admin/questionnaires
export const adminQuestionnaires = async (_req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const now = new Date();
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);

    const [docs, counts, responses7d] = await Promise.all([
      Questionnaire.find().sort({ createdAt: -1 }),
      QuestionnaireResponse.aggregate<{
        _id: Types.ObjectId;
        count: number;
        lastResponseAt: Date;
      }>([
        {
          $group: {
            _id: '$questionnaire',
            count: { $sum: 1 },
            lastResponseAt: { $max: '$submittedAt' },
          },
        },
      ]),
      QuestionnaireResponse.countDocuments({ submittedAt: { $gte: weekAgo } }),
    ]);

    const statMap = new Map(
      counts.map((row) => [
        String(row._id),
        { responses: row.count, lastResponseAt: row.lastResponseAt ?? null },
      ])
    );

    let open = 0;
    let totalResponses = 0;
    const items = docs.map((doc) => {
      const stats = statMap.get(String(doc._id)) ?? { responses: 0, lastResponseAt: null };
      if (doc.status === 'open') open += 1;
      totalResponses += stats.responses;
      return toAdminQuestionnaire(doc, stats);
    });

    sendSuccess(res, {
      items,
      summary: {
        total: items.length,
        open,
        responses: totalResponses,
        responses7d,
      },
    });
  } catch (error) {
    next(error);
  }
};

// POST /admin/questionnaires
export const adminCreateQuestionnaire = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const body = req.body ?? {};
    const title = typeof body.title === 'string' ? body.title.trim().slice(0, 160) : '';
    if (!title) {
      sendError(res, 'Give your questionnaire a title', 400);
      return;
    }

    const parsed = parseQuestions(body.questions);
    if (!parsed.ok) {
      sendError(res, parsed.message, 400);
      return;
    }

    const status = (
      (QUESTIONNAIRE_STATUSES as readonly string[]).includes(String(body.status)) ? body.status : 'open'
    ) as QuestionnaireStatus;
    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 2000) : '';
    const slug = await uniqueSlug(title, body.slug);

    const doc = await Questionnaire.create({
      title,
      description,
      slug,
      status,
      allowAnonymous: body.allowAnonymous === undefined ? true : Boolean(body.allowAnonymous),
      limitOnePerUser: Boolean(body.limitOnePerUser),
      questions: parsed.questions,
      createdBy: req.user?.id ?? null,
    });

    sendSuccess(res, { questionnaire: toAdminQuestionnaire(doc) }, 'Questionnaire created', 201);
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      sendError(res, 'That link slug is already in use', 409);
      return;
    }
    next(error);
  }
};

// PATCH /admin/questionnaires/:id
export const adminUpdateQuestionnaire = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    const doc = await Questionnaire.findById(id);
    if (!doc) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    const body = req.body ?? {};
    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim().slice(0, 160) : '';
      if (!title) {
        sendError(res, 'Title cannot be empty', 400);
        return;
      }
      doc.title = title;
    }
    if (body.description !== undefined) {
      doc.description = typeof body.description === 'string' ? body.description.trim().slice(0, 2000) : '';
    }
    if (body.status !== undefined) {
      if (!(QUESTIONNAIRE_STATUSES as readonly string[]).includes(String(body.status))) {
        sendError(res, 'Invalid status', 400);
        return;
      }
      doc.status = body.status as QuestionnaireStatus;
    }
    if (body.allowAnonymous !== undefined) {
      doc.allowAnonymous = Boolean(body.allowAnonymous);
    }
    if (body.limitOnePerUser !== undefined) {
      doc.limitOnePerUser = Boolean(body.limitOnePerUser);
    }
    if (body.questions !== undefined) {
      const parsed = parseQuestions(body.questions);
      if (!parsed.ok) {
        sendError(res, parsed.message, 400);
        return;
      }
      doc.questions = parsed.questions;
    }

    await doc.save();

    const [responses, latest] = await Promise.all([
      QuestionnaireResponse.countDocuments({ questionnaire: doc._id }),
      QuestionnaireResponse.findOne({ questionnaire: doc._id }).sort({ submittedAt: -1 }).select('submittedAt').lean(),
    ]);

    sendSuccess(res, {
      questionnaire: toAdminQuestionnaire(doc, {
        responses,
        lastResponseAt: latest?.submittedAt ?? null,
      }),
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /admin/questionnaires/:id
export const adminDeleteQuestionnaire = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    const deleted = await Questionnaire.findByIdAndDelete(id);
    if (!deleted) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    await QuestionnaireResponse.deleteMany({ questionnaire: deleted._id });
    sendSuccess(res, null);
  } catch (error) {
    next(error);
  }
};

// GET /admin/questionnaires/:id/responses
export const adminQuestionnaireResponses = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    const doc = await Questionnaire.findById(id);
    if (!doc) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    const responses = await QuestionnaireResponse.find({ questionnaire: doc._id })
      .sort({ submittedAt: -1 })
      .populate<{ user: { _id: Types.ObjectId; firstName?: string; lastName?: string | null; email?: string } | null }>(
        'user',
        'firstName lastName email'
      )
      .lean();

    const totalResponses = responses.length;
    const latestAt = responses[0]?.submittedAt ?? null;

    // 14-day daily submissions timeline
    const days = lastDays(14);
    const dailyMap = new Map(days.map((date) => [date, { date, count: 0 }]));
    for (const resp of responses) {
      const key = dayKey(resp.submittedAt);
      const bucket = dailyMap.get(key);
      if (bucket) bucket.count += 1;
    }

    const respondentLabel = (resp: (typeof responses)[number]) => {
      if (resp.user) {
        const full = `${resp.user.firstName ?? ''} ${resp.user.lastName ?? ''}`.trim();
        return full || resp.user.email || 'Student';
      }
      return resp.respondentName || resp.respondentEmail || 'Anonymous';
    };

    // Per-question Google-Forms-style aggregation
    const questionStats = doc.questions.map((question) => {
      const matchingAnswers: { value: string | string[] | number; resp: (typeof responses)[number] }[] = [];
      for (const resp of responses) {
        const found = resp.answers.find((a) => a.questionId === question.id);
        if (found !== undefined && found.value !== '' && found.value !== null) {
          matchingAnswers.push({ value: found.value, resp });
        }
      }
      const answeredCount = matchingAnswers.length;

      if (question.type === 'single_choice') {
        const counts = new Map<string, number>(question.options.map((opt) => [opt, 0]));
        for (const item of matchingAnswers) {
          const val = String(item.value);
          counts.set(val, (counts.get(val) ?? 0) + 1);
        }
        return {
          questionId: question.id,
          type: question.type,
          label: question.label,
          description: question.description,
          required: question.required,
          answeredCount,
          options: [...counts.entries()].map(([option, count]) => ({
            option,
            count,
            percent: answeredCount > 0 ? round1((count / answeredCount) * 100) : 0,
          })),
        };
      }

      if (question.type === 'multiple_choice') {
        const counts = new Map<string, number>(question.options.map((opt) => [opt, 0]));
        for (const item of matchingAnswers) {
          const values = Array.isArray(item.value) ? item.value : [String(item.value)];
          for (const v of values) {
            const key = String(v);
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        return {
          questionId: question.id,
          type: question.type,
          label: question.label,
          description: question.description,
          required: question.required,
          answeredCount,
          options: [...counts.entries()].map(([option, count]) => ({
            option,
            count,
            percent: answeredCount > 0 ? round1((count / answeredCount) * 100) : 0,
          })),
        };
      }

      if (question.type === 'rating' || question.type === 'scale') {
        const min = question.min ?? 1;
        const max = question.max ?? 5;
        const counts = new Map<number, number>();
        for (let v = min; v <= max; v++) counts.set(v, 0);
        let sum = 0;
        let numericCount = 0;
        for (const item of matchingAnswers) {
          const num = Number(item.value);
          if (Number.isFinite(num)) {
            counts.set(num, (counts.get(num) ?? 0) + 1);
            sum += num;
            numericCount += 1;
          }
        }
        return {
          questionId: question.id,
          type: question.type,
          label: question.label,
          description: question.description,
          required: question.required,
          answeredCount: numericCount,
          min,
          max,
          minLabel: question.minLabel,
          maxLabel: question.maxLabel,
          average: numericCount > 0 ? Math.round((sum / numericCount) * 100) / 100 : 0,
          distribution: [...counts.entries()].map(([value, count]) => ({
            value,
            count,
            percent: numericCount > 0 ? round1((count / numericCount) * 100) : 0,
          })),
        };
      }

      // short_text / long_text
      return {
        questionId: question.id,
        type: question.type,
        label: question.label,
        description: question.description,
        required: question.required,
        answeredCount,
        entries: matchingAnswers.slice(0, 100).map((item) => ({
          id: String(item.resp._id),
          text: String(item.value),
          respondent: respondentLabel(item.resp),
          submittedAt: item.resp.submittedAt.toISOString(),
        })),
      };
    });

    const submissions = responses.slice(0, 250).map((resp) => ({
      id: String(resp._id),
      respondentName: respondentLabel(resp),
      respondentEmail: resp.user?.email || resp.respondentEmail || '',
      submittedAt: resp.submittedAt.toISOString(),
      answers: Object.fromEntries(resp.answers.map((a) => [a.questionId, a.value])),
    }));

    sendSuccess(res, {
      questionnaire: toAdminQuestionnaire(doc, { responses: totalResponses, lastResponseAt: latestAt }),
      totalResponses,
      daily: [...dailyMap.values()],
      questions: questionStats,
      submissions,
    });
  } catch (error) {
    next(error);
  }
};

// POST /admin/questionnaires/:id/responses/import
export const adminImportQuestionnaireResponses = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    const doc = await Questionnaire.findById(id);
    if (!doc) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    const rawRows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!rawRows || rawRows.length === 0) {
      sendError(res, 'No rows to import', 400);
      return;
    }
    if (rawRows.length > 2000) {
      sendError(res, 'Import at most 2,000 rows at a time', 400);
      return;
    }

    const docsToInsert: {
      questionnaire: Types.ObjectId;
      user: null;
      respondentName: string;
      respondentEmail: string;
      answers: { questionId: string; value: string | string[] | number }[];
      submittedAt: Date;
    }[] = [];

    for (const rawRow of rawRows) {
      if (!rawRow || typeof rawRow !== 'object') continue;
      const row = rawRow as Record<string, unknown>;
      const rawAnswers =
        row.answers && typeof row.answers === 'object' ? (row.answers as Record<string, unknown>) : {};
      const answers: { questionId: string; value: string | string[] | number }[] = [];

      for (const q of doc.questions) {
        const val = rawAnswers[q.id];
        if (val === undefined || val === null) continue;

        if (q.type === 'multiple_choice') {
          const list = (
            Array.isArray(val)
              ? val.map(String)
              : String(val)
                  .split(/[;,]/)
                  .map((s) => s.trim())
          ).filter(Boolean);
          if (list.length > 0) answers.push({ questionId: q.id, value: [...new Set(list)] });
        } else if (q.type === 'rating' || q.type === 'scale') {
          const num = Number(val);
          if (Number.isFinite(num)) {
            const clamped = Math.max(q.min, Math.min(q.max, Math.round(num)));
            answers.push({ questionId: q.id, value: clamped });
          }
        } else {
          const text = String(val).trim();
          if (text) answers.push({ questionId: q.id, value: text.slice(0, 4000) });
        }
      }

      if (answers.length === 0) continue;

      const parsedDate =
        typeof row.submittedAt === 'string' && row.submittedAt.trim() ? new Date(row.submittedAt) : null;
      const submittedAt =
        parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();

      docsToInsert.push({
        questionnaire: doc._id as Types.ObjectId,
        user: null,
        respondentName:
          typeof row.respondentName === 'string' ? row.respondentName.trim().slice(0, 120) : '',
        respondentEmail:
          typeof row.respondentEmail === 'string'
            ? row.respondentEmail.trim().toLowerCase().slice(0, 160)
            : '',
        answers,
        submittedAt,
      });
    }

    if (docsToInsert.length === 0) {
      sendError(res, 'No matching question answers were found in the CSV', 400);
      return;
    }

    await QuestionnaireResponse.insertMany(docsToInsert);
    sendSuccess(res, { imported: docsToInsert.length }, 'Responses imported', 201);
  } catch (error) {
    next(error);
  }
};

type DeductionPayload = {
  headline: string;
  conclusion: string;
  sentiment: 'positive' | 'mixed' | 'negative';
  keyFindings: string[];
  recommendations: string[];
};

// POST /admin/questionnaires/:id/deduce
export const adminDeduceQuestionnaire = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const id = String(req.params.id ?? '');
    if (!isId(id)) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    const doc = await Questionnaire.findById(id);
    if (!doc) {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    const responses = await QuestionnaireResponse.find({ questionnaire: doc._id })
      .sort({ submittedAt: -1 })
      .lean();

    if (responses.length === 0) {
      sendError(res, 'Collect at least one response before deducing insights', 400);
      return;
    }

    // Build a compact statistical digest for the model
    const digest = doc.questions.map((q, idx) => {
      const vals = responses
        .map((r) => r.answers.find((a) => a.questionId === q.id)?.value)
        .filter((v) => v !== undefined && v !== null && v !== '');

      if (q.type === 'single_choice' || q.type === 'multiple_choice') {
        const counts = new Map<string, number>();
        for (const v of vals) {
          const arr = Array.isArray(v) ? v : [v];
          for (const item of arr) {
            const key = String(item);
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        const breakdown = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([opt, count]) => `${opt}: ${count} (${vals.length ? Math.round((count / vals.length) * 100) : 0}%)`)
          .join(', ');
        return `Q${idx + 1} (${q.type}): ${q.label}\nAnswered: ${vals.length}/${responses.length}\nBreakdown: ${breakdown || 'none'}`;
      }

      if (q.type === 'rating' || q.type === 'scale') {
        const nums = vals.map(Number).filter(Number.isFinite);
        const avg = nums.length ? (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2) : '0';
        return `Q${idx + 1} (${q.type}, ${q.min}-${q.max}): ${q.label}\nAnswered: ${nums.length}/${responses.length}\nAverage: ${avg}/${q.max}`;
      }

      const samples = vals
        .slice(0, 40)
        .map((v) => `- ${String(v).slice(0, 240)}`)
        .join('\n');
      return `Q${idx + 1} (${q.type}): ${q.label}\nAnswered: ${vals.length}/${responses.length}\nSample answers:\n${samples || '(none)'}`;
    });

    const prompt = [
      `Questionnaire: "${doc.title}"`,
      doc.description ? `Description: ${doc.description}` : '',
      `Total responses: ${responses.length}`,
      '',
      ...digest,
    ]
      .filter(Boolean)
      .join('\n');

    let deduction: DeductionPayload;
    try {
      const { data } = await generateJson<DeductionPayload>({
        engine: BACKGROUND_ENGINE,
        system:
          'You are a sharp product analyst for BreedX (an AI study platform for university students). Analyze the questionnaire response statistics and free-text answers and return a clear, honest, concrete executive conclusion grounded strictly in the numbers provided. Do not invent numbers.',
        prompt,
        temperature: 0.3,
        maxOutputTokens: 900,
        json: {
          type: 'object',
          properties: {
            headline: { type: 'string', description: 'One crisp sentence summarizing the main takeaway.' },
            conclusion: {
              type: 'string',
              description: '2 to 4 sentences synthesizing what the overall response data tells us.',
            },
            sentiment: { type: 'string', enum: ['positive', 'mixed', 'negative'] },
            keyFindings: {
              type: 'array',
              items: { type: 'string' },
              description: '3 to 5 specific findings citing real percentages, averages, or themes.',
            },
            recommendations: {
              type: 'array',
              items: { type: 'string' },
              description: '2 to 4 concrete, actionable next steps.',
            },
          },
          required: ['headline', 'conclusion', 'sentiment', 'keyFindings', 'recommendations'],
        },
      });
      deduction = {
        headline: String(data.headline || '').trim(),
        conclusion: String(data.conclusion || '').trim(),
        sentiment: ['positive', 'mixed', 'negative'].includes(data.sentiment) ? data.sentiment : 'mixed',
        keyFindings: Array.isArray(data.keyFindings) ? data.keyFindings.map(String).filter(Boolean).slice(0, 6) : [],
        recommendations: Array.isArray(data.recommendations)
          ? data.recommendations.map(String).filter(Boolean).slice(0, 5)
          : [],
      };
    } catch (aiErr) {
      console.error('Questionnaire deduce AI fallback:', (aiErr as Error).message);
      // Deterministic statistical fallback if Vertex AI isn't available locally
      const findings = digest.slice(0, 4).map((line) => line.replace(/\n/g, ' · ').slice(0, 180));
      deduction = {
        headline: `Summary across ${responses.length} ${responses.length === 1 ? 'response' : 'responses'} to "${doc.title}"`,
        conclusion: `We collected ${responses.length} total submissions across ${doc.questions.length} questions. Review the top-performing choices and averages below to guide your next steps.`,
        sentiment: 'mixed',
        keyFindings: findings,
        recommendations: [
          'Focus on the highest-voted options first to maximize student impact.',
          'Follow up on recurring themes in open-ended text responses.',
        ],
      };
    }

    sendSuccess(res, {
      deduction,
      totalResponses: responses.length,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    next(error);
  }
};

// ── Public / Student Form Endpoints ────────────────────────────────────────────

// GET /api/v1/questionnaires/:slug
export const getPublicQuestionnaire = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const slug = String(req.params.slug ?? '').trim().toLowerCase();
    const doc = await Questionnaire.findOne({ slug });
    if (!doc || doc.status === 'draft') {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }

    let alreadySubmitted = false;
    if (doc.limitOnePerUser && req.user?.id) {
      alreadySubmitted = Boolean(
        await QuestionnaireResponse.exists({ questionnaire: doc._id, user: req.user.id })
      );
    }

    sendSuccess(res, {
      id: String(doc._id),
      title: doc.title,
      description: doc.description ?? '',
      slug: doc.slug,
      status: doc.status,
      allowAnonymous: Boolean(doc.allowAnonymous),
      limitOnePerUser: Boolean(doc.limitOnePerUser),
      questions: doc.questions,
      alreadySubmitted,
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/questionnaires/:slug/responses
export const submitQuestionnaireResponse = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const slug = String(req.params.slug ?? '').trim().toLowerCase();
    const doc = await Questionnaire.findOne({ slug });
    if (!doc || doc.status === 'draft') {
      sendError(res, 'Questionnaire not found', 404);
      return;
    }
    if (doc.status !== 'open') {
      sendError(res, 'This questionnaire is no longer accepting responses', 410, {
        code: 'QUESTIONNAIRE_CLOSED',
      });
      return;
    }
    if (!doc.allowAnonymous && !req.user?.id) {
      sendError(res, 'Sign in to submit this questionnaire', 401, { code: 'AUTH_REQUIRED' });
      return;
    }

    const body = req.body ?? {};
    const submitAnonymously = Boolean(body.anonymous) && Boolean(doc.allowAnonymous);
    let respondentName = typeof body.respondentName === 'string' ? body.respondentName.trim().slice(0, 120) : '';
    let respondentEmail =
      typeof body.respondentEmail === 'string' ? body.respondentEmail.trim().toLowerCase().slice(0, 160) : '';

    if (req.user?.id && !submitAnonymously) {
      const user = await User.findById(req.user.id).select('firstName lastName email').lean();
      if (user) {
        respondentName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim() || respondentName;
        respondentEmail = user.email || respondentEmail;
      }
    }

    if (doc.limitOnePerUser) {
      if (req.user?.id) {
        const exists = await QuestionnaireResponse.exists({ questionnaire: doc._id, user: req.user.id });
        if (exists) {
          sendError(res, "You've already submitted this questionnaire", 409, {
            code: 'ALREADY_SUBMITTED',
          });
          return;
        }
      } else if (respondentEmail) {
        const exists = await QuestionnaireResponse.exists({
          questionnaire: doc._id,
          respondentEmail,
        });
        if (exists) {
          sendError(res, 'A response with that email has already been submitted', 409, {
            code: 'ALREADY_SUBMITTED',
          });
          return;
        }
      }
    }

    const rawAnswers = body.answers && typeof body.answers === 'object' ? (body.answers as Record<string, unknown>) : {};
    const answers: { questionId: string; value: string | string[] | number }[] = [];

    for (const q of doc.questions) {
      const raw = rawAnswers[q.id];
      const missing =
        raw === undefined ||
        raw === null ||
        (typeof raw === 'string' && raw.trim() === '') ||
        (Array.isArray(raw) && raw.length === 0);

      if (missing) {
        if (q.required) {
          sendError(res, `Please answer: "${q.label}"`, 400);
          return;
        }
        continue;
      }

      if (q.type === 'single_choice') {
        const val = String(raw).trim();
        if (!q.options.includes(val)) {
          sendError(res, `Invalid option selected for "${q.label}"`, 400);
          return;
        }
        answers.push({ questionId: q.id, value: val });
      } else if (q.type === 'multiple_choice') {
        const arr = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim()).filter(Boolean);
        const valid = [...new Set(arr)].filter((v) => q.options.includes(v));
        if (valid.length === 0) {
          if (q.required) {
            sendError(res, `Please select an option for "${q.label}"`, 400);
            return;
          }
          continue;
        }
        answers.push({ questionId: q.id, value: valid });
      } else if (q.type === 'rating' || q.type === 'scale') {
        const num = Math.round(Number(raw));
        if (!Number.isFinite(num) || num < q.min || num > q.max) {
          sendError(res, `Value for "${q.label}" must be between ${q.min} and ${q.max}`, 400);
          return;
        }
        answers.push({ questionId: q.id, value: num });
      } else {
        const text = String(raw).trim().slice(0, q.type === 'short_text' ? 500 : 4000);
        if (text) answers.push({ questionId: q.id, value: text });
      }
    }

    const saved = await QuestionnaireResponse.create({
      questionnaire: doc._id,
      user: submitAnonymously ? null : (req.user?.id ?? null),
      respondentName: submitAnonymously ? '' : respondentName,
      respondentEmail: submitAnonymously ? '' : respondentEmail,
      answers,
      submittedAt: new Date(),
    });

    // Notify all admins via bell + push notification (fire-and-forget)
    const who = submitAnonymously ? 'Someone (anonymous)' : respondentName || respondentEmail || 'Someone';
    void User.find({ role: 'admin' })
      .select('_id')
      .lean()
      .then((admins) => {
        if (!admins.length) return;
        return notify(
          admins.map((a) => a._id),
          {
            category: 'account',
            kind: 'questionnaire-response',
            title: `New response: ${doc.title}`,
            body: `${who} just submitted a response.`,
            link: '/admin/questionnaires',
            group: {
              key: `questionnaire:${String(doc._id)}`,
              title: (count) => `${count} new responses: ${doc.title}`,
              body: () => `${who} and others submitted responses.`,
            },
          },
          { push: true, urgent: true }
        );
      })
      .catch((err) => console.error('Admin questionnaire push failed:', (err as Error).message));

    sendSuccess(
      res,
      { id: String(saved._id), submittedAt: saved.submittedAt.toISOString() },
      'Response submitted',
      201
    );
  } catch (error) {
    next(error);
  }
};
