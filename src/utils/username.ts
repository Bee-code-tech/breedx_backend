import crypto from 'crypto';
import env from '../config/env';

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 20;
/** How long after a change before the next one. The first pick is free. */
export const USERNAME_CHANGE_DAYS = 30;

// What a username may hold: ASCII letters (either case), numbers, "_", "." and
// emoji. Other scripts are left out on purpose: letters like Cyrillic "а" look
// identical to "a" and would let someone pass for a classmate or for staff.
const EMOJI_PART =
  '\\p{Extended_Pictographic}\\u{1F3FB}-\\u{1F3FF}\\u{1F1E6}-\\u{1F1FF}\\u{FE0F}\\u{20E3}\\u{E0020}-\\u{E007F}';
const ALLOWED = new RegExp(`^[A-Za-z0-9_.${EMOJI_PART}\\u{200D}]+$`, 'u');
// Joiners only belong inside emoji (👩‍💻), never next to letters
const LONE_JOINER = /(^|[^\p{Extended_Pictographic}\u{FE0F}\u{1F3FB}-\u{1F3FF}])\u{200D}|\u{200D}(?!\p{Extended_Pictographic})/u;
/** A handle inside text, e.g. "@Tobi_✨". Shared with mentions. */
export const HANDLE_CHARS = `A-Za-z0-9_.${EMOJI_PART}\\u{200D}`;

// Names that could pass for staff or the app itself
const RESERVED = new Set([
  'admin', 'administrator', 'breedx', 'breedxai', 'breedx_ai', 'support', 'help', 'staff', 'team', 'official',
  'moderator', 'mod', 'system', 'root', 'null', 'undefined', 'everyone', 'here', 'all', 'me', 'you', 'anonymous',
  'vega', 'lyra', 'orion', 'polaris', 'tutor', 'bot', 'api', 'www', 'mail', 'info', 'security', 'billing',
]);

export type UsernameProblem = 'short' | 'long' | 'characters' | 'reserved';

/** As typed, cleaned: one Unicode form, trimmed, a leading "@" dropped. Case is kept. */
export const normalizeUsername = (value: unknown): string =>
  typeof value === 'string' ? value.normalize('NFC').trim().replace(/^@+/, '') : '';

/**
 * What uniqueness and @mentions compare: lowercase, without emoji style marks,
 * so "Tobi" and "tobi", or "❤️" and "❤", count as the same name.
 */
export const usernameKey = (username: string): string =>
  username.normalize('NFC').replace(/\u{FE0F}/gu, '').toLowerCase();

const graphemes = (value: string) => {
  const Segmenter = (Intl as unknown as { Segmenter?: new (l?: string, o?: object) => { segment: (s: string) => Iterable<unknown> } }).Segmenter;
  return Segmenter ? [...new Segmenter(undefined, { granularity: 'grapheme' }).segment(value)].length : [...value].length;
};

export const usernameProblem = (username: string): UsernameProblem | null => {
  const length = graphemes(username);
  if (length < USERNAME_MIN) return 'short';
  // Emoji can be many code points each; cap the raw size too
  if (length > USERNAME_MAX || username.length > USERNAME_MAX * 6) return 'long';
  if (!ALLOWED.test(username) || LONE_JOINER.test(username)) return 'characters';
  // At least one letter or number, so it can be read and @mentioned
  if (!/[A-Za-z0-9]/.test(username)) return 'characters';
  if (/^\.|\.$|\.\./.test(username)) return 'characters';
  // "Admin✅" or "b.r.e.e.d.x" still read as the names they copy
  const bare = username.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (RESERVED.has(bare) || bare.startsWith('breedx')) return 'reserved';
  return null;
};

export const USERNAME_MESSAGES: Record<UsernameProblem | 'taken', string> = {
  short: `Use at least ${USERNAME_MIN} characters`,
  long: `Use ${USERNAME_MAX} characters or fewer`,
  characters: 'Use letters, numbers, "_", "." or emoji, with at least one letter or number',
  reserved: "That username isn't available",
  taken: 'That username is taken',
};

/**
 * A public address for someone's photo, for <img> tags and notifications.
 * The version changes with the photo, so browsers can cache it for good.
 */
export const avatarUrlOf = (user: { _id: unknown; avatar?: string | null }): string | null => {
  const raw = typeof user.avatar === 'string' ? user.avatar.trim() : '';
  if (!raw) return null;
  // External photos (e.g. Google profile pictures) already have a public URL
  if (/^https?:\/\//i.test(raw)) return raw;
  const version = crypto
    .createHash('sha1')
    .update(`${raw.length}:${raw.slice(-96)}`)
    .digest('hex')
    .slice(0, 10);
  return `${env.API_URL}/api/v1/users/${String(user._id)}/avatar?v=${version}`;
};
