import { Router } from 'express';
import {
  find,
  getFileAi,
  getUsage,
  listModels,
  prepareFile,
  readAloud,
  readAloudUsage,
  simplify,
} from '../controllers/ai.controller';
import {
  ask,
  createSession,
  deleteSession,
  getSession,
  getImage,
  getSharedSession,
  listSessions,
  setFeedback,
  shareSession,
  unshareSession,
  updateSession,
} from '../controllers/aiSession.controller';
import { deleteDoc, getDoc, getDocPdf, listDocs } from '../controllers/aiDoc.controller';
import { protect } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimit';

const router = Router();

// A shared chat: anyone with the link, signed in or not
router.get('/shared/:code', getSharedSession);
// Pictures the AI drew, for chats and shared links alike
router.get('/images/:name', getImage);

router.use(protect);

router.get('/usage', getUsage);
router.get('/models', listModels);

// Streams (Server-Sent Events): thought steps, then a result
router.post('/find', aiLimiter, find);
router.post('/files/:fileId/prepare', aiLimiter, prepareFile);
router.post('/simplify', aiLimiter, simplify);
// Read aloud in a human voice, within Google's free monthly allowance
router.post('/speech', aiLimiter, readAloud);
router.get('/speech/usage', readAloudUsage);

router.get('/files/:fileId', getFileAi);

// Ask: saved chats with the student's files
router.get('/sessions', listSessions);
router.post('/sessions', createSession);
router.get('/sessions/:id', getSession);
router.patch('/sessions/:id', updateSession);
router.delete('/sessions/:id', deleteSession);
router.post('/sessions/:id/share', shareSession);
router.delete('/sessions/:id/share', unshareSession);
router.post('/sessions/:id/ask', aiLimiter, ask);
router.post('/messages/:id/feedback', setFeedback);

// Notes documents the AI wrote
router.get('/docs', listDocs);
router.get('/docs/:id', getDoc);
router.get('/docs/:id/pdf', getDocPdf);
router.delete('/docs/:id', deleteDoc);

export default router;
