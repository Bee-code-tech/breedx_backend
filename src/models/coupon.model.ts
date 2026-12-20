import mongoose, { Document, Schema, Types } from 'mongoose';
import { BILLING_PERIODS, BillingPeriod, PaidPlan } from '../config/billing';

export const COUPON_PLANS: readonly PaidPlan[] = ['scholar', 'elite'] as const;

export interface ICoupon extends Document {
  code: string;
  label: string;
  percent: number;
  /** Empty means all paid plans (Scholar & Elite). */
  plans: PaidPlan[];
  /** Empty means all billing periods (Monthly, Semester, Session). */
  periods: BillingPeriod[];
  /** Total paid redemptions allowed across all users. Null means unlimited. */
  maxRedemptions: number | null;
  /** Paid redemptions allowed per user. Null means unlimited. */
  perUserLimit: number | null;
  /** Only students who have never paid for a plan before can use this code. */
  newSubscribersOnly: boolean;
  active: boolean;
  startsAt: Date | null;
  expiresAt: Date | null;
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const couponSchema = new Schema<ICoupon>(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    label: { type: String, required: true, trim: true, maxlength: 80 },
    percent: { type: Number, required: true, min: 1, max: 100 },
    plans: { type: [String], enum: ['scholar', 'elite'], default: [] },
    periods: { type: [String], enum: [...BILLING_PERIODS], default: [] },
    maxRedemptions: { type: Number, default: null, min: 1 },
    perUserLimit: { type: Number, default: null, min: 1 },
    newSubscribersOnly: { type: Boolean, default: false },
    active: { type: Boolean, default: true },
    startsAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

export default mongoose.model<ICoupon>('Coupon', couponSchema);
