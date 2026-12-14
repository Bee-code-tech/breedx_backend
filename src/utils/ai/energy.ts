import { Types } from 'mongoose';
import { AI_MODEL_IDS, AI_MODELS, AiModelId, DEFAULT_MODEL } from '../../config/models';
import { PLAN_IDS, PLAN_LIMITS, PlanId } from '../../config/plans';
import { TOP_UP_ENERGY, topUpQuote } from '../../config/billing';
import { regionFor } from '../../config/regions';
import AiUsage from '../../models/aiUsage.model';
import User from '../../models/user.model';
import { AiFeature } from '../../types/ai';
import { IUser } from '../../types/user';
import { activePlan } from '../plan';
import { TokenCount } from './vertex';

const DAY = 24 * 60 * 60 * 1000;
const PLAN_NAMES: Record<PlanId, string> = { free: 'Free', scholar: 'Scholar', elite: 'Elite' };
// Below this share of the tank, the student is told their energy is low
const LOW_SHARE = 0.1;
// What goes in (instructions, history, file pages) is mostly re-sent context,
// so it costs half as much energy as what the AI writes
const INPUT_WEIGHT = 0.5;
/**
 * Work without a model the student picked but paid with their energy (the
 * live tutor's beats) comes out of this model's tank.
 */
export const EVERYDAY_MODEL: AiModelId = 'vega';

type EnergyFields = Pick<IUser, 'plan' | 'planExpiresAt' | 'aiReserve' | 'aiTanks'>;
const ENERGY_FIELDS = 'plan planExpiresAt aiReserve aiTanks';

const allowanceOf = (plan: PlanId, model: AiModelId) => PLAN_LIMITS[plan].ai[model] ?? null;

/** Energy in a model's tank right now: the last balance plus what has refilled since, up to full. */
const levelOf = (user: EnergyFields | null, plan: PlanId, model: AiModelId, now: number) => {
  const allowance = allowanceOf(plan, model);
  if (!allowance) return 0;
  const saved = user?.aiTanks?.[model];
  if (!saved || typeof saved.level !== 'number' || !saved.at) return allowance.tank;
  const refilled = saved.level + ((now - new Date(saved.at).getTime()) / DAY) * allowance.refillPerDay;
  return Math.min(allowance.tank, refilled);
};

/** When the tank will hold `target` energy again, or now if it already does. */
const timeUntil = (level: number, target: number, refillPerDay: number, now: number) =>
  new Date(now + Math.max(0, ((target - level) / refillPerDay) * DAY));

export const startOfToday = () => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return today;
};

const usedToday = async (userId: string, model: AiModelId) =>
  AiUsage.countDocuments({ user: userId, aiModel: model, energy: { $gt: 0 }, createdAt: { $gte: startOfToday() } });

/** One model's tank, for the picker's bars and the bar above the input. */
const tankOf = (user: EnergyFields | null, plan: PlanId, model: AiModelId, now: number) => {
  const allowance = allowanceOf(plan, model);
  if (!allowance) return null;
  const level = levelOf(user, plan, model, now);
  const balance = Math.max(0, Math.floor(level));
  const reserve = user?.aiReserve ?? 0;
  return {
    balance,
    tank: allowance.tank,
    percent: Math.round((balance / allowance.tank) * 100),
    refillPerDay: allowance.refillPerDay,
    low: level <= allowance.tank * LOW_SHARE,
    // Top-ups cover any model once its own tank is empty
    empty: level <= 0 && reserve < AI_MODELS[model].energy * 500,
    // Enough again for a typical question
    readyAt: timeUntil(level, allowance.tank * 0.05, allowance.refillPerDay, now),
    fullAt: timeUntil(level, allowance.tank, allowance.refillPerDay, now),
  };
};

export type ModelTank = NonNullable<ReturnType<typeof tankOf>>;

/**
 * Everything the frontend needs for the energy bars: every model's tank, the
 * shared top-up reserve, and (at the top level, for older screens) the tank of
 * `model`, the everyday model if not given.
 */
export const energyFor = async (userId: string, model: AiModelId = EVERYDAY_MODEL) => {
  const user = await User.findById(userId)
    .select(`${ENERGY_FIELDS} country`)
    .lean<EnergyFields & { country?: string }>();
  const plan = user ? activePlan(user) : 'free';
  const now = Date.now();
  const models = Object.fromEntries(AI_MODEL_IDS.map((id) => [id, tankOf(user, plan, id, now)])) as Record<
    AiModelId,
    ModelTank | null
  >;
  const main = (models[model] ?? models[EVERYDAY_MODEL]) as ModelTank;

  return {
    plan,
    model,
    ...main,
    models,
    reserve: user?.aiReserve ?? 0,
    // Pay as you go: what one top-up costs and adds, in the student's currency
    topUp: (({ price, currency }) => ({ price, currency, energy: TOP_UP_ENERGY }))(
      topUpQuote(1, regionFor(user?.country))
    ),
  };
};

/** The model picker: every model, whether this student can use it, and its tank. */
export const modelsFor = async (userId: string, plan: PlanId) => {
  const user = await User.findById(userId).select(ENERGY_FIELDS).lean<EnergyFields>();
  const now = Date.now();
  return Promise.all(
    AI_MODEL_IDS.map(async (id) => {
      const model = AI_MODELS[id];
      const access = model.access[plan];
      const daily = access?.daily ?? null;
      return {
        id,
        name: model.name,
        tagline: model.tagline,
        tier: model.tier,
        energyRate: model.energy,
        available: Boolean(access && allowanceOf(plan, id)),
        // The cheapest plan that unlocks it, for the upgrade badge
        requiresPlan: access ? null : (PLAN_IDS.find((candidate) => model.access[candidate]) ?? null),
        dailyLimit: daily,
        dailyLeft: daily === null ? null : Math.max(0, daily - (await usedToday(userId, id))),
        default: DEFAULT_MODEL[plan] === id,
        energy: tankOf(user, plan, id, now),
      };
    })
  );
};

export type AiBlock =
  | { code: 'MODEL_LOCKED'; message: string; requiresPlan: PlanId | null }
  | { code: 'MODEL_DAILY_LIMIT'; message: string; resetsAt: Date }
  | { code: 'AI_ENERGY_EMPTY'; message: string; model: AiModelId; readyAt: Date; fullAt: Date };

/** Checks a student may run a model now. Returns why not, or null when they can. */
export const checkModel = async (userId: string, modelId: AiModelId): Promise<AiBlock | null> => {
  const user = await User.findById(userId).select(ENERGY_FIELDS).lean<EnergyFields>();
  const plan = user ? activePlan(user) : 'free';
  const model = AI_MODELS[modelId];
  const access = model.access[plan];

  if (!access || !allowanceOf(plan, modelId)) {
    const requiresPlan = PLAN_IDS.find((candidate) => model.access[candidate]) ?? null;
    return {
      code: 'MODEL_LOCKED',
      message: `${model.name} is available on the ${requiresPlan ? PLAN_NAMES[requiresPlan] : 'higher'} plan. Upgrade to use it.`,
      requiresPlan,
    };
  }

  if (access.daily !== null && (await usedToday(userId, modelId)) >= access.daily) {
    return {
      code: 'MODEL_DAILY_LIMIT',
      message: `You've used ${model.name} ${access.daily} times today. Try another model, or come back tomorrow.`,
      resetsAt: new Date(startOfToday().getTime() + DAY),
    };
  }

  const tank = tankOf(user, plan, modelId, Date.now()) as ModelTank;
  if (tank.empty) {
    return {
      code: 'AI_ENERGY_EMPTY',
      message: `${model.name} is used up for now. It refills over time; switch to another model or top up to keep going.`,
      model: modelId,
      readyAt: tank.readyAt,
      fullAt: tank.fullAt,
    };
  }
  return null;
};

export interface Charge {
  before: number;
  after: number;
  tank: number;
  /** True the moment the tank first drops into the low zone, to warn once. */
  crossedLow: boolean;
}

/**
 * Takes energy from a model's tank after a request has finished, then from
 * bought top-ups (at the model's rate). A request that started with energy
 * always finishes, so the tank may dip a little below zero; it refills from there.
 */
const charge = async (userId: string, model: AiModelId, amount: number): Promise<Charge | null> => {
  const rate = AI_MODELS[model].energy;
  for (let attempt = 0; attempt < 5; attempt++) {
    const user = await User.findById(userId).select(ENERGY_FIELDS).lean<EnergyFields>();
    if (!user) return null;
    const plan = activePlan(user);
    const allowance = allowanceOf(plan, model);
    if (!allowance) return null;
    const now = Date.now();
    const before = levelOf(user, plan, model, now);

    const fromTank = Math.min(amount, Math.max(before, 0));
    const reserve = user.aiReserve ?? 0;
    // What the tank can't cover comes from top-ups, which stronger models drain faster
    const fromReserve = Math.min((amount - fromTank) * rate, reserve);
    const after = before - (amount - fromReserve / rate);
    const savedAt = user.aiTanks?.[model]?.at ?? null;

    // Only applies if nothing else charged this tank in between; otherwise try again
    const updated = await User.updateOne(
      {
        _id: userId,
        [`aiTanks.${model}.at`]: savedAt ? new Date(savedAt) : { $exists: false },
        // Older accounts have no reserve field yet, which counts as 0
        aiReserve: reserve ? reserve : { $in: [0, null] },
      },
      {
        $set: {
          [`aiTanks.${model}`]: { level: after, at: new Date(now) },
          aiReserve: reserve - fromReserve,
        },
      }
    );
    if (updated.modifiedCount) {
      const { tank } = allowance;
      return { before, after, tank, crossedLow: before > tank * LOW_SHARE && after <= tank * LOW_SHARE };
    }
  }
  console.error(`Could not charge ${amount} AI energy (${model}) to user ${userId}`);
  return null;
};

export interface UsageRecord {
  userId: string;
  feature: AiFeature;
  engine: string;
  tokens: TokenCount;
  /** The student's model. Leave out for work that costs them no energy. */
  model?: AiModelId;
  /** A set energy price instead of tokens (the tutor prices its own beats). Paid from the everyday tank. */
  energy?: number;
  material?: Types.ObjectId | string;
  session?: Types.ObjectId | string;
}

/**
 * Records what a request cost. With a model, the student pays energy for it
 * from that model's tank; without one it's free for them but still logged.
 */
export const recordUsage = async (record: UsageRecord): Promise<{ energy: number; charge: Charge | null }> => {
  const { inputTokens, outputTokens } = record.tokens;
  if (!inputTokens && !outputTokens) return { energy: 0, charge: null };
  const energy = Math.round(record.energy ?? (record.model ? inputTokens * INPUT_WEIGHT + outputTokens : 0));
  const tank = record.model ?? (record.energy ? EVERYDAY_MODEL : null);

  await AiUsage.create({
    user: record.userId,
    feature: record.feature,
    aiModel: record.model ?? null,
    engine: record.engine,
    inputTokens,
    outputTokens,
    energy,
    material: record.material ?? null,
    session: record.session ?? null,
  });
  return { energy, charge: energy && tank ? await charge(record.userId, tank, energy) : null };
};
