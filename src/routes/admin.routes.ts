import { Router } from 'express';
import { adminOverview, adminPartners, adminUpdateUser, adminUserInsights, adminUsers } from '../controllers/admin.controller';
import {
  adminCoupons,
  adminCreateCoupon,
  adminDeleteCoupon,
  adminUpdateCoupon,
} from '../controllers/coupon.controller';
import {
  adminCreateQuestionnaire,
  adminDeduceQuestionnaire,
  adminDeleteQuestionnaire,
  adminImportQuestionnaireResponses,
  adminQuestionnaireResponses,
  adminQuestionnaires,
  adminUpdateQuestionnaire,
} from '../controllers/questionnaire.controller';
import {
  adminClearUserDevices,
  adminDevices,
  adminResetDeviceSwaps,
  adminRevokeUserDevice,
} from '../controllers/deviceAdmin.controller';
import { adminPayments, adminRevenue } from '../controllers/revenue.controller';
import { adminAi } from '../controllers/aiAdmin.controller';
import { engagementHabits, engagementLearning, engagementLibrary, engagementSpaces } from '../controllers/engagement.controller';
import { protect } from '../middleware/auth';
import { requireAdmin } from '../middleware/roles';

const router = Router();
router.use(protect, requireAdmin);

router.get('/overview', adminOverview);
router.get('/users/insights', adminUserInsights);
router.get('/users', adminUsers);
router.patch('/users/:id', adminUpdateUser);
router.get('/partners', adminPartners);
router.get('/revenue', adminRevenue);
router.get('/payments', adminPayments);
router.get('/coupons', adminCoupons);
router.post('/coupons', adminCreateCoupon);
router.patch('/coupons/:id', adminUpdateCoupon);
router.delete('/coupons/:id', adminDeleteCoupon);
router.get('/questionnaires', adminQuestionnaires);
router.post('/questionnaires', adminCreateQuestionnaire);
router.patch('/questionnaires/:id', adminUpdateQuestionnaire);
router.delete('/questionnaires/:id', adminDeleteQuestionnaire);
router.get('/questionnaires/:id/responses', adminQuestionnaireResponses);
router.post('/questionnaires/:id/responses/import', adminImportQuestionnaireResponses);
router.post('/questionnaires/:id/deduce', adminDeduceQuestionnaire);
router.get('/devices', adminDevices);
router.post('/devices/:userId/reset-swaps', adminResetDeviceSwaps);
router.delete('/devices/:userId/sessions/:sessionId', adminRevokeUserDevice);
router.delete('/devices/:userId/sessions', adminClearUserDevices);
router.get('/ai', adminAi);
router.get('/engagement/habits', engagementHabits);
router.get('/engagement/learning', engagementLearning);
router.get('/engagement/spaces', engagementSpaces);
router.get('/engagement/library', engagementLibrary);

export default router;
