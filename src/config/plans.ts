import type { AiModelId } from './models';
// What each plan allows. Storage and libraries are account-wide: a student can
// put all their storage in one library or spread it across them.
export const PLAN_IDS = ['free', 'scholar', 'elite'] as const;

export type PlanId = (typeof PLAN_IDS)[number];

export interface PlanLimits {
  /** How many libraries the student can own. `null` means unlimited. */
  libraries: number | null;
  /** Total storage across every library, in bytes. Each file counts once. */
  storageBytes: number;
  /** Largest single file, in bytes. */
  maxFileBytes: number;
  /** How many spaces the student can own. Joining others' spaces is free. */
  spaces: number | null;
  /** Each model has its own tank, so using up one leaves the others untouched. Missing = locked. */
  ai: Partial<Record<AiModelId, AiAllowance>>;
  quizzes: QuizAllowance;
  /** Characters a day read aloud in a human voice (cached clips are free). Then the phone's own voice. */
  speechPerDay: number;
  /** Pictures and diagrams the AI may draw a day, counted per UTC day. */
  imagesPerDay: number;
  /** Notes documents (and new versions of them) the AI may write a day. */
  docsPerDay: number;
  tutor: TutorAllowance;
}

export interface TutorAllowance {
  /** Sessions a month. Free gets one trial, ever (`lifetime`). */
  sessions: number;
  lifetime: boolean;
  /** Length of a session. A running session gets 2 extra minutes to finish. */
  minutes: number;
}

/** Daily quiz limits, counted per UTC day. `null` means unlimited. */
export interface QuizAllowance {
  /** Quizzes created a day, by AI, by hand or imported. */
  createsPerDay: number | null;
  /** Attempts a day at quizzes the student made. */
  privateTakesPerDay: number | null;
  /** Attempts a day at quizzes other people shared. */
  publicTakesPerDay: number | null;
}

/**
 * AI energy works like a tank that refills a little every moment. Students can
 * save up for a heavy study night, and an empty tank means hours of waiting,
 * never a month. Each model has its own tank; one unit of energy is one token
 * the model writes (what it reads counts half).
 */
export interface AiAllowance {
  /** Most energy the tank holds, about a day and a half of refills. */
  tank: number;
  /** Energy added per day, spread evenly over the day. Monthly total ≈ × 30. */
  refillPerDay: number;
}

const MB = 1024 * 1024;
const GB = 1024 * MB;

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: {
    libraries: 2,
    storageBytes: 2 * GB,
    maxFileBytes: 25 * MB,
    spaces: 1,
    ai: {
      vega: { tank: 120_000, refillPerDay: 80_000 }, // about 30 answers a day
      lyra: { tank: 45_000, refillPerDay: 30_000 }, // about 10
    },
    quizzes: { createsPerDay: 2, privateTakesPerDay: 1, publicTakesPerDay: 4 },
    speechPerDay: 2_500, // about 3 answers
    imagesPerDay: 10,
    docsPerDay: 3,
    tutor: { sessions: 1, lifetime: true, minutes: 15 },
  },
  scholar: {
    libraries: 10,
    storageBytes: 10 * GB,
    maxFileBytes: 100 * MB,
    spaces: 5,
    ai: {
      vega: { tank: 450_000, refillPerDay: 300_000 },
      lyra: { tank: 225_000, refillPerDay: 150_000 },
      orion: { tank: 60_000, refillPerDay: 40_000 },
    },
    quizzes: { createsPerDay: 10, privateTakesPerDay: 10, publicTakesPerDay: null },
    speechPerDay: 25_000, // about 30 answers
    imagesPerDay: 40,
    docsPerDay: 15,
    tutor: { sessions: 3, lifetime: false, minutes: 15 },
  },
  elite: {
    libraries: null,
    storageBytes: 50 * GB,
    maxFileBytes: 250 * MB,
    spaces: null,
    ai: {
      vega: { tank: 1_200_000, refillPerDay: 800_000 },
      lyra: { tank: 600_000, refillPerDay: 400_000 },
      orion: { tank: 180_000, refillPerDay: 120_000 },
      polaris: { tank: 90_000, refillPerDay: 60_000 },
    },
    quizzes: { createsPerDay: null, privateTakesPerDay: null, publicTakesPerDay: null },
    speechPerDay: 60_000, // about 75 answers
    imagesPerDay: 100,
    docsPerDay: 40,
    tutor: { sessions: 12, lifetime: false, minutes: 30 },
  },
};
