import { Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { chatMemberChanged, chatMemberJoined, chatMemberLeft, chatSpaceDeleted } from '../utils/chat';
import Space from '../models/space.model';
import Announcement from '../models/announcement.model';
import ScheduleEntry from '../models/scheduleEntry.model';
import SpaceMember from '../models/spaceMember.model';
import User from '../models/user.model';
import { AuthRequest } from '../types/auth';
import {
  ISpace,
  ISpaceMember,
  MATERIAL_FILE_TYPES,
  MaterialFileType,
  SPACE_PRIVACY,
  SpacePrivacy,
  SpaceRole,
} from '../types/space';
import env from '../config/env';
import { sendNotificationEmail } from '../utils/mail';
import { notify } from '../utils/notify';
import { notifySpace } from '../utils/spaceNotify';
import { releaseMaterials } from '../utils/materials';
import { planFor } from '../utils/plan';
import { sendError, sendSuccess } from '../utils/response';

const NAME_MAX = 80;
const SCHOOL_MAX = 120;
const DESCRIPTION_MAX = 300;
const REASON_MAX = 60;
const COURSE_TITLE_MAX = 100;
const COURSE_CODE_MAX = 20;
const MATERIAL_TITLE_MAX = 200;
const IMAGE_MAX = 120_000;
const INVITES_MAX = 20;
const UPLOAD_MAX = 20;
const RECENT_LIMIT = 12;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLE_RANK: Record<SpaceRole, number> = { owner: 0, admin: 1, member: 2 };

type MemberUser = { _id: Types.ObjectId; firstName: string; lastName?: string; avatar?: string };
type PopulatedMember = Omit<ISpaceMember, 'user'> & { user?: MemberUser | null };

// ── Helpers ───────────────────────────────────────────────────────────────────

const text = (value: unknown): string => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const isId = (value: unknown): value is string => typeof value === 'string' && Types.ObjectId.isValid(value);
const fullName = (user?: MemberUser | null) => (user ? `${user.firstName} ${user.lastName ?? ''}`.trim() : 'Former member');

const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'space';

const randomSuffix = () => Math.random().toString(36).slice(2, 6).padEnd(4, '0');

const isImage = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= IMAGE_MAX && /^data:image\/(png|jpe?g|webp);base64,/.test(value);

const canManage = (role: SpaceRole) => role === 'owner' || role === 'admin';

const activeMembers = (spaceId: Types.ObjectId) =>
  SpaceMember.find({ space: spaceId })
    .populate<{ user: MemberUser | null }>('user', 'firstName lastName avatar')
    .lean<PopulatedMember[]>();

// ── Shapes sent to the frontend ───────────────────────────────────────────────

// The Space shape the space page renders (lib/spaces/space.types.ts)
const toViewerSpace = async (space: ISpace, viewerId: string, viewerRole: SpaceRole) => {
  const [members, owner] = await Promise.all([
    activeMembers(space._id),
    User.findById(space.owner).select('firstName').lean(),
  ]);
  const isViewer = (id?: Types.ObjectId | null) => Boolean(id && String(id) === viewerId);
  const who = (id: Types.ObjectId, name: string) => (isViewer(id) ? 'You' : name);

  const courses = space.courses.map((course) => ({
    id: String(course._id),
    title: course.title,
    code: course.code,
    lecturer: course.lecturer ?? '',
    materials: [...course.materials]
      // An upload still in progress only shows to the person uploading it
      .filter((material) => material.status !== 'uploading' || isViewer(material.uploadedBy))
      .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime())
      .map((material) => ({
        id: String(material._id),
        title: material.title,
        fileType: material.fileType,
        uploadedBy: who(material.uploadedBy, material.uploadedByName),
        uploadedAt: material.uploadedAt.toISOString(),
        size: material.size ?? 0,
        // "ready" can be opened; "legacy" was added by name only, before uploads
        status: material.status ?? 'legacy',
        hasFile: Boolean(material.material),
        kind: material.kind ?? 'material',
        lecturer: material.lecturer ?? '',
        year: material.year ?? '',
      })),
  }));

  const recentlyShared = courses
    .flatMap((course) => course.materials)
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .slice(0, RECENT_LIMIT);

  const memberList = members
    .filter((member) => member.status === 'invited' || member.user)
    .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role] || b.joinedAt.getTime() - a.joinedAt.getTime())
    .map((member) => ({
      id: String(member._id),
      name: member.status === 'invited' ? (member.email ?? '') : fullName(member.user),
      role: member.role,
      ...(isViewer(member.user?._id) && { isYou: true }),
      ...(member.status === 'invited' && { status: 'invited' as const }),
      ...(member.user?.avatar && { avatarUrl: member.user.avatar }),
      joinedAt: member.joinedAt.toISOString(),
    }));

  return {
    id: String(space._id),
    slug: space.slug,
    name: space.name,
    school: space.school,
    memberCount: members.filter((member) => member.status === 'active').length,
    description: space.description,
    imageUrl: space.imageUrl ?? null,
    privacy: space.privacy,
    viewerRole,
    rules: {
      membersCanUpload: space.rules.membersCanUpload,
      membersCanInvite: space.rules.membersCanInvite,
      approveNewMembers: space.rules.approveNewMembers,
      warmups: space.rules.warmups !== false,
    },
    inviteLink: `breedx.org/j/${space.slug}`,
    createdBy: isViewer(space.owner) ? 'You' : (owner?.firstName ?? 'A student'),
    createdAt: space.createdAt.toISOString(),
    activity: {
      scheduleUpdates: space.scheduleUpdates.map((update) => ({
        id: String(update._id),
        kind: update.kind,
        title: update.title,
        detail: update.detail,
        postedBy: update.postedBy,
        at: update.at.toISOString(),
      })),
      recentlyShared,
      upcomingTests: space.upcomingTests
        .filter((test) => test.date.getTime() > Date.now())
        .map((test) => ({
          id: String(test._id),
          title: test.title,
          source: test.source,
          date: test.date.toISOString(),
        })),
      quizActivity: space.quizActivity.map((item) => ({
        id: String(item._id),
        title: item.title,
        detail: item.detail,
        at: item.at.toISOString(),
      })),
    },
    courses,
    members: memberList,
  };
};

// Loads the space and the viewer's active membership; answers 404 otherwise,
// so a space you're not in looks the same as one that doesn't exist
export const loadSpace = async (req: AuthRequest, res: Response) => {
  const userId = req.user!.id;
  const space = await Space.findOne({ slug: String(req.params.slug).toLowerCase() });
  const membership = space
    ? await SpaceMember.findOne({ space: space._id, user: userId, status: 'active' })
    : null;
  if (!space || !membership) {
    sendError(res, 'Space not found', 404);
    return null;
  }
  return { space, membership, userId };
};

const respondSpace = async (res: Response, space: ISpace, userId: string, role: SpaceRole, message?: string, status = 200) =>
  sendSuccess(res, await toViewerSpace(space, userId, role), message, status);

const viewerName = async (userId: string) => {
  const user = await User.findById(userId).select('firstName lastName').lean();
  return user ? `${user.firstName} ${user.lastName ?? ''}`.trim() : 'A student';
};

const fileTypeFor = (value: unknown, title: string): MaterialFileType => {
  if (MATERIAL_FILE_TYPES.includes(value as MaterialFileType)) return value as MaterialFileType;
  const extension = title.split('.').pop()?.toLowerCase() ?? '';
  if (['ppt', 'pptx', 'key'].includes(extension)) return 'ppt';
  if (['doc', 'docx', 'txt', 'rtf', 'odt'].includes(extension)) return 'doc';
  if (['png', 'jpg', 'jpeg', 'webp', 'heic'].includes(extension)) return 'image';
  return 'pdf';
};

// ── Spaces ────────────────────────────────────────────────────────────────────

// GET /api/v1/spaces: the spaces you're in, for the sidebar
export const listSpaces = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const memberships = await SpaceMember.find({ user: req.user!.id, status: 'active' }).sort({ joinedAt: 1 }).lean();
    const spaces = await Space.find({ _id: { $in: memberships.map((m) => m.space) } })
      .select('name slug imageUrl')
      .lean();
    const counts = await SpaceMember.aggregate<{ _id: Types.ObjectId; count: number }>([
      { $match: { space: { $in: spaces.map((s) => s._id) }, status: 'active' } },
      { $group: { _id: '$space', count: { $sum: 1 } } },
    ]);
    const countOf = new Map(counts.map((c) => [String(c._id), c.count]));
    const byId = new Map(spaces.map((s) => [String(s._id), s]));

    sendSuccess(
      res,
      memberships.flatMap((membership) => {
        const space = byId.get(String(membership.space));
        if (!space) return [];
        return [
          {
            id: String(space._id),
            slug: space.slug,
            name: space.name,
            imageUrl: space.imageUrl ?? null,
            role: membership.role,
            memberCount: countOf.get(String(space._id)) ?? 0,
          },
        ];
      })
    );
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces
export const createSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user!.id;
    const name = text(req.body?.name);
    const school = text(req.body?.school);
    const reason = text(req.body?.reason);
    const privacy = text(req.body?.privacy) as SpacePrivacy;

    if (!name || name.length > NAME_MAX) return sendError(res, `Give your space a name up to ${NAME_MAX} characters`, 400);
    if (!school || school.length > SCHOOL_MAX) return sendError(res, 'Enter your school', 400);
    if (reason.length > REASON_MAX) return sendError(res, 'That reason is too long', 400);
    if (!SPACE_PRIVACY.includes(privacy)) return sendError(res, 'Choose who can join', 400);

    const { limits } = await planFor(userId);
    if (limits.spaces !== null) {
      const owned = await Space.countDocuments({ owner: userId });
      if (owned >= limits.spaces) {
        return sendError(
          res,
          `Your plan includes ${limits.spaces} space${limits.spaces === 1 ? '' : 's'}. Upgrade to create more.`,
          403,
          { code: 'PLAN_LIMIT', limit: 'spaces' }
        );
      }
    }

    let space: ISpace | null = null;
    // A clash on the random suffix is rare; try a few times
    for (let attempt = 0; attempt < 5 && !space; attempt++) {
      try {
        space = await Space.create({
          name,
          school,
          reason: reason || undefined,
          privacy,
          slug: `${slugify(name)}-${randomSuffix()}`,
          owner: userId,
          description: '',
        });
      } catch (error) {
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
    if (!space) return sendError(res, "We couldn't create that space. Try again", 500);

    await SpaceMember.create({ space: space._id, user: userId, role: 'owner', status: 'active' });
    chatMemberJoined(userId, String(space._id));
    await respondSpace(res, space, userId, 'owner', 'Space created', 201);
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/spaces/:slug
export const getSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    await respondSpace(res, found.space, found.userId, found.membership.role);
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/spaces/:slug: settings (owner), photo (owner or admin)
export const updateSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    const body = req.body ?? {};
    const settingsKeys = ['name', 'school', 'description', 'privacy', 'rules'].filter((key) => key in body);

    if (settingsKeys.length && membership.role !== 'owner') return sendError(res, 'Only the owner can change settings', 403);
    if ('imageUrl' in body && !canManage(membership.role)) return sendError(res, 'Only the owner and admins can change the photo', 403);

    if ('name' in body) {
      const name = text(body.name);
      if (!name || name.length > NAME_MAX) return sendError(res, `Give your space a name up to ${NAME_MAX} characters`, 400);
      space.name = name;
    }
    if ('school' in body) {
      const school = text(body.school);
      if (!school || school.length > SCHOOL_MAX) return sendError(res, 'Enter your school', 400);
      space.school = school;
    }
    if ('description' in body) {
      const description = typeof body.description === 'string' ? body.description.trim() : '';
      if (description.length > DESCRIPTION_MAX) return sendError(res, `Keep the description under ${DESCRIPTION_MAX} characters`, 400);
      space.description = description;
    }
    if ('privacy' in body) {
      if (!SPACE_PRIVACY.includes(body.privacy)) return sendError(res, 'Choose who can join', 400);
      space.privacy = body.privacy;
    }
    if ('rules' in body && body.rules && typeof body.rules === 'object') {
      for (const key of ['membersCanUpload', 'membersCanInvite', 'approveNewMembers', 'warmups'] as const) {
        if (typeof body.rules[key] === 'boolean') space.rules[key] = body.rules[key];
      }
    }
    if ('imageUrl' in body) {
      if (body.imageUrl !== null && !isImage(body.imageUrl)) return sendError(res, 'Use a JPG, PNG or WebP photo', 400);
      space.imageUrl = body.imageUrl;
    }

    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Space updated');
    void notifySpace(space, userId, {
      kind: 'space-updated',
      title: (who) =>
        'imageUrl' in body && !settingsKeys.length
          ? `${who} changed the photo of ${space.name}`
          : `${who} updated ${space.name}`,
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug
export const deleteSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    if (found.membership.role !== 'owner') return sendError(res, 'Only the owner can delete this space', 403);
    // Told before the members are gone; the link then just says it's not there
    await notifySpace(found.space, found.userId, {
      kind: 'space-deleted',
      title: (who) => `${who} deleted ${found.space.name}`,
      body: 'Its courses, materials and schedule are gone.',
    });
    await Promise.all([
      SpaceMember.deleteMany({ space: found.space._id }),
      ScheduleEntry.deleteMany({ space: found.space._id }),
      Announcement.deleteMany({ space: found.space._id }),
      found.space.deleteOne(),
      chatSpaceDeleted(String(found.space._id)),
    ]);
    sendSuccess(res, null, 'Space deleted');
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces/:slug/leave
export const leaveSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    if (found.membership.role === 'owner') return sendError(res, 'Owners delete the space instead of leaving it', 400);
    await Promise.all([
      found.membership.deleteOne(),
      // Their private study timetable goes with them
      ScheduleEntry.deleteMany({ space: found.space._id, kind: 'study', owner: found.userId }),
    ]);
    chatMemberLeft(found.userId, String(found.space._id));
    sendSuccess(res, null, 'You left the space');
    void notifySpace(found.space, found.userId, {
      kind: 'space-left',
      title: (who) => `${who} left ${found.space.name}`,
      tab: 'members',
    });
  } catch (error) {
    next(error);
  }
};

// ── Joining ───────────────────────────────────────────────────────────────────

// GET /api/v1/spaces/invite/:code: what you see before joining
export const previewInvite = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const space = await Space.findOne({ slug: String(req.params.code).toLowerCase() });
    if (!space) return sendError(res, 'No space matches that link', 404);
    const [members, owner, mine] = await Promise.all([
      activeMembers(space._id),
      User.findById(space.owner).select('firstName').lean(),
      SpaceMember.exists({ space: space._id, user: req.user!.id, status: 'active' }),
    ]);
    const active = members
      .filter((member) => member.status === 'active' && member.user)
      .sort((a, b) => ROLE_RANK[a.role] - ROLE_RANK[b.role]);

    sendSuccess(res, {
      slug: space.slug,
      name: space.name,
      school: space.school,
      memberCount: active.length,
      createdBy: String(space.owner) === req.user!.id ? 'You' : (owner?.firstName ?? 'A student'),
      createdAt: space.createdAt.toISOString(),
      isMember: Boolean(mine),
      members: active.slice(0, 3).map((member) => ({
        id: String(member._id),
        name: fullName(member.user),
        role: member.role,
        ...(member.user?.avatar && { avatarUrl: member.user.avatar }),
        joinedAt: member.joinedAt.toISOString(),
      })),
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/spaces/public/:code — no sign-in. What a shared invite link
// shows before anyone joins (link previews, the invite page): no member list,
// only the creator and the names and photos of a few members.
export const publicInvite = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const code = String(req.params.code).toLowerCase();
    if (!/^[a-z0-9-]{3,80}$/.test(code)) return sendError(res, 'No space matches that link', 404);
    const space = await Space.findOne({ slug: code }).select('slug name school imageUrl owner courses createdAt').lean();
    if (!space) return sendError(res, 'No space matches that link', 404);
    const [members, owner] = await Promise.all([
      activeMembers(space._id as Types.ObjectId),
      User.findById(space.owner).select('firstName lastName avatar').lean(),
    ]);
    const active = members.filter((member) => member.status === 'active' && member.user);
    res.set('Cache-Control', 'public, max-age=300');
    sendSuccess(res, {
      slug: space.slug,
      name: space.name,
      school: space.school,
      imageUrl: space.imageUrl ?? null,
      memberCount: active.length,
      courseCount: space.courses?.length ?? 0,
      createdBy: owner ? `${owner.firstName} ${owner.lastName ?? ''}`.trim() : null,
      creatorAvatarUrl: owner?.avatar ?? null,
      createdAt: space.createdAt,
      faces: active.slice(0, 4).map((member) => ({
        name: fullName(member.user),
        avatarUrl: member.user?.avatar ?? null,
      })),
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces/invite/:code/join
export const joinSpace = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user!.id;
    const space = await Space.findOne({ slug: String(req.params.code).toLowerCase() });
    if (!space) return sendError(res, 'No space matches that link', 404);

    const existing = await SpaceMember.findOne({ space: space._id, user: userId });
    if (existing?.status === 'active') return respondSpace(res, space, userId, existing.role, "You're already in this space");

    const user = await User.findById(userId).select('email').lean();
    // An email invite becomes the membership; otherwise add a new one
    const invite = user && (await SpaceMember.findOne({ space: space._id, email: user.email, status: 'invited' }));
    let membership: ISpaceMember;
    if (invite) {
      invite.user = new Types.ObjectId(userId);
      invite.email = undefined;
      invite.status = 'active';
      invite.joinedAt = new Date();
      membership = await invite.save();
    } else {
      membership = await SpaceMember.create({ space: space._id, user: userId, role: 'member', status: 'active' });
    }
    chatMemberJoined(userId, String(space._id));
    await respondSpace(res, space, userId, membership.role, `You joined ${space.name}`, 201);

    // Owners and admins hear about new members, a day's worth in one notification
    const name = await viewerName(userId);
    const managers = await SpaceMember.find({ space: space._id, status: 'active', role: { $in: ['owner', 'admin'] } }).lean();
    void notify(
      managers.map((manager) => manager.user!).filter((user) => user && String(user) !== userId),
      {
        category: 'spaces',
        kind: 'space-joined',
        title: '',
        link: `/classes/${space.slug}?tab=members`,
        image: space.imageUrl ?? null,
        group: {
          key: `space-joined:${space._id}`,
          title: (count) => (count === 1 ? `${name} joined ${space.name}` : `${count} people joined ${space.name}`),
        },
      },
      { push: true }
    );
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return sendError(res, "You're already in this space", 409);
    next(error);
  }
};

// ── Members ───────────────────────────────────────────────────────────────────

// POST /api/v1/spaces/:slug/invites { emails }
/**
 * An invite reaches people with an account under the bell, by push and by
 * email; people without one get an email inviting them to sign up and join.
 */
const tellInvited = async (
  space: { _id: Types.ObjectId; name: string; slug: string; imageUrl?: string | null },
  inviterId: string,
  emails: string[],
  users: { _id: Types.ObjectId; email: string }[]
) => {
  try {
    const inviter = await viewerName(inviterId);
    const title = `${inviter} invited you to ${space.name}`;
    const body = 'Join to see its timetable, materials and quizzes.';
    const members = users.filter((user) => emails.includes(user.email));
    await notify(
      members.map((user) => user._id),
      { category: 'spaces', kind: 'space-invite', title, body, link: `/j/${space.slug}`, image: space.imageUrl ?? null },
      { push: true, email: { action: 'Join the space' } }
    );
    const memberEmails = new Set(members.map((user) => user.email));
    await Promise.all(
      emails
        .filter((email) => !memberEmails.has(email))
        .map((email) =>
          sendNotificationEmail(email, {
            firstName: 'there',
            heading: title,
            body: `${body} BreedX turns your course materials into explanations, quizzes and flashcards.`,
            action: 'Join on BreedX',
            url: `${env.APP_URL}/j/${space.slug}`,
            reason: 'space invite',
          }).catch((error) => console.error('Invite email failed:', error))
        )
    );
  } catch (error) {
    console.error('Telling invited people failed:', error);
  }
};

export const inviteMembers = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role) && !space.rules.membersCanInvite) {
      return sendError(res, 'Only the owner and admins can invite people', 403);
    }

    const emails: string[] = Array.isArray(req.body?.emails)
      ? [...new Set<string>(req.body.emails.map((e: unknown) => text(e).toLowerCase()))]
      : [];
    if (!emails.length || emails.length > INVITES_MAX) return sendError(res, `Add between 1 and ${INVITES_MAX} emails`, 400);
    if (emails.some((email) => !EMAIL_REGEX.test(email))) return sendError(res, 'One of those emails is not valid', 400);

    // Skip people who are already in the space
    const users = await User.find({ email: { $in: emails } }).select('email').lean();
    const joined = await SpaceMember.find({ space: space._id, user: { $in: users.map((u) => u._id) }, status: 'active' }).lean();
    const joinedEmails = new Set(
      users.filter((u) => joined.some((m) => String(m.user) === String(u._id))).map((u) => u.email)
    );

    const invited = emails.filter((email) => !joinedEmails.has(email));
    const results = await Promise.all(
      invited.map((email) =>
        SpaceMember.updateOne(
          { space: space._id, email },
          { $setOnInsert: { space: space._id, email, role: 'member', status: 'invited', joinedAt: new Date() } },
          { upsert: true }
        )
      )
    );
    await respondSpace(res, space, userId, membership.role, 'Invites saved');

    // Tell only people invited just now, so asking again doesn't spam them
    const fresh = invited.filter((_, index) => results[index].upsertedCount > 0);
    if (fresh.length) void tellInvited(space, userId, fresh, users);
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/spaces/:slug/members/:memberId { role }
export const setMemberRole = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (membership.role !== 'owner') return sendError(res, 'Only the owner can change roles', 403);
    const role = req.body?.role;
    if (role !== 'admin' && role !== 'member') return sendError(res, 'Choose admin or member', 400);
    if (!isId(req.params.memberId)) return sendError(res, 'Member not found', 404);

    const target = await SpaceMember.findOne({ _id: req.params.memberId, space: space._id, status: 'active' });
    if (!target || target.role === 'owner') return sendError(res, 'Member not found', 404);
    target.role = role;
    await target.save();
    if (target.user) chatMemberChanged(String(target.user), String(space._id));
    await respondSpace(res, space, userId, membership.role, 'Role updated');
    const promoted = target.user ? await User.findById(target.user).select('firstName lastName').lean() : null;
    void notifySpace(space, userId, {
      kind: 'space-role',
      title: (who) =>
        role === 'admin'
          ? `${who} made ${promoted ? fullName(promoted) : 'a member'} an admin`
          : `${promoted ? fullName(promoted) : 'A member'} is no longer an admin`,
      tab: 'members',
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug/members/:memberId: remove someone or cancel an invite
export const removeMember = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role)) return sendError(res, 'Only the owner and admins can remove people', 403);
    if (!isId(req.params.memberId)) return sendError(res, 'Member not found', 404);

    const target = await SpaceMember.findOne({ _id: req.params.memberId, space: space._id });
    if (!target || target.role === 'owner' || String(target._id) === String(membership._id)) {
      return sendError(res, 'Member not found', 404);
    }
    // Admins can only remove plain members
    if (membership.role === 'admin' && target.role === 'admin') return sendError(res, 'Only the owner can remove an admin', 403);
    await Promise.all([
      target.deleteOne(),
      target.user ? ScheduleEntry.deleteMany({ space: space._id, kind: 'study', owner: target.user }) : null,
    ]);
    if (target.user) chatMemberLeft(String(target.user), String(space._id));
    await respondSpace(res, space, userId, membership.role, 'Member removed');
    if (target.status === 'active' && target.user) {
      const gone = await User.findById(target.user).select('firstName lastName').lean();
      void notifySpace(
        space,
        userId,
        {
          kind: 'space-member-removed',
          title: (who) => `${who} removed ${gone ? fullName(gone) : 'a member'} from ${space.name}`,
          tab: 'members',
        },
        [target.user]
      );
    }
  } catch (error) {
    next(error);
  }
};

// ── Courses and materials ─────────────────────────────────────────────────────

const courseLabel = (course: { code?: string; title: string }) => course.code || course.title;

const LECTURER_MAX = 120;

const courseValues = (body: Record<string, unknown>) => {
  const title = text(body.title);
  const code = text(body.code).toUpperCase();
  const lecturer = text(body.lecturer);
  if (!title || title.length > COURSE_TITLE_MAX) return { error: 'Give the course a title' };
  if (code.length > COURSE_CODE_MAX) return { error: 'That course code is too long' };
  if (lecturer.length > LECTURER_MAX) return { error: "That lecturer's name is too long" };
  return { title, code, lecturer };
};

// POST /api/v1/spaces/:slug/courses
export const createCourse = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role)) return sendError(res, 'Only the owner and admins can add courses', 403);
    const values = courseValues(req.body ?? {});
    if ('error' in values) return sendError(res, values.error!, 400);
    space.courses.unshift({ title: values.title, code: values.code, lecturer: values.lecturer, materials: [] });
    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Course added', 201);
    void notifySpace(space, userId, {
      kind: 'space-course',
      title: (who) => `${who} added the course ${courseLabel(values)}`,
      body: values.lecturer ? `${values.title} · ${values.lecturer}` : values.title,
      tab: 'courses',
    });
  } catch (error) {
    next(error);
  }
};

// PATCH /api/v1/spaces/:slug/courses/:courseId
export const updateCourse = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role)) return sendError(res, 'Only the owner and admins can edit courses', 403);
    const course = isId(req.params.courseId) ? space.courses.id(req.params.courseId) : null;
    if (!course) return sendError(res, 'Course not found', 404);
    const values = courseValues(req.body ?? {});
    if ('error' in values) return sendError(res, values.error!, 400);
    course.title = values.title;
    course.code = values.code;
    course.lecturer = values.lecturer;
    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Course updated');
    void notifySpace(space, userId, {
      kind: 'space-course',
      title: (who) => `${who} updated ${courseLabel(course)}`,
      body: course.lecturer ? `${course.title} · ${course.lecturer}` : course.title,
      tab: 'courses',
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug/courses/:courseId
export const deleteCourse = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role)) return sendError(res, 'Only the owner and admins can delete courses', 403);
    const course = isId(req.params.courseId) ? space.courses.id(req.params.courseId) : null;
    if (!course) return sendError(res, 'Course not found', 404);
    // Its timetable entries go with it
    await ScheduleEntry.deleteMany({ space: space._id, course: course._id });
    const removed = courseLabel(course);
    course.deleteOne();
    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Course deleted');
    void notifySpace(space, userId, {
      kind: 'space-course',
      title: (who) => `${who} removed the course ${removed}`,
      tab: 'courses',
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/spaces/:slug/materials { courseIds, files: [{ title, fileType }] }
export const addMaterials = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    if (!canManage(membership.role) && !space.rules.membersCanUpload) {
      return sendError(res, 'Only the owner and admins can add materials here', 403);
    }

    const courseIds: unknown[] = Array.isArray(req.body?.courseIds) ? req.body.courseIds : [];
    const files: unknown[] = Array.isArray(req.body?.files) ? req.body.files : [];
    const courses = courseIds.filter(isId).map((id) => space.courses.id(id)).filter((c) => c !== null);
    if (!courses.length) return sendError(res, 'Choose at least one course', 400);
    if (!files.length || files.length > UPLOAD_MAX) return sendError(res, `Add between 1 and ${UPLOAD_MAX} files`, 400);

    const parsed = files.map((file) => {
      const raw = (file ?? {}) as Record<string, unknown>;
      const title = text(raw.title);
      return { title, fileType: fileTypeFor(raw.fileType, title) };
    });
    if (parsed.some((file) => !file.title || file.title.length > MATERIAL_TITLE_MAX)) {
      return sendError(res, 'Each file needs a name', 400);
    }

    const name = await viewerName(userId);
    const now = new Date();
    for (const course of courses) {
      for (const file of parsed) {
        course.materials.push({ ...file, uploadedBy: new Types.ObjectId(userId), uploadedByName: name, uploadedAt: now });
      }
    }
    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Materials added', 201);

    // Everyone else in the space sees new materials under the bell
    const members = await SpaceMember.find({ space: space._id, status: 'active', user: { $ne: new Types.ObjectId(userId) } }).lean();
    const courseNames = courses.map((course) => course.code || course.title).join(', ');
    void notify(
      members.map((member) => member.user!).filter(Boolean),
      {
        category: 'spaces',
        kind: 'space-materials',
        title: '',
        link: `/classes/${space.slug}?tab=materials`,
        image: space.imageUrl ?? null,
        group: {
          key: `space-materials:${space._id}`,
          title: (count) =>
            count === 1
              ? `${name} added ${parsed.length === 1 ? parsed[0].title : `${parsed.length} files`} to ${courseNames}`
              : `New materials in ${space.name}`,
          body: (count) => (count === 1 ? space.name : `${count} uploads today`),
        },
      },
      { push: true }
    );
  } catch (error) {
    next(error);
  }
};

const findMaterial = (space: ISpace, materialId: string) => {
  for (const course of space.courses) {
    const material = course.materials.id(materialId);
    if (material) return material;
  }
  return null;
};

// PATCH /api/v1/spaces/:slug/materials/:materialId { title }
export const renameMaterial = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    const material = isId(req.params.materialId) ? findMaterial(space, req.params.materialId) : null;
    if (!material) return sendError(res, 'Material not found', 404);
    if (!canManage(membership.role) && String(material.uploadedBy) !== userId) {
      return sendError(res, 'You can only rename materials you added', 403);
    }
    const title = text(req.body?.title);
    if (!title || title.length > MATERIAL_TITLE_MAX) return sendError(res, 'Give the material a name', 400);
    material.title = title;
    // Past questions can also fix their lecturer and year
    if (typeof req.body?.lecturer === 'string') material.lecturer = text(req.body.lecturer).slice(0, LECTURER_MAX);
    if (typeof req.body?.year === 'string') material.year = text(req.body.year).slice(0, 20);
    await space.save();
    await respondSpace(res, space, userId, membership.role, 'Material renamed');
    const pastQuestion = material.kind === 'past-question';
    void notifySpace(space, userId, {
      kind: pastQuestion ? 'space-past-question' : 'space-materials',
      title: (who) => `${who} renamed a ${pastQuestion ? 'past question' : 'file'} to ${title}`,
      tab: pastQuestion ? 'past questions' : 'courses',
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/v1/spaces/:slug/materials/:materialId
export const removeMaterial = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const found = await loadSpace(req, res);
    if (!found) return;
    const { space, membership, userId } = found;
    const material = isId(req.params.materialId) ? findMaterial(space, req.params.materialId) : null;
    if (!material) return sendError(res, 'Material not found', 404);
    if (!canManage(membership.role) && String(material.uploadedBy) !== userId) {
      return sendError(res, 'You can only remove materials you added', 403);
    }
    const stored = material.material;
    // A failed upload cleaning up after itself isn't news
    const finished = material.status !== 'uploading';
    const removedTitle = material.title;
    const removedPast = material.kind === 'past-question';
    material.deleteOne();
    await space.save();
    // The file goes too, unless a library or another course still has it
    if (stored) void releaseMaterials([stored]).catch((error) => console.error('Releasing a material failed:', error));
    await respondSpace(res, space, userId, membership.role, 'Material removed');
    if (finished) {
      void notifySpace(space, userId, {
        kind: removedPast ? 'space-past-question' : 'space-materials',
        title: (who) => `${who} removed ${removedTitle}`,
        tab: removedPast ? 'past questions' : 'courses',
      });
    }
  } catch (error) {
    next(error);
  }
};
