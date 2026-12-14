import { NextFunction, Response } from 'express';
import { Types } from 'mongoose';
import AiDoc, { IAiDoc } from '../models/aiDoc.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { renderDocPdf } from '../utils/ai/docPdf';
import { sendError, sendSuccess } from '../utils/response';

const PAGE = 50;

const toPublicDoc = (doc: IAiDoc) => ({
  id: doc._id,
  family: doc.family ?? doc._id,
  version: doc.version,
  kind: doc.kind,
  title: doc.title,
  content: doc.content,
  sources: doc.sources,
  sessionId: doc.session ?? null,
  createdAt: doc.createdAt,
});

const findOwnDoc = (userId: string, id: unknown) =>
  typeof id === 'string' && Types.ObjectId.isValid(id)
    ? AiDoc.findOne({ _id: id, owner: userId }).lean<IAiDoc>()
    : Promise.resolve(null);

/** "Cornea & Lens: Summary" → "Cornea-Lens-Summary.pdf" */
const fileName = (title: string) =>
  `${title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'BreedX-notes'}.pdf`;

/** GET /ai/docs — the student's notes, newest first, latest version of each. */
export const listDocs = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const docs = await AiDoc.aggregate<IAiDoc>([
      { $match: { owner: new Types.ObjectId(req.user!.id) } },
      { $sort: { version: -1 } },
      { $group: { _id: { $ifNull: ['$family', '$_id'] }, doc: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$doc' } },
      { $sort: { createdAt: -1 } },
      { $limit: PAGE },
      { $project: { 'content.sections.points': 0, 'content.sections.terms': 0, 'content.sections.table': 0, 'content.quiz': 0 } },
    ]);
    sendSuccess(res, {
      docs: docs.map((doc) => ({
        ...toPublicDoc(doc),
        content: undefined,
        subtitle: doc.content?.subtitle ?? '',
        sectionCount: doc.content?.sections?.length ?? 0,
      })),
    });
  } catch (error) {
    next(error);
  }
};

/** GET /ai/docs/:id — one version, with the list of all its versions. */
export const getDoc = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const doc = await findOwnDoc(req.user!.id, req.params.id);
    if (!doc) {
      sendError(res, 'Notes not found', 404);
      return;
    }
    const versions = await AiDoc.find({ owner: req.user!.id, family: doc.family ?? doc._id })
      .sort({ version: 1 })
      .select('version createdAt')
      .lean();
    sendSuccess(res, {
      doc: toPublicDoc(doc),
      versions: versions.map((version) => ({ id: version._id, version: version.version, createdAt: version.createdAt })),
    });
  } catch (error) {
    next(error);
  }
};

/** GET /ai/docs/:id/pdf — the notes as a printable PDF. Free. */
export const getDocPdf = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const doc = await findOwnDoc(req.user!.id, req.params.id);
    if (!doc) {
      sendError(res, 'Notes not found', 404);
      return;
    }
    const owner = await User.findById(req.user!.id).select('firstName').lean<{ firstName?: string }>();
    const pdf = await renderDocPdf(doc, owner ?? {});
    const name = fileName(doc.title);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    res.setHeader('Content-Length', pdf.length);
    res.end(pdf);
  } catch (error) {
    next(error);
  }
};

/** DELETE /ai/docs/:id — removes the notes and every version of them. */
export const deleteDoc = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const doc = await findOwnDoc(req.user!.id, req.params.id);
    if (!doc) {
      sendError(res, 'Notes not found', 404);
      return;
    }
    await AiDoc.deleteMany({ owner: req.user!.id, family: doc.family ?? doc._id });
    sendSuccess(res, null, 'Notes deleted');
  } catch (error) {
    next(error);
  }
};
