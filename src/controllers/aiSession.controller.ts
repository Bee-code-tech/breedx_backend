import crypto from 'node:crypto';
import { NextFunction, Request, Response } from 'express';
import { Types } from 'mongoose';
import env from '../config/env';
import { AI_MODELS, AiModelId, DEFAULT_MODEL, engineFor, isModelId } from '../config/models';
import AiMessage from '../models/aiMessage.model';
import AiSession from '../models/aiSession.model';
import Library from '../models/library.model';
import SpaceMember from '../models/spaceMember.model';
import LibraryFile from '../models/libraryFile.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import { Citation, IAiMessage, IAiSession, MessageStep } from '../types/ai';
import { IUser } from '../types/user';
import {
  aboutStudent,
  askPrompt,
  askSystemPrompt,
  historyFor,
  readAnswer,
  searchQueryFor,
  summariseIfNeeded,
  titleFor,
} from '../utils/ai/ask';
import { checkModel, energyFor, recordUsage } from '../utils/ai/energy';
import { prepareAll } from '../utils/ai/prepare';
import { describeScope, resolveScope, toPrepare, unitsOf } from '../utils/ai/scope';
import { searchChunks } from '../utils/ai/search';
import AiImage from '../models/aiImage.model';
import { docInstructions, docsLeft, writeDoc } from '../utils/ai/docs';
import { drawImage, imageInstructions, imagePath, imagesLeft, IMAGES_PER_ANSWER } from '../utils/ai/images';
import { AnswerMarkers } from '../utils/ai/markers';
import { deleteObject, readObject } from '../utils/storage';
import { generateStream, TokenCount } from '../utils/ai/vertex';
import { activePlan } from '../utils/plan';
import { notify } from '../utils/notify';
import { recordActivity } from '../utils/activity';
import { sendError, sendSuccess } from '../utils/response';
import { avatarUrlOf } from '../utils/username';
import { openStream, Stream } from '../utils/sse';

const TITLE_MAX = 80;
const QUESTION_MAX = 4000;
const SOURCES = 6;
// Passages a notes document reads from the student's files
const DOC_SOURCES = 20;

/** "p. 4–6, 9" from sorted page numbers. */
const pageList = (pages: number[]) => {
  const runs: string[] = [];
  for (let index = 0; index < pages.length; index++) {
    const start = pages[index];
    while (pages[index + 1] === pages[index] + 1) index++;
    runs.push(start === pages[index] ? `${start}` : `${start}–${pages[index]}`);
  }
  return `p. ${runs.join(', ')}`;
};
const SESSION_PAGE = 30;
const MESSAGE_PAGE = 50;
const COMMENT_MAX = 1000;

// Chats answering right now, so a second question waits for the first
const busy = new Set<string>();

const isId = (value: unknown): value is string => typeof value === 'string' && Types.ObjectId.isValid(value);

const idList = (value: unknown): string[] | null =>
  value === undefined ? null : Array.isArray(value) ? [...new Set(value.filter(isId))] : [];

// ── Shapes sent to the frontend ───────────────────────────────────────────────

const toPublicSession = (session: IAiSession) => ({
  id: session._id,
  mode: session.mode,
  title: session.title,
  libraryIds: session.libraries,
  fileIds: session.files,
  spaceId: session.space ?? null,
  courseIds: session.courses ?? [],
  spaceMaterialIds: session.spaceMaterials ?? [],
  model: session.aiModel,
  shareCode: session.shareCode ?? null,
  messageCount: session.messageCount,
  lastMessageAt: session.lastMessageAt,
  createdAt: session.createdAt,
});

const toPublicMessage = (message: IAiMessage) => ({
  id: message._id,
  role: message.role,
  content: message.content,
  sources: message.sources,
  cited: message.cited,
  steps: message.steps,
  grounding: message.grounding,
  status: message.status,
  model: message.aiModel,
  feedback: message.feedback ? { rating: message.feedback.rating, comment: message.feedback.comment } : null,
  createdAt: message.createdAt,
});

const energySummary = async (userId: string, model?: AiModelId) => {
  const { percent, low, empty, fullAt } = await energyFor(userId, model);
  return { percent, low, empty, fullAt };
};

/** Keeps only the libraries and files that belong to this student. */
const ownScope = async (userId: string, libraryIds: string[] | null, fileIds: string[] | null) => {
  const [libraries, files] = await Promise.all([
    libraryIds?.length ? Library.find({ _id: { $in: libraryIds }, owner: userId }).distinct('_id') : [],
    fileIds?.length ? LibraryFile.find({ _id: { $in: fileIds }, owner: userId }).distinct('_id') : [],
  ]);
  return { libraries, files };
};

/** A space the chat may cover: only one the student is a member of. */
const ownSpace = async (userId: string, spaceId: unknown) =>
  isId(spaceId) && (await SpaceMember.exists({ space: spaceId, user: userId, status: 'active' }))
    ? new Types.ObjectId(spaceId)
    : null;

const findOwnSession = (userId: string, id: unknown) =>
  isId(id) ? AiSession.findOne({ _id: id, owner: userId }) : Promise.resolve(null);

// ── Sessions ──────────────────────────────────────────────────────────────────

export const listSessions = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const before = typeof req.query.before === 'string' ? new Date(req.query.before) : null;
    const sessions = await AiSession.find({
      owner: req.user!.id,
      mode: 'ask',
      ...(before && !Number.isNaN(before.getTime()) && { lastMessageAt: { $lt: before } }),
    })
      .sort({ lastMessageAt: -1 })
      .limit(SESSION_PAGE + 1);

    sendSuccess(res, {
      sessions: sessions.slice(0, SESSION_PAGE).map(toPublicSession),
      hasMore: sessions.length > SESSION_PAGE,
    });
  } catch (error) {
    next(error);
  }
};

export const createSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user!.id;
    const model = req.body?.model;
    if (model !== undefined && !isModelId(model)) {
      sendError(res, 'Unknown model', 400);
      return;
    }
    const { libraries, files } = await ownScope(userId, idList(req.body?.libraryIds), idList(req.body?.fileIds));
    const space = await ownSpace(userId, req.body?.spaceId);
    const session = await AiSession.create({
      owner: userId,
      mode: 'ask',
      libraries,
      files,
      space,
      courses: space ? idList(req.body?.courseIds) ?? [] : [],
      spaceMaterials: space ? idList(req.body?.spaceMaterialIds) ?? [] : [],
      aiModel: model ?? null,
    });
    sendSuccess(res, { session: toPublicSession(session) }, 'Chat created', 201);
  } catch (error) {
    next(error);
  }
};

export const getSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const session = await findOwnSession(req.user!.id, req.params.id);
    if (!session) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    // Newest page first; `before` (a message id) loads older ones
    const before = isId(req.query.before) ? await AiMessage.findById(req.query.before).select('createdAt') : null;
    const messages = await AiMessage.find({
      session: session._id,
      ...(before && { createdAt: { $lt: before.createdAt } }),
    })
      .sort({ createdAt: -1 })
      .limit(MESSAGE_PAGE + 1);

    sendSuccess(res, {
      session: toPublicSession(session),
      messages: messages.slice(0, MESSAGE_PAGE).reverse().map(toPublicMessage),
      hasMore: messages.length > MESSAGE_PAGE,
    });
  } catch (error) {
    next(error);
  }
};

// ── Share links ─────────────────────────────────────────────────────────────

/**
 * Turns on a public link to the chat, showing it as it is now: later messages
 * stay private until it's shared again. The same link is kept.
 */
export const shareSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const session = await findOwnSession(req.user!.id, req.params.id);
    if (!session) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    if (!session.messageCount) {
      sendError(res, 'Ask something first, then share the chat', 400);
      return;
    }
    session.shareCode = session.shareCode || crypto.randomBytes(8).toString('base64url');
    session.sharedAt = new Date();
    await session.save();
    sendSuccess(res, { code: session.shareCode, sharedAt: session.sharedAt });
  } catch (error) {
    next(error);
  }
};

/** Turns the public link off. */
export const unshareSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const session = await findOwnSession(req.user!.id, req.params.id);
    if (!session) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    session.shareCode = null;
    session.sharedAt = null;
    await session.save();
    sendSuccess(res, { code: null });
  } catch (error) {
    next(error);
  }
};

/**
 * A shared chat, for anyone with the link. Only what was there when it was
 * shared; file sources show their name and page, never their text.
 */
export const getSharedSession = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const code = String(req.params.code ?? '');
    if (!/^[A-Za-z0-9_-]{6,24}$/.test(code)) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    const session = await AiSession.findOne({ shareCode: code });
    if (!session || !session.sharedAt) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    const [owner, messages] = await Promise.all([
      User.findById(session.owner).select('firstName avatar').lean<Pick<IUser, '_id' | 'firstName' | 'avatar'>>(),
      AiMessage.find({ session: session._id, createdAt: { $lte: session.sharedAt }, status: { $ne: 'failed' } })
        .sort({ createdAt: 1 })
        .limit(200)
        .lean<IAiMessage[]>(),
    ]);
    sendSuccess(res, {
      title: session.title,
      mode: session.mode,
      sharedAt: session.sharedAt,
      owner: owner ? { firstName: owner.firstName ?? '', avatarUrl: avatarUrlOf(owner) } : null,
      messages: messages
        .filter((message) => message.content)
        .map((message) => ({
          id: message._id,
          role: message.role,
          content: message.content,
          model: message.aiModel ?? null,
          createdAt: message.createdAt,
          sources: (message.sources ?? [])
            .filter((source) => message.cited?.includes(source.n))
            .map((source) => ({
              n: source.n,
              kind: source.kind ?? 'file',
              url: source.kind === 'web' ? source.url : null,
              fileName: source.fileName,
              pageStart: source.pageStart,
              unit: source.unit,
            })),
        })),
    });
  } catch (error) {
    next(error);
  }
};

export const updateSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user!.id;
    const session = await findOwnSession(userId, req.params.id);
    if (!session) {
      sendError(res, 'Chat not found', 404);
      return;
    }

    const { title, model } = req.body ?? {};
    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim() || title.trim().length > TITLE_MAX) {
        sendError(res, `Title must be 1 to ${TITLE_MAX} characters`, 400);
        return;
      }
      session.title = title.trim();
      session.titled = true;
    }
    if (model !== undefined) {
      if (!isModelId(model)) {
        sendError(res, 'Unknown model', 400);
        return;
      }
      session.aiModel = model;
    }
    const libraryIds = idList(req.body?.libraryIds);
    const fileIds = idList(req.body?.fileIds);
    if (libraryIds || fileIds) {
      const scope = await ownScope(userId, libraryIds, fileIds);
      if (libraryIds) session.libraries = scope.libraries;
      if (fileIds) session.files = scope.files;
    }
    if (req.body?.spaceId !== undefined) {
      session.space = req.body.spaceId === null ? null : await ownSpace(userId, req.body.spaceId);
      const toIds = (value: unknown) => (idList(value) ?? []).map((id) => new Types.ObjectId(id));
      session.courses = session.space ? toIds(req.body?.courseIds) : [];
      session.spaceMaterials = session.space ? toIds(req.body?.spaceMaterialIds) : [];
    }

    await session.save();
    sendSuccess(res, { session: toPublicSession(session) }, 'Chat updated');
  } catch (error) {
    next(error);
  }
};

export const deleteSession = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const session = await findOwnSession(req.user!.id, req.params.id);
    if (!session) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    await AiMessage.deleteMany({ session: session._id });
    // Its pictures go too
    const images = await AiImage.find({ session: session._id }).select('name').lean();
    await Promise.all(images.map((image) => deleteObject(imagePath(image.name)).catch(() => undefined)));
    await AiImage.deleteMany({ session: session._id });
    await session.deleteOne();
    sendSuccess(res, null, 'Chat deleted');
  } catch (error) {
    next(error);
  }
};

// ── Ask ───────────────────────────────────────────────────────────────────────

/**
 * Drops one of the student's questions and everything after it, so an edited
 * or regenerated question takes its place. Updates the session in place.
 */
const rewindTo = async (session: IAiSession, messageId: string) => {
  const from = await AiMessage.findOne({ _id: messageId, session: session._id, role: 'user' })
    .select('createdAt')
    .lean<IAiMessage>();
  if (!from) return;
  await AiMessage.deleteMany({ session: session._id, createdAt: { $gte: from.createdAt } });
  const count = await AiMessage.countDocuments({ session: session._id });
  // A summary that covered removed messages is rebuilt from the start
  const update =
    session.summarizedCount > count
      ? { messageCount: count, summarizedCount: 0, summary: '' }
      : { messageCount: count };
  await AiSession.updateOne({ _id: session._id }, { $set: update });
  Object.assign(session, update);
};

// About four characters make a token; used when an answer is stopped before the AI reports its count
const estimate = (chars: number) => Math.ceil(chars / 4);

/**
 * Answers a question from the student's files. Streams thought steps, the
 * sources found, then the answer piece by piece. The student pays energy for
 * the answer only (tokens × the model's rate); searching and naming are free.
 */
export const ask = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const userId = req.user!.id;
  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question || question.length > QUESTION_MAX) {
    sendError(res, `Ask in 1 to ${QUESTION_MAX} characters`, 400);
    return;
  }
  if (req.body?.model !== undefined && !isModelId(req.body.model)) {
    sendError(res, 'Unknown model', 400);
    return;
  }

  let stream: Stream | null = null;
  let sessionId = '';
  try {
    const [session, user] = await Promise.all([
      findOwnSession(userId, req.params.id),
      User.findById(userId).select('firstName academicProfile learningStyle plan planExpiresAt').lean<IUser>(),
    ]);
    if (!session || !user) {
      sendError(res, 'Chat not found', 404);
      return;
    }
    sessionId = String(session._id);
    if (busy.has(sessionId)) {
      sendError(res, 'Wait for the current answer to finish', 409);
      return;
    }

    const plan = activePlan(user);
    const modelId: AiModelId = req.body?.model ?? session.aiModel ?? DEFAULT_MODEL[plan];
    const block = await checkModel(userId, modelId);
    if (block) {
      sendError(res, block.message, 403, { ...block });
      return;
    }

    busy.add(sessionId);
    stream = openStream(req, res);
    const live = stream;

    // Steps are shown live and saved with the answer, so they show again when the chat is reopened
    const steps: MessageStep[] = [];
    const step = (id: string, text: string, status: MessageStep['status'] = 'done') => {
      const existing = steps.find((entry) => entry.id === id);
      if (existing) Object.assign(existing, { text, status });
      else steps.push({ id, text, status });
      live.step(id, text, { status });
    };
    const trackingStream: Stream = {
      ...live,
      step: (id, text, extra) => step(id, text, (extra?.status as MessageStep['status']) ?? 'done'),
      get closed() {
        return live.closed;
      },
    };

    // An edited or regenerated question replaces itself and everything after it
    if (isId(req.body?.replaceFrom)) await rewindTo(session, req.body.replaceFrom);
    const history = await historyFor(session);
    const userMessage = await AiMessage.create({ session: session._id, owner: userId, role: 'user', content: question });
    // Counted straight away, so a question stopped before its answer still lines up with the summary
    await AiSession.updateOne({ _id: session._id }, { $inc: { messageCount: 1 }, $set: { lastMessageAt: new Date() } });
    live.send('message', { userMessageId: userMessage._id });

    // 1. Understand the question (follow-ups are rewritten to stand alone)
    step('read', 'Reading your question…', 'active');
    const searchQuery = await searchQueryFor(question, history, userId, live.signal);
    step('read', 'Read your question');

    // 2. Find the right pages in the chat's files
    const scope = await resolveScope(userId, {
      libraryIds: session.libraries,
      fileIds: session.files,
      space: session.space ? { id: session.space, courseIds: session.courses, materialIds: session.spaceMaterials } : null,
    });
    let sources: Citation[] = [];
    // Files ready to search, kept for notes documents (which read more of them)
    let searchable: Types.ObjectId[] = [];
    if (!scope.byMaterial.size) {
      step('search', 'No files in this chat, so answering from general knowledge');
    } else {
      step('search', `Searching ${describeScope(scope)}…`, 'active');
      const ready = await prepareAll(trackingStream, userId, toPrepare(scope));
      if (live.closed) return;

      if (ready.size) {
        searchable = [...ready].map((id) => new Types.ObjectId(id));
        const { hits, tokens } = await searchChunks(
          searchQuery,
          searchable,
          SOURCES,
          live.signal
        );
        await recordUsage({ userId, feature: 'ask', engine: env.AI_EMBED_MODEL, tokens, session: sessionId });
        const units = await unitsOf([...ready]);
        sources = hits.map((hit, index) => {
          const file = scope.byMaterial.get(String(hit.material))!;
          return {
            n: index + 1,
            fileId: file._id as Types.ObjectId,
            fileName: file.name,
            libraryId: file.library,
            pageStart: hit.pageStart,
            pageEnd: hit.pageEnd,
            unit: units.get(String(hit.material)) ?? 'page',
            chapter: hit.chapterTitle,
            topic: hit.topicTitle,
            text: hit.text,
            // Course materials open in their space
            spaceSlug: file.spaceSlug ?? null,
            spaceMaterialId: file.spaceSlug ? (file._id as Types.ObjectId) : null,
          };
        });
      }

      if (sources.length) {
        const pages = sources.map((source) => source.pageStart);
        const range = Math.min(...pages) === Math.max(...pages) ? `${pages[0]}` : `${Math.min(...pages)}–${Math.max(...pages)}`;
        const files = new Set(sources.map((source) => String(source.fileId))).size;
        step(
          'search',
          files === 1
            ? `Found ${sources.length} section${sources.length === 1 ? '' : 's'} (p. ${range})`
            : `Found ${sources.length} sections in ${files} files`
        );
      } else {
        step('search', 'Nothing in your files yet, so answering from general knowledge');
      }
    }
    live.send('sources', { sources });

    // 3. Write the answer, streamed as it's written
    const model = AI_MODELS[modelId];
    step('write', `Writing with ${model.name}…`, 'active');
    const [canDraw, canWrite] = await Promise.all([imagesLeft(userId, plan), docsLeft(userId, plan)]);
    const system = askSystemPrompt(
      user,
      modelId,
      session.summary,
      `${imageInstructions(canDraw)}\n${docInstructions(canWrite)}`
    );
    const noFiles = !scope.byMaterial.size;
    const prompt = askPrompt(question, sources, noFiles);
    // Nothing from their files to go on: let it look things up on the web (AI_WEB_SEARCH=off turns this off)
    const webSearch = !sources.length && process.env.AI_WEB_SEARCH !== 'off';
    let web: { url: string; title: string }[] = [];

    let text = '';
    let tokens: TokenCount | null = null;
    let status: IAiMessage['status'] = 'complete';
    // [[image: …]] and [[doc: …]] lines become pictures and notes, made while the rest is written
    const pictures = new AnswerMarkers(
      (piece) => {
        text += piece;
        live.send('token', { text: piece });
      },
      {
        image: {
          limit: Math.min(canDraw, IMAGES_PER_ANSWER),
          draw: (title, description) => {
            if (pictures.imageCount === 0) step('draw', `Drawing ${title}…`, 'active');
            return drawImage({ userId, sessionId, model: modelId, title, prompt: description, signal: live.signal });
          },
        },
        doc: {
          limit: Math.min(canWrite, 1),
          write: async (request) => {
            step('doc', request.revise ? 'Updating your notes…' : `Writing ${request.title}…`, 'active');
            const docSources = await sourcesForDoc(`${request.title} ${request.brief}`.trim() || searchQuery);
            const doc = await writeDoc({
              userId,
              plan,
              model: modelId,
              sessionId,
              request,
              about: aboutStudent(user),
              question,
              history,
              sources: docSources.passages,
              sourceLabels: docSources.labels,
              signal: live.signal,
            });
            return doc ? { id: String(doc._id), title: doc.title } : null;
          },
        },
      }
    );
    // Notes read more of the student's files than a chat answer does
    const sourcesForDoc = async (query: string) => {
      if (!searchable.length) return { passages: [] as string[], labels: [] as string[] };
      const { hits, tokens } = await searchChunks(query, searchable, DOC_SOURCES, live.signal);
      await recordUsage({ userId, feature: 'ask', engine: env.AI_EMBED_MODEL, tokens, session: sessionId });
      const labels = new Map<string, Set<number>>();
      const passages = hits.map((hit) => {
        const file = scope.byMaterial.get(String(hit.material));
        const name = file?.name ?? 'Your file';
        const pages = labels.get(name) ?? new Set<number>();
        for (let page = hit.pageStart; page <= hit.pageEnd; page++) pages.add(page);
        labels.set(name, pages);
        const where = [hit.chapterTitle, hit.topicTitle].filter(Boolean).join(' › ');
        return `${name} · p. ${hit.pageStart}${hit.pageEnd > hit.pageStart ? `–${hit.pageEnd}` : ''}${where ? ` · ${where}` : ''}\n${hit.text}`;
      });
      return {
        passages,
        labels: [...labels].map(([name, pages]) => `${name} · ${pageList([...pages].sort((a, b) => a - b))}`),
      };
    };
    try {
      const result = await generateStream(
        { engine: engineFor(modelId, plan), system, history, prompt, signal: live.signal, webSearch },
        (piece) => pictures.push(piece)
      );
      tokens = result.tokens;
      web = result.web;
    } catch (error) {
      if (!live.signal.aborted) throw error;
      status = 'stopped';
    }
    pictures.flush();

    // A stopped answer is charged for what was written, estimated
    if (!tokens || (!tokens.inputTokens && !tokens.outputTokens)) {
      const sent = system.length + prompt.length + history.reduce((sum, turn) => sum + turn.text.length, 0);
      tokens = { inputTokens: estimate(sent), outputTokens: estimate(text.length) };
    }
    step('write', status === 'stopped' ? 'Stopped' : 'Done');
    if (pictures.imageCount || pictures.docCount) {
      text = await pictures.finish(text);
      if (pictures.imageCount) {
        step('draw', pictures.imageCount === 1 ? 'Drew a picture' : `Drew ${pictures.imageCount} pictures`);
      }
      if (pictures.docCount) step('doc', 'Your notes are ready');
    }

    const read = readAnswer(text, sources.length);
    const { grounding } = read;
    let { cited } = read;
    // Web pages it drew on join the sources, numbered after the files, and count as cited
    if (web.length) {
      const pages: Citation[] = web.slice(0, 6).map((page, index) => ({
        n: sources.length + index + 1,
        kind: 'web',
        url: page.url,
        fileName: page.title,
        fileId: null as unknown as Types.ObjectId,
        libraryId: null as unknown as Types.ObjectId,
        pageStart: 0,
        pageEnd: 0,
        unit: 'web',
        chapter: '',
        topic: '',
        text: '',
      }));
      sources = [...sources, ...pages];
      cited = [...cited, ...pages.map((page) => page.n)];
      live.send('sources', { sources });
      if (webSearch) step('web', `Checked ${pages.length} web page${pages.length === 1 ? '' : 's'}`);
    }
    const { energy, charge } = await recordUsage({
      userId,
      feature: 'ask',
      model: modelId,
      engine: engineFor(modelId, plan).model,
      tokens,
      session: sessionId,
    });

    const answer = await AiMessage.create({
      session: session._id,
      owner: userId,
      role: 'assistant',
      content: text,
      sources,
      cited,
      steps,
      grounding,
      status,
      aiModel: modelId,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      energy,
    });

    void recordActivity(userId, 'ai');
    const isFirst = session.messageCount === 0;
    await AiSession.updateOne(
      { _id: session._id },
      { $inc: { messageCount: 1, energyUsed: energy }, $set: { lastMessageAt: new Date(), aiModel: modelId } }
    );

    if (charge?.crossedLow) {
      void notify(
        [userId],
        {
          category: 'ai',
          kind: 'energy-low',
          title: `${AI_MODELS[modelId].name} is running low ⚡`,
          body: 'About 10% left. It refills every hour; other models have their own energy, or top up to keep going.',
          link: '/settings?tab=billing',
        },
        { push: true }
      );
    }

    if (!live.closed) {
      live.send('done', {
        messageId: answer._id,
        // The final text, with the pictures in place
        ...((pictures.imageCount || pictures.docCount) && { content: text }),
        ...(pictures.downloads.length && { downloads: pictures.downloads }),
        status,
        cited,
        grounding,
        energy: await energySummary(userId, modelId),
      });
    }

    // Name a new chat from its first question
    if (isFirst && !session.titled && !live.closed) {
      const title = await titleFor(question, userId);
      if (title) {
        await AiSession.updateOne({ _id: session._id, titled: false }, { $set: { title, titled: true } });
        live.send('title', { title });
      }
    }
    live.end();

    summariseIfNeeded(sessionId, userId).catch((error) => console.error('Chat summary failed:', error));
  } catch (error) {
    if (!stream) return next(error);
    if (stream.closed) return;
    console.error('Ask failed:', error);
    stream.fail('Something went wrong while answering. Please try again.');
  } finally {
    if (sessionId) busy.delete(sessionId);
  }
};

// ── Feedback ──────────────────────────────────────────────────────────────────

export const setFeedback = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { rating, comment } = req.body ?? {};
    if (rating !== null && rating !== 'up' && rating !== 'down') {
      sendError(res, 'Rating must be "up", "down" or null', 400);
      return;
    }
    if (comment !== undefined && (typeof comment !== 'string' || comment.length > COMMENT_MAX)) {
      sendError(res, `Comment must be up to ${COMMENT_MAX} characters`, 400);
      return;
    }
    const message = isId(req.params.id)
      ? await AiMessage.findOne({ _id: req.params.id, owner: req.user!.id, role: 'assistant' })
      : null;
    if (!message) {
      sendError(res, 'Message not found', 404);
      return;
    }

    message.feedback = rating ? { rating, comment: (comment ?? '').trim(), at: new Date() } : null;
    await message.save();
    sendSuccess(res, { feedback: message.feedback ? { rating, comment: message.feedback.comment } : null }, 'Thanks for the feedback');
  } catch (error) {
    next(error);
  }
};

/** GET /ai/images/:name — a picture the AI drew. Public: the name is random and unguessable. */
export const getImage = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const name = String(req.params.name ?? '');
    const image = /^[\w-]{20,40}\.(png|jpg|webp)$/.test(name)
      ? await AiImage.findOne({ name }).select('contentType').lean()
      : null;
    if (!image) {
      sendError(res, 'Picture not found', 404);
      return;
    }
    res.setHeader('Content-Type', image.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    readObject(imagePath(name))
      .on('error', () => {
        if (!res.headersSent) sendError(res, 'Picture not found', 404);
        else res.end();
      })
      .pipe(res);
  } catch (error) {
    next(error);
  }
};
