import { Router } from 'express';
import {
  getPublicQuestionnaire,
  submitQuestionnaireResponse,
} from '../controllers/questionnaire.controller';
import { optionalProtect } from '../middleware/auth';

const router = Router();

router.get('/:slug', optionalProtect, getPublicQuestionnaire);
router.post('/:slug/responses', optionalProtect, submitQuestionnaireResponse);

export default router;
