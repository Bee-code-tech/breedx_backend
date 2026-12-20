import crypto from 'crypto';
import { Response, NextFunction } from 'express';
import env from '../config/env';
import CgpaRecord from '../models/cgpa.model';
import { AuthRequest } from '../types/auth';
import {
  CGPA_LEVELS,
  CGPA_SCALES,
  CgpaCourse,
  CgpaLevel,
  CgpaLevelName,
  CgpaScale,
  ICgpaRecord,
  SEMESTERS,
} from '../types/cgpa';
import { generateJson } from '../utils/ai/vertex';
import { GRADE_POINTS, gradesOutsideScale, parseLevels, summarize } from '../utils/cgpa';
import { sendError, sendSuccess } from '../utils/response';

type SavedRecord = Pick<ICgpaRecord, 'scale' | 'levels' | 'updatedAt'> | null;

// What every CGPA endpoint answers with: the saved record and its results.
// A student with no record yet starts on the 5.0 scale with nothing saved.
const toPublicRecord = (record: SavedRecord) => {
  const scale = record?.scale ?? '5.0';
  const levels = record?.levels ?? [];
  return {
    scale,
    levels,
    summary: summarize(levels, scale),
    updatedAt: record?.updatedAt ?? null,
  };
};

const findRecord = (userId?: string) => CgpaRecord.findOne({ user: userId }).lean();

// GET /api/v1/cgpa
export const getRecord = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const record = await findRecord(req.user?.id);
    sendSuccess(res, toPublicRecord(record));
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/cgpa/levels — replaces the whole academic record
export const saveLevels = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const existing = await findRecord(req.user?.id);
    const scale = existing?.scale ?? '5.0';
    const parsed = parseLevels(req.body.levels, scale);

    if ('error' in parsed) {
      sendError(res, parsed.error, 400);
      return;
    }

    const record = await CgpaRecord.findOneAndUpdate(
      { user: req.user?.id },
      { $set: { levels: parsed.levels }, $setOnInsert: { scale } },
      { new: true, upsert: true, lean: true }
    );

    sendSuccess(res, toPublicRecord(record), 'Academic record saved');
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/cgpa/scale — every GPA and CGPA is worked out again on the new scale
export const setScale = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const scale = req.body.scale as CgpaScale;

    if (!CGPA_SCALES.includes(scale)) {
      sendError(res, `Scale must be one of ${CGPA_SCALES.join(', ')}`, 400);
      return;
    }

    const existing = await findRecord(req.user?.id);
    const unsupported = gradesOutsideScale(existing?.levels ?? [], scale);

    if (unsupported > 0) {
      sendError(
        res,
        `Change the ${unsupported} grade${unsupported === 1 ? '' : 's'} the ${scale} scale doesn't use before switching`,
        409,
        { unsupported }
      );
      return;
    }

    const record = await CgpaRecord.findOneAndUpdate(
      { user: req.user?.id },
      { $set: { scale } },
      { new: true, upsert: true, lean: true }
    );

    sendSuccess(res, toPublicRecord(record), 'Grading scale updated');
  } catch (error) {
    next(error);
  }
};

const ALLOWED_RESULT_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

type ExtractedTranscript = {
  detectedScale?: string;
  levels?: {
    level?: string;
    session?: string;
    first?: { code?: string; title?: string; credits?: number | string; grade?: string }[];
    second?: { code?: string; title?: string; credits?: number | string; grade?: string }[];
  }[];
};

const normalizeLevelName = (raw: unknown, fallbackIndex: number): CgpaLevelName => {
  const str = String(raw ?? '').toUpperCase();
  const match = str.match(/([1-6])00/);
  if (match) {
    const candidate = `${match[1]}00L` as CgpaLevelName;
    if (CGPA_LEVELS.includes(candidate)) return candidate;
  }
  return CGPA_LEVELS[Math.min(fallbackIndex, CGPA_LEVELS.length - 1)];
};

const normalizeGrade = (raw: unknown, scale: CgpaScale): string => {
  const letter = String(raw ?? '').trim().toUpperCase().slice(0, 1);
  if (!letter) return '';
  if (GRADE_POINTS[scale][letter] !== undefined) return letter;
  // Map E -> D only if forced onto 4.0 scale; otherwise drop unknown grades (e.g. SC, AR)
  if (letter === 'E' && scale === '4.0') return 'D';
  return '';
};

// POST /api/v1/cgpa/import — reads a PDF or photo of a university result sheet with AI
export const importResult = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const rawFile = typeof req.body?.file === 'string' ? req.body.file.trim() : '';
    if (!rawFile) {
      sendError(res, 'Upload a PDF or photo of your result sheet', 400);
      return;
    }

    let mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
    let base64 = rawFile;
    const dataUrlMatch = rawFile.match(/^data:([^;]+);base64,(.+)$/i);
    if (dataUrlMatch) {
      mimeType = dataUrlMatch[1].toLowerCase();
      base64 = dataUrlMatch[2];
    }
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (!ALLOWED_RESULT_MIMES.has(mimeType)) {
      sendError(res, 'Upload a PDF, PNG, JPG, or WebP file', 400);
      return;
    }
    // ~12 MB decoded limit
    if (base64.length > 16 * 1024 * 1024) {
      sendError(res, 'File is too large. Keep it under 12 MB.', 400);
      return;
    }

    const existing = await findRecord(req.user?.id);
    const currentScale: CgpaScale = existing?.scale ?? '5.0';

    const { data } = await generateJson<ExtractedTranscript>({
      engine: { model: env.AI_ENGINE_BALANCED, thinkingBudget: null },
      system:
        'You extract university academic transcripts and portal result sheets into structured JSON for a CGPA calculator. Be exact: preserve every graded course code, title, integer credit unit, and letter grade (A, B, C, D, E, F).',
      prompt: [
        {
          inlineData: {
            mimeType,
            data: base64,
          },
        },
        {
          text: [
            'Extract all graded courses from this academic result document, grouped by academic level and semester.',
            'Rules:',
            '- Map semester names: Harmattan / First / Alpha / Fall / 1st -> "first"; Rain / Second / Omega / Spring / 2nd -> "second".',
            '- Group "first" and "second" semesters from the same academic session (e.g. "2024/2025") into one level entry.',
            '- Infer level ("100L", "200L", "300L", "400L", "500L", "600L") from the session headings or the hundreds digit of the main course codes in that session (e.g. PHY 101 / CHM 102 -> "100L", OPT 203 / MCB 231 -> "200L").',
            '- IMPORTANT: IGNORE "Cumulative Outstanding Courses" or carry-over summary tables so failed courses are NOT duplicated into later semesters where they were not taken.',
            '- IMPORTANT: Skip semesters that have 0 graded courses (empty tables).',
            '- Skip courses with pending/non-letter grades (e.g. SC, AR, NA, pending).',
            '- Set detectedScale to "5.0" if any grade "E" appears or any GPA > 4.0, otherwise "4.0" only if the document clearly uses a 4.0 scale (default "5.0").',
          ].join('\n'),
        },
      ],
      temperature: 0.1,
      maxOutputTokens: 8192,
      json: {
        type: 'object',
        properties: {
          detectedScale: { type: 'string', enum: ['4.0', '5.0'] },
          levels: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                level: { type: 'string', enum: ['100L', '200L', '300L', '400L', '500L', '600L'] },
                session: { type: 'string' },
                first: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      code: { type: 'string' },
                      title: { type: 'string' },
                      credits: { type: 'integer' },
                      grade: { type: 'string' },
                    },
                    required: ['code', 'credits', 'grade'],
                  },
                },
                second: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      code: { type: 'string' },
                      title: { type: 'string' },
                      credits: { type: 'integer' },
                      grade: { type: 'string' },
                    },
                    required: ['code', 'credits', 'grade'],
                  },
                },
              },
              required: ['level', 'session', 'first', 'second'],
            },
          },
        },
        required: ['levels'],
      },
    });

    const rawLevels = Array.isArray(data?.levels) ? data.levels : [];
    const hasEGrade = rawLevels.some((lvl) =>
      [...(lvl.first ?? []), ...(lvl.second ?? [])].some(
        (c) => String(c?.grade ?? '').trim().toUpperCase().startsWith('E')
      )
    );
    const detectedScale: CgpaScale =
      hasEGrade ? '5.0' : data?.detectedScale === '4.0' || data?.detectedScale === '5.0' ? data.detectedScale : currentScale;

    const byLevel = new Map<CgpaLevelName, CgpaLevel>();

    const toCourses = (list: unknown): CgpaCourse[] => {
      if (!Array.isArray(list)) return [];
      const out: CgpaCourse[] = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const c = item as { code?: unknown; title?: unknown; credits?: unknown; grade?: unknown };
        const grade = normalizeGrade(c.grade, detectedScale);
        const units = Math.round(Number(c.credits));
        if (!grade || !Number.isFinite(units) || units <= 0 || units > 30) continue;
        out.push({
          id: crypto.randomUUID(),
          code: String(c.code ?? '').trim().slice(0, 32),
          title: String(c.title ?? '').trim().slice(0, 120),
          credits: String(units),
          grade,
        });
      }
      return out;
    };

    rawLevels.forEach((raw, idx) => {
      const first = toCourses(raw?.first);
      const second = toCourses(raw?.second);
      if (first.length === 0 && second.length === 0) return;

      const levelName = normalizeLevelName(raw?.level, idx);
      const session = String(raw?.session ?? '').trim().slice(0, 32);
      const existingBlock = byLevel.get(levelName);
      if (existingBlock) {
        if (!existingBlock.session && session) existingBlock.session = session;
        existingBlock.semesters.first.push(...first);
        existingBlock.semesters.second.push(...second);
      } else {
        byLevel.set(levelName, {
          id: crypto.randomUUID(),
          level: levelName,
          session,
          semesters: { first, second },
        });
      }
    });

    const levels = [...byLevel.values()].sort(
      (a, b) => CGPA_LEVELS.indexOf(a.level) - CGPA_LEVELS.indexOf(b.level)
    );

    if (levels.length === 0) {
      sendError(
        res,
        "We couldn't find any graded courses in that file. Try a clearer PDF or screenshot of your result table.",
        422
      );
      return;
    }

    const courseCount = levels.reduce(
      (sum, lvl) => sum + lvl.semesters.first.length + lvl.semesters.second.length,
      0
    );
    const semesterCount = levels.reduce(
      (sum, lvl) =>
        sum +
        SEMESTERS.filter((sem) => lvl.semesters[sem].length > 0).length,
      0
    );

    sendSuccess(res, {
      levels,
      detectedScale,
      courseCount,
      semesterCount,
    });
  } catch (error) {
    next(error);
  }
};
