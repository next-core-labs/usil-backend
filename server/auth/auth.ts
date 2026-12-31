import crypto from 'crypto';
import { fs } from '../shared/data-fs.ts';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';
import { AVATAR_MAX_BYTES, dataUrlProblem, removeAvatarFiles, resolveUserAvatar, saveUpload } from './avatar';
import { clientIp, createSlidingWindowLimiter, normalizeSaudiMobile } from '../shared/booking-guards';
import { FOUNDER_ADMIN_EMAIL, isDummyEmail, purgeLiveDummyData, wipeAllVendorsAndDummyMedia } from './dummy-accounts';
import { readJsonFile, writeJsonFile } from '../shared/json-file';
import {
  hasMailConfig,
  notifyPasswordChanged,
  sendPasswordResetEmail,
  sendVerificationEmail,
} from '../shared/optional-mail';
import { emptyVendorSocials, type VendorSocials } from '../vendors/vendor-socials';
import { isAccountRole, isVendorSupervisor, roleAllowed, type AccountRole } from './roles';
import { LEGACY_SESSION_TTL_MS, sessionExpired, sessionUserId, type SessionRow } from './session-rows';
export type { AccountRole } from './roles';
import {
  EMAIL_RESEND_FALLBACK,
  EMAIL_RESEND_LIMIT,
  EMAIL_RESEND_SENT,
  EMAIL_RESEND_WINDOW_MS,
  EMAIL_VERIFY_ALREADY,
  EMAIL_VERIFY_ATTEMPT_LIMIT,
  EMAIL_VERIFY_ATTEMPT_RATE,
  EMAIL_VERIFY_ATTEMPT_WINDOW_MS,
  EMAIL_VERIFY_EMPTY,
  EMAIL_VERIFY_EXPIRED,
  EMAIL_VERIFY_INVALID,
  EMAIL_VERIFY_NOT_FOUND,
  EMAIL_VERIFY_RATE,
  EMAIL_VERIFY_SUCCESS,
  EMAIL_VERIFY_TTL_MS,
  generateEmailVerifyToken,
  generateSixDigitCode,
  hashVerifyValue,
  isEmailVerificationExpired,
  isSixDigitCode,
  isStoredEmailVerified,
  needsEmailVerification,
  verifyValueMatches,
} from './email-verification';

export type PublicUser = {
  id: string;
  name: string;
  email: string;
  phone: string;
  role: AccountRole;
  avatarUrl: string;
  emailVerified: boolean;
  socials?: VendorSocials;
};

/** An admin removed the account, or its owner did from inside the app. */
export type AccountDeletedBy = 'admin' | 'self';

type StoredUser = Omit<PublicUser, 'emailVerified'> & {
  passwordHash: string;
  avatarUrl?: string;
  socials?: VendorSocials;
  emailVerified?: boolean;
  emailVerifyCodeHash?: string;
  emailVerifyExpiresAt?: number;
  emailVerifyTokenHash?: string;
  /** Password-reset code: only its scrypt hash is stored, never the code. */
  passwordResetCodeHash?: string;
  passwordResetExpiresAt?: number;
  passwordResetAttempts?: number;
};

/**
 * Host-only session cookie: usil.app, owner.usil.app and vendor.usil.app each
 * keep their own sign-in. The old `midyaf_sid` was scoped to `.usil.app`, so one
 * browser shared a single session across all three — signing in as the owner on
 * the console showed the owner inside the store, and the reverse. It is never
 * read again, only expired (`expireLegacySessionCookie`).
 */
const COOKIE = 'usil_sid';
/** A code younger than this is reused at sign-in instead of mailing another. */
const LOGIN_CODE_REUSE_MS = 5 * 60 * 1000;
const EMAIL_CODE_ALREADY_SENT = 'أرسلنا رمز التأكيد إلى بريدك قبل قليل. إذا ما وصلك، تحقق من مجلد الرسائل غير المرغوب فيها أو اطلب رمزاً جديداً.';
const LEGACY_COOKIE = 'midyaf_sid';
const LEGACY_COOKIE_DOMAIN = '.usil.app';

function usersFile(dataDir: string) {
  return path.join(dataDir, 'users.json');
}

function sessionsFile(dataDir: string) {
  return path.join(dataDir, 'sessions.json');
}

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits as ASCII, so «٠٥٥…» is the same number as «055…». */
function asciiDigits(raw: string): string {
  return String(raw || '').replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) & 0xf));
}

export function normalizePhone(raw: string): string {
  let digits = asciiDigits(raw).replace(/[^\d]/g, '');
  if (digits.startsWith('00966')) digits = digits.slice(2);
  if (digits.startsWith('966') && digits.length >= 12) return `0${digits.slice(3)}`;
  if (digits.startsWith('5') && digits.length === 9) return `0${digits}`;
  return digits;
}

export function normalizeEmail(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

export function hashPassword(password: string, salt = crypto.randomBytes(16).toString('hex')): string {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const next = crypto.scryptSync(password, salt, 64).toString('hex');
  if (next.length !== hash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(next, 'hex'));
}

function readJson<T>(file: string, fallback: T): T {
  return readJsonFile(file, fallback);
}

function writeJson(file: string, value: unknown) {
  writeJsonFile(file, value);
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function cookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === '0') return false;
  if (process.env.COOKIE_SECURE === '1') return true;
  return isProduction();
}

/** `usr-<timestamp>` alone collided when two accounts were created in the same millisecond. */
export function newUserId(): string {
  return `usr-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function isFounderEmail(email: string | undefined): boolean {
  return normalizeEmail(email || '') === FOUNDER_ADMIN_EMAIL;
}

/** Roles that manage other accounts. Only `admin` may grant, revoke or edit them. */
function isPrivilegedRole(role: string | undefined): boolean {
  return role === 'admin' || role === 'accounts_manager';
}

/**
 * No Domain attribute unless COOKIE_DOMAIN explicitly asks for one: a cookie
 * shared across subdomains would share one sign-in between the store and the
 * consoles again.
 */
function cookieDomain(): string | undefined {
  const explicit = String(process.env.COOKIE_DOMAIN || '').trim();
  if (!explicit || explicit === '0' || explicit.toLowerCase() === 'none') return undefined;
  return explicit;
}

const COOKIE_DAY_SEC = 60 * 60 * 24;
const COOKIE_REMEMBER_MAX_AGE = COOKIE_DAY_SEC * 30;
const COOKIE_SHORT_MAX_AGE = COOKIE_DAY_SEC;
const COOKIE_DEFAULT_MAX_AGE = COOKIE_DAY_SEC * 7;

function parseRemember(value: unknown): boolean {
  return value === true || value === 'true' || value === 1 || value === '1';
}

function sessionMaxAge(remember?: boolean): number {
  return remember === true ? COOKIE_REMEMBER_MAX_AGE : remember === false ? COOKIE_SHORT_MAX_AGE : COOKIE_DEFAULT_MAX_AGE;
}

function setSessionCookie(res: Response, token: string, remember?: boolean) {
  const maxAge = sessionMaxAge(remember);
  const parts = [
    `${COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  const domain = cookieDomain();
  if (domain) parts.push(`Domain=${domain}`);
  if (cookieSecure()) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response) {
  const parts = [`${COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  const domain = cookieDomain();
  if (domain) parts.push(`Domain=${domain}`);
  if (cookieSecure()) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/** Delete the old shared `midyaf_sid`, both its `.usil.app` and any host-only copy. */
function legacyCookieExpiries(): string[] {
  const base = [`${LEGACY_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (cookieSecure()) base.push('Secure');
  return [[...base, `Domain=${LEGACY_COOKIE_DOMAIN}`].join('; '), base.join('; ')];
}

/**
 * Middleware: any request still carrying the old shared cookie gets it expired.
 * It is never trusted as a session, so that browser signs in once more — on
 * each site separately from now on.
 */
export function expireLegacySessionCookie(req: Request, res: Response, next: NextFunction) {
  if (parseCookies(req)[LEGACY_COOKIE] !== undefined) {
    for (const header of legacyCookieExpiries()) res.append('Set-Cookie', header);
  }
  next();
}

const FORGOT_LIMIT = 5;
const FORGOT_WINDOW_MS = 15 * 60 * 1000;
/**
 * Password guessing guard. Keyed per IP+email so one attacker cannot lock a
 * victim out of their own account by burning the shared IP budget, and set well
 * above what a person mistyping their own password would ever hit.
 */
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/**
 * Second guard keyed on the email alone, because rotating IPs resets the
 * IP+email budget. The ceiling is a trade-off: low enough to stop a distributed
 * guess run, high enough that a person mistyping never meets it and locking a
 * victim out takes a sustained, deliberate flood rather than a few requests.
 */
const LOGIN_ACCOUNT_LIMIT = 30;
const LOGIN_RATE_LIMIT = 'حدّ محاولات الدخول. انتظر 15 دقيقة ثم أعد المحاولة.';
/** One answer for unknown email, wrong phone and wrong password — no account probing. */
const LOGIN_INVALID = 'بيانات الدخول غير صحيحة. تحقق من البريد والرقم السري.';
/** Checked only when a password is set, so older shorter passwords still log in. */
const PASSWORD_MIN_LENGTH = 8;
const WEAK_PASSWORD = `الرقم السري ضعيف. استخدم ${PASSWORD_MIN_LENGTH} خانات على الأقل.`;
const RESET_RATE_LIMIT = 'حدّ المحاولات. انتظر 15 دقيقة ثم أعد المحاولة.';
const RESET_SUCCESS = 'تم تغيير الرقم السري. ادخل الآن.';
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;
const RESET_EMAIL_REQUIRED = 'أدخل بريداً إلكترونياً صحيحاً.';
/** Same wording whether or not the account exists. */
const RESET_REQUEST_SENT = 'إن كان البريد مسجّلاً لدينا فسيصلك رمز استعادة من 6 أرقام، صالح لمدة 15 دقيقة.';
const RESET_REQUEST_FALLBACK = 'البريد غير مفعّل على الخادم المحلي، فالرمز يظهر هنا مرة واحدة للتجربة.';
const RESET_FIELDS_REQUIRED = 'البريد الإلكتروني ورمز الاستعادة والرقم السري الجديد مطلوبة.';
const RESET_CODE_INVALID = 'رمز الاستعادة غير صحيح أو انتهت صلاحيته. اطلب رمزاً جديداً.';
const RESERVED_EMAIL = 'هذا البريد محجوز لإدارة يوصل.';
const BAD_MOBILE = 'اكتب رقم جوال سعودي بصيغة 05xxxxxxxx، أو اتركه فاضي.';
const LOGIN_FIELDS_REQUIRED = 'اكتب بريدك أو رقم جوالك، والرقم السري.';
const NAME_MAX = 80;
const NAME_TOO_LONG = `الاسم طويل — اكتبه في ${NAME_MAX} حرفاً أو أقل.`;
const ADMIN_CONTACT_INVALID = 'اكتب بريداً إلكترونياً صحيحاً ورقم جوال صحيحاً (9 أرقام على الأقل).';

/** Shape check for contacts an admin types in; register already requires the same. */
function isPlausibleContact(email: string, phone: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && phone.replace(/\D/g, '').length >= 9;
}

const FOUNDER_LOCKED = 'حساب الإدارة الرئيسي لا يعدّله إلا صاحبه، وبريده ثابت لا يتغيّر.';
/** Production has no on-screen fallback: the code would prove nothing about the mailbox. */
const EMAIL_UNSENT = 'تعذر إرسال رمز التأكيد إلى بريدك الآن. حاول لاحقاً أو تواصل مع الدعم.';
const PRIVILEGED_ONLY = 'إدارة حسابات المدراء متاحة لمدير كل الحسابات فقط.';
const SELF_ROLE_LOCKED = 'لا يمكنك تغيير صلاحية حسابك.';
export const APPLICANT_LOGIN_REQUIRED = 'البريد أو رقم الجوال مسجّل لحساب موجود. سجّل الدخول بذلك الحساب أولاً ثم أرسل الطلب.';

/** Thrown when a vendor application names someone else's account. */
export class ApplicantAccountConflictError extends Error {
  readonly status = 409;
  constructor() {
    super(APPLICANT_LOGIN_REQUIRED);
  }
}

let warnedNoMail = false;

export function createAuth(dataDir: string, env: NodeJS.ProcessEnv = process.env) {
  if (isProduction() && !hasMailConfig() && !warnedNoMail) {
    warnedNoMail = true;
    console.warn(
      'Mail is not configured (RESEND_API_KEY or SMTP): verification and password-reset codes cannot be delivered, and production never returns them in API responses.',
    );
  }
  const forgotLimiter = createSlidingWindowLimiter(FORGOT_LIMIT, FORGOT_WINDOW_MS);
  const resetLimiter = createSlidingWindowLimiter(FORGOT_LIMIT * 2, FORGOT_WINDOW_MS);
  const loginLimiter = createSlidingWindowLimiter(LOGIN_LIMIT, LOGIN_WINDOW_MS);
  const loginAccountLimiter = createSlidingWindowLimiter(LOGIN_ACCOUNT_LIMIT, LOGIN_WINDOW_MS);
  const selfDeleteLimiter = createSlidingWindowLimiter(LOGIN_LIMIT, LOGIN_WINDOW_MS);
  const resendLimiter = createSlidingWindowLimiter(EMAIL_RESEND_LIMIT, EMAIL_RESEND_WINDOW_MS);
  const verifyAttemptLimiter = createSlidingWindowLimiter(EMAIL_VERIFY_ATTEMPT_LIMIT, EMAIL_VERIFY_ATTEMPT_WINDOW_MS);
  /** Other modules clean up what a deleted account owned (workspace, photos, chats). */
  const userDeletedListeners: Array<(user: PublicUser, by: AccountDeletedBy) => void> = [];
  function onUserDeleted(listener: (user: PublicUser, by: AccountDeletedBy) => void) {
    userDeletedListeners.push(listener);
  }
  /** Why an account can't delete itself yet (orders to deliver, money owed), or null. */
  const selfDeleteChecks: Array<(user: PublicUser) => string | null> = [];
  function onBeforeSelfDelete(check: (user: PublicUser) => string | null) {
    selfDeleteChecks.push(check);
  }

  function publicUser(user: StoredUser): PublicUser {
    const avatarUrl = resolveUserAvatar(dataDir, user);
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      phone: user.phone,
      role: user.role,
      avatarUrl,
      emailVerified: isStoredEmailVerified(user),
      socials: user.role === 'vendor' ? user.socials || emptyVendorSocials() : undefined,
    };
  }

  function issueEmailVerification(user: StoredUser): { code: string; token: string } {
    const code = generateSixDigitCode();
    const token = generateEmailVerifyToken();
    user.emailVerified = false;
    user.emailVerifyCodeHash = hashVerifyValue(code, user.email);
    user.emailVerifyExpiresAt = Date.now() + EMAIL_VERIFY_TTL_MS;
    user.emailVerifyTokenHash = hashVerifyValue(token, user.email);
    return { code, token };
  }

  function clearEmailVerificationSecrets(user: StoredUser) {
    user.emailVerified = true;
    delete user.emailVerifyCodeHash;
    delete user.emailVerifyExpiresAt;
    delete user.emailVerifyTokenHash;
  }

  function clearPasswordReset(user: StoredUser) {
    delete user.passwordResetCodeHash;
    delete user.passwordResetExpiresAt;
    delete user.passwordResetAttempts;
  }

  /**
   * The on-screen code is a local-dev convenience only. In production it would
   * let anyone "verify" an email they don't own, and a verified email unlocks
   * guest orders placed with it — so production just says the mail failed.
   */
  function verificationPayload(emailSent: boolean, code: string, sentMessage: string, devMessage: string) {
    if (emailSent) return { emailSent: true as const, message: sentMessage };
    if (isProduction()) return { emailSent: false as const, message: EMAIL_UNSENT };
    return { emailSent: false as const, message: devMessage, verificationCode: code };
  }

  let dummyPurged = false;
  function seedUsers(): StoredUser[] {
    if (!dummyPurged) {
      purgeLiveDummyData(dataDir);
      wipeAllVendorsAndDummyMedia(dataDir, { once: true });
      dummyPurged = true;
    }
    const file = usersFile(dataDir);
    const existing = readJson<StoredUser[]>(file, []);
    let changed = false;
    for (const user of existing) {
      const avatarUrl = resolveUserAvatar(dataDir, user);
      if (user.avatarUrl !== avatarUrl) {
        user.avatarUrl = avatarUrl;
        changed = true;
      }
    }
    if (changed) writeJson(file, existing);
    return existing;
  }

  seedUsers();
  ensureOwnerAccount();

  /**
   * The founder is the reserved address and, on a host bootstrapped from
   * OWNER_EMAIL, that owner account too: both get the founder's locks (no edits
   * by others, no email change, no delete).
   */
  const ownerEmail = normalizeEmail(env.OWNER_EMAIL || '');
  function isFounderAccount(email: string | undefined): boolean {
    return isFounderEmail(email) || (ownerEmail.includes('@') && normalizeEmail(email || '') === ownerEmail);
  }

  /**
   * The first admin, for a host with no shell to edit users.json on (Cloudflare).
   * With OWNER_EMAIL and OWNER_PASSWORD set, boot creates that admin — but only while
   * no admin exists, so a restart never resets a changed password, and the variables
   * go inert once a real user store with its own admins is in place.
   */
  function ensureOwnerAccount() {
    const email = normalizeEmail(env.OWNER_EMAIL || '');
    const password = String(env.OWNER_PASSWORD || '');
    if (!email && !password) return;
    const users = seedUsers();
    if (users.some((item) => item.role === 'admin')) return;
    if (!email.includes('@') || password.length < PASSWORD_MIN_LENGTH) {
      console.warn('OWNER_EMAIL / OWNER_PASSWORD ignored: needs a valid email and a password of 8+ characters.');
      return;
    }
    // A reserved or dummy address would be refused or purged on the next boot.
    if (isFounderEmail(email) || isDummyEmail(email)) {
      console.warn(`OWNER_EMAIL ignored: ${email} is a reserved address.`);
      return;
    }
    if (users.some((item) => item.email === email)) {
      console.warn(`OWNER_EMAIL ignored: ${email} already has a non-admin account.`);
      return;
    }
    users.push({
      id: newUserId(),
      name: 'مالك يوصل',
      email,
      phone: normalizePhone(env.OWNER_PHONE || ''),
      role: 'admin',
      passwordHash: hashPassword(password),
      avatarUrl: '',
      emailVerified: true,
    });
    saveUsers(users);
    console.log(`Created the owner admin ${email} from OWNER_EMAIL.`);
  }

  function loadUsers(): StoredUser[] {
    return seedUsers();
  }

  function saveUsers(users: StoredUser[]) {
    writeJson(usersFile(dataDir), users);
  }

  function readSessionRows(): Record<string, SessionRow> {
    return readJson<Record<string, SessionRow>>(sessionsFile(dataDir), {});
  }

  /** Live sessions only, as token → user id. */
  function loadSessions(): Record<string, string> {
    const nowMs = Date.now();
    const out: Record<string, string> = {};
    for (const [token, row] of Object.entries(readSessionRows())) {
      const userId = sessionUserId(row);
      if (userId && !sessionExpired(row, nowMs)) out[token] = userId;
    }
    return out;
  }

  /**
   * Writes `sessions` (token → user id), keeping each surviving row's expiry.
   * Tokens left out — and expired rows, which `loadSessions` never returned — are dropped.
   */
  function saveSessions(sessions: Record<string, string>, expiries: Record<string, number> = {}) {
    const previous = readSessionRows();
    const out: Record<string, SessionRow> = {};
    for (const [token, userId] of Object.entries(sessions)) {
      const before = previous[token];
      const kept = before && typeof before === 'object' && before.userId === userId ? before.expiresAt : undefined;
      const expiresAt = expiries[token] ?? kept;
      out[token] = expiresAt ? { userId, expiresAt } : userId;
    }
    writeJson(sessionsFile(dataDir), out);
  }

  function addSession(userId: string, remember?: boolean): string {
    const token = crypto.randomBytes(24).toString('hex');
    const sessions = loadSessions();
    sessions[token] = userId;
    saveSessions(sessions, { [token]: Date.now() + sessionMaxAge(remember) * 1000 });
    return token;
  }

  function pruneDeadAuthArtifacts() {
    const users = readJson<StoredUser[]>(usersFile(dataDir), []);
    const ids = new Set(users.map((user) => user.id));
    let usersChanged = false;
    for (const user of users) {
      const staleVerify =
        isStoredEmailVerified(user) || isEmailVerificationExpired(user.emailVerifyExpiresAt);
      if (
        staleVerify &&
        (user.emailVerifyCodeHash || user.emailVerifyTokenHash || user.emailVerifyExpiresAt)
      ) {
        delete user.emailVerifyCodeHash;
        delete user.emailVerifyTokenHash;
        delete user.emailVerifyExpiresAt;
        usersChanged = true;
      }
    }
    for (const user of users) {
      if (user.passwordResetCodeHash && isEmailVerificationExpired(user.passwordResetExpiresAt)) {
        clearPasswordReset(user);
        usersChanged = true;
      }
    }
    if (usersChanged) writeJson(usersFile(dataDir), users);

    // Expired rows go too, and a pre-expiry row gets one now.
    const rows = readSessionRows();
    const nowMs = Date.now();
    const sessions: Record<string, string> = {};
    const expiries: Record<string, number> = {};
    let changed = false;
    for (const [token, row] of Object.entries(rows)) {
      const userId = sessionUserId(row);
      const dead =
        !token ||
        token.startsWith('diag') ||
        token.length < 16 ||
        !ids.has(userId) ||
        sessionExpired(row, nowMs);
      if (dead) {
        changed = true;
        continue;
      }
      sessions[token] = userId;
      if (typeof row === 'string') {
        expiries[token] = nowMs + LEGACY_SESSION_TTL_MS;
        changed = true;
      }
    }
    if (changed) saveSessions(sessions, expiries);
  }

  pruneDeadAuthArtifacts();

  function attachAvatarFromBody(user: StoredUser, body: any): void {
    const dataUrl = String(body?.avatarDataUrl || body?.avatarUrl || '');
    if (dataUrl.startsWith('data:image/')) {
      const saved = saveUpload(dataDir, `avatar-${user.id}`, dataUrl);
      if (saved) {
        user.avatarUrl = saved;
        return;
      }
    }
    user.avatarUrl = resolveUserAvatar(dataDir, user);
  }

  function userFromRequest(req: Request): PublicUser | null {
    const token = parseCookies(req)[COOKIE];
    if (!token) return null;
    const userId = loadSessions()[token];
    if (!userId) return null;
    const user = loadUsers().find((item) => item.id === userId);
    return user ? publicUser(user) : null;
  }

  function requireRole(roles: AccountRole[], options: RoleGuardOptions = {}) {
    return (req: Request, res: Response, next: NextFunction) => {
      const user = userFromRequest(req);
      if (!user) return res.status(401).json({ success: false, error: 'يلزم تسجيل الدخول.' });
      if (!roleGuardAllows(user.role, roles, options)) {
        return res.status(403).json({ success: false, error: 'ليست لديك صلاحية هذا الإجراء.' });
      }
      (req as Request & { user: PublicUser }).user = user;
      next();
    };
  }

  /**
   * Signing in to an unconfirmed account opens «تأكيد البريد». The sign-up code
   * lives 30 minutes, so by the next sign-in it has usually expired and nothing
   * new was on its way — the customer waited for an email that never came.
   * Send a fresh code, unless one went out in the last few minutes (sign-up
   * followed straight by sign-in), within the same budget as «إعادة الإرسال».
   */
  async function loginVerification(req: Request, user: StoredUser, users: StoredUser[]) {
    const sentRecently = (user.emailVerifyExpiresAt || 0) - Date.now() > EMAIL_VERIFY_TTL_MS - LOGIN_CODE_REUSE_MS;
    if (sentRecently || !resendLimiter.allow(`${clientIp(req)}:${user.email}`)) {
      return { emailSent: true as const, message: EMAIL_CODE_ALREADY_SENT };
    }
    const issued = issueEmailVerification(user);
    saveUsers(users);
    const emailSent = await sendVerificationEmail(user.email, issued.code, issued.token);
    return verificationPayload(emailSent, issued.code, EMAIL_RESEND_SENT, EMAIL_RESEND_FALLBACK);
  }

  async function loginHandler(req: Request, res: Response) {
    try {
      // The identifier is an email, or a Saudi mobile in any common form (05…, +966…, 00966…).
      const identifier = String(req.body?.email || req.body?.identifier || '').trim();
      const byPhone = identifier.includes('@') ? null : normalizeSaudiMobile(normalizePhone(identifier));
      const email = byPhone ? '' : normalizeEmail(identifier);
      const key = byPhone || email;
      const phone = normalizePhone(req.body?.phone || '');
      const password = String(req.body?.password || '');
      if (
        !loginLimiter.allow(`${clientIp(req)}:${key}`) ||
        (key && !loginAccountLimiter.allow(key))
      ) {
        return res.status(429).json({ success: false, error: LOGIN_RATE_LIMIT });
      }
      if (!key || !password || (!byPhone && !email.includes('@'))) {
        return res.status(400).json({ success: false, error: LOGIN_FIELDS_REQUIRED });
      }

      const users = loadUsers();
      const user = byPhone
        ? users.find((item) => item.phone && normalizePhone(item.phone) === byPhone)
        : users.find((item) => item.email === email);
      if (!user) {
        const application = readJson<{ status?: string; email?: string; passwordHash?: string }[]>(
          path.join(dataDir, 'vendor-applications.json'),
          [],
        ).find((row) => row.email === email);
        // The application status is only revealed to someone who knows its password.
        const pending =
          application?.passwordHash && verifyPassword(password, application.passwordHash) ? application : null;
        if (pending?.status === 'pending') {
          return res.status(403).json({
            success: false,
            error: 'طلب انضمامك كمورّد وصل لإدارة يوصل، وتقدر تدخل بعد الموافقة.',
          });
        }
        if (pending?.status === 'rejected') {
          return res.status(403).json({
            success: false,
            error: 'طلب انضمامك كمورّد رُفض. تواصل مع إدارة يوصل.',
          });
        }
        return res.status(401).json({ success: false, error: LOGIN_INVALID });
      }
      const passwordOk = verifyPassword(password, user.passwordHash);
      if (!passwordOk || (phone && normalizePhone(user.phone) !== phone)) {
        return res.status(401).json({ success: false, error: LOGIN_INVALID });
      }

      // Only failures count: a person signing in often must never lock themselves out.
      loginLimiter.reset(`${clientIp(req)}:${key}`);
      loginAccountLimiter.reset(key);
      startSession(res, user.id, parseRemember(req.body?.remember));
      const published = publicUser(user);
      const verification = needsEmailVerification(published) ? await loginVerification(req, user, users) : {};
      res.json({
        success: true,
        user: published,
        needsEmailVerification: needsEmailVerification(published),
        ...verification,
      });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر تسجيل الدخول. حاول مرة أخرى.' });
    }
  }

  async function registerHandler(req: Request, res: Response) {
    try {
      const email = normalizeEmail(req.body?.email || req.body?.identifier);
      // The mobile is optional for a customer account; an email-shaped identifier is never a phone.
      const identifier = String(req.body?.identifier || '');
      const rawPhone = normalizePhone(req.body?.phone || (identifier.includes('@') ? '' : identifier));
      const password = String(req.body?.password || '');
      const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim();
      if (!email || !password || !name) {
        return res.status(400).json({ success: false, error: 'الاسم والبريد والرقم السري مطلوبة.' });
      }
      if (name.length > NAME_MAX) {
        return res.status(400).json({ success: false, error: NAME_TOO_LONG });
      }
      // Optional, but when given it is a Saudi mobile: the vendor has to be able to call it.
      const phone = rawPhone ? normalizeSaudiMobile(rawPhone) : '';
      if (phone === null) {
        return res.status(400).json({ success: false, error: BAD_MOBILE });
      }
      if (!isPlausibleContact(email, phone || '000000000')) {
        return res.status(400).json({ success: false, error: ADMIN_CONTACT_INVALID });
      }
      if (password.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ success: false, error: WEAK_PASSWORD });
      }

      // Public sign-up never creates an admin. The founder address is reserved:
      // registering it used to mint the platform's top admin for whoever got there first.
      if (isFounderEmail(email)) {
        return res.status(409).json({ success: false, error: RESERVED_EMAIL });
      }

      const users = loadUsers();
      if (users.some((item) => item.email === email)) {
        return res.status(409).json({ success: false, error: 'هذا البريد مسجّل مسبقاً.' });
      }
      // Accounts without a mobile all share "", which is not a clash.
      if (phone && users.some((item) => normalizePhone(item.phone) === phone)) {
        return res.status(409).json({ success: false, error: 'رقم الجوال مسجّل مسبقاً.' });
      }

      const user: StoredUser = {
        id: newUserId(),
        name,
        email,
        phone,
        role: 'client',
        passwordHash: hashPassword(password),
        avatarUrl: '',
        emailVerified: false,
      };
      attachAvatarFromBody(user, req.body);
      const issued = issueEmailVerification(user);
      users.push(user);
      saveUsers(users);

      const token = addSession(user.id);
      setSessionCookie(res, token);
      const emailSent = await sendVerificationEmail(user.email, issued.code, issued.token);
      res.status(201).json({
        success: true,
        user: publicUser(user),
        needsEmailVerification: true,
        ...verificationPayload(
          emailSent,
          issued.code,
          'أدخل رمز التأكيد المرسل إلى بريدك.',
          'أدخل رمز التأكيد. يظهر مرة واحدة هنا لأن البريد غير مفعّل.',
        ),
      });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر إنشاء الحساب. حاول مرة أخرى.' });
    }
  }

  function meHandler(req: Request, res: Response) {
    const user = userFromRequest(req);
    res.json({ success: true, user });
  }

  function logoutHandler(req: Request, res: Response) {
    const token = parseCookies(req)[COOKIE];
    if (token) {
      const sessions = loadSessions();
      delete sessions[token];
      saveSessions(sessions);
    }
    clearSessionCookie(res);
    res.json({ success: true });
  }

  function requireAdmin(req: Request, res: Response): PublicUser | null {
    const actor = userFromRequest(req);
    if (!actor) {
      res.status(401).json({ success: false, error: 'يلزم تسجيل الدخول.' });
      return null;
    }
    if (!isVendorSupervisor(actor.role)) {
      res.status(403).json({ success: false, error: 'إدارة الحسابات متاحة لمدير المنصة فقط.' });
      return null;
    }
    return actor;
  }

  /**
   * `accounts_manager` runs client/vendor/courier accounts only. Anything that
   * touches an admin/accounts_manager account — or grants one of those roles —
   * is reserved for `admin`.
   */
  function actorMayTouchRole(actor: PublicUser, role: string | undefined): boolean {
    return !isPrivilegedRole(role) || actor.role === 'admin';
  }

  function listUsersHandler(req: Request, res: Response) {
    if (!requireAdmin(req, res)) return;
    res.json({ success: true, data: loadUsers().map(publicUser) });
  }

  function createUserHandler(req: Request, res: Response) {
    const actor = requireAdmin(req, res);
    if (!actor) return;
    const email = normalizeEmail(req.body?.email);
    const phone = normalizePhone(req.body?.phone);
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();
    const role = String(req.body?.role || 'client') as AccountRole;
    if (!email || !phone || !password || !name) {
      return res.status(400).json({ success: false, error: 'الاسم والبريد والجوال والرقم السري مطلوبة.' });
    }
    if (!isPlausibleContact(email, phone)) {
      return res.status(400).json({ success: false, error: ADMIN_CONTACT_INVALID });
    }
    if (!isAccountRole(role)) {
      return res.status(400).json({ success: false, error: 'نوع الحساب غير صالح.' });
    }
    if (!actorMayTouchRole(actor, role)) {
      return res.status(403).json({ success: false, error: PRIVILEGED_ONLY });
    }
    if (isFounderEmail(email)) {
      return res.status(409).json({ success: false, error: RESERVED_EMAIL });
    }
    if (password.length < PASSWORD_MIN_LENGTH) {
      return res.status(400).json({ success: false, error: WEAK_PASSWORD });
    }

    const users = loadUsers();
    if (users.some((item) => item.email === email)) {
      return res.status(409).json({ success: false, error: 'هذا البريد مسجّل مسبقاً.' });
    }
    if (users.some((item) => normalizePhone(item.phone) === phone)) {
      return res.status(409).json({ success: false, error: 'رقم الجوال مسجّل مسبقاً.' });
    }

    const user: StoredUser = {
      id: newUserId(),
      name,
      email,
      phone,
      role,
      passwordHash: hashPassword(password),
      avatarUrl: '',
      emailVerified: true,
    };
    attachAvatarFromBody(user, req.body);
    users.push(user);
    saveUsers(users);
    res.status(201).json({ success: true, user: publicUser(user) });
  }

  function updateUserHandler(req: Request, res: Response) {
    const actor = requireAdmin(req, res);
    if (!actor) return;
    const { id } = req.params as { id: string };
    const users = loadUsers();
    const user = users.find((item) => item.id === id);
    if (!user) return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });

    const nextRole = req.body?.role ? (String(req.body.role) as AccountRole) : user.role;
    if (req.body?.role && !isAccountRole(nextRole)) {
      return res.status(400).json({ success: false, error: 'نوع الحساب غير صالح.' });
    }
    if (!actorMayTouchRole(actor, user.role) || !actorMayTouchRole(actor, nextRole)) {
      return res.status(403).json({ success: false, error: PRIVILEGED_ONLY });
    }
    const isSelf = user.id === actor.id;
    const founder = isFounderAccount(user.email);
    // Nobody else edits the founder at all: a field-by-field lock kept leaving
    // gaps (name, avatar, the verified flag) for another admin to deface.
    if (founder && !isSelf) {
      return res.status(403).json({ success: false, error: FOUNDER_LOCKED });
    }
    if (isSelf && nextRole !== user.role) {
      return res.status(403).json({ success: false, error: SELF_ROLE_LOCKED });
    }

    const nextEmail = req.body?.email ? normalizeEmail(req.body.email) : user.email;
    const emailChanges = nextEmail !== user.email;
    // The founder's own email is frozen too: changing it first and then
    // demoting the account was the way around the role lock.
    if (founder && emailChanges) {
      return res.status(403).json({ success: false, error: FOUNDER_LOCKED });
    }
    if (!founder && emailChanges && isFounderAccount(nextEmail)) {
      return res.status(409).json({ success: false, error: RESERVED_EMAIL });
    }

    const adminCount = users.filter((item) => item.role === 'admin').length;
    if (user.role === 'admin' && nextRole !== 'admin' && adminCount <= 1) {
      return res.status(400).json({ success: false, error: 'لا يمكن إزالة آخر مدير لكل الحسابات.' });
    }

    // Check only what changes, so legacy rows stay editable.
    const badEmail = emailChanges && !isPlausibleContact(nextEmail, '000000000');
    const badPhone = Boolean(req.body?.phone) && !isPlausibleContact('a@b.co', normalizePhone(req.body.phone));
    if (badEmail || badPhone) {
      return res.status(400).json({ success: false, error: ADMIN_CONTACT_INVALID });
    }

    let nextPhone = user.phone;
    if (req.body?.phone) {
      nextPhone = normalizePhone(req.body.phone);
      if (users.some((item) => item.id !== user.id && normalizePhone(item.phone) === nextPhone)) {
        return res.status(409).json({ success: false, error: 'رقم الجوال مسجّل مسبقاً.' });
      }
    }
    if (emailChanges && users.some((item) => item.id !== user.id && item.email === nextEmail)) {
      return res.status(409).json({ success: false, error: 'هذا البريد مسجّل مسبقاً.' });
    }
    let nextPasswordHash = user.passwordHash;
    if (req.body?.password) {
      const password = String(req.body.password);
      if (password.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ success: false, error: WEAK_PASSWORD });
      }
      nextPasswordHash = hashPassword(password);
    }

    // Every check has passed — only now touch the stored row.
    if (req.body?.name) user.name = String(req.body.name).trim() || user.name;
    user.phone = nextPhone;
    user.email = nextEmail;
    user.role = nextRole;
    user.passwordHash = nextPasswordHash;
    if (req.body?.avatarDataUrl || req.body?.avatarUrl) {
      attachAvatarFromBody(user, req.body);
    }
    if (req.body?.emailVerified === true) {
      clearEmailVerificationSecrets(user);
    } else if (req.body?.emailVerified === false) {
      user.emailVerified = false;
    }
    saveUsers(users);
    if (req.body?.password && !isSelf) invalidateUserSessions(user.id);
    res.json({ success: true, user: publicUser(user) });
  }

  function startSession(res: Response, userId: string, remember?: boolean) {
    const token = addSession(userId, remember);
    setSessionCookie(res, token, remember);
    return token;
  }

  /**
   * Whose account does a vendor application name? `new` when neither the email
   * nor the phone is registered, `self` when both point at the signed-in
   * requester, `conflict` otherwise — an application must never take over an
   * account the requester has not logged into.
   */
  function checkApplicantAccount(
    input: { email: string; phone: string },
    actorId: string | null | undefined,
  ): 'new' | 'self' | 'conflict' {
    const users = loadUsers();
    const email = normalizeEmail(input.email);
    const phone = normalizePhone(input.phone);
    const matches = users.filter(
      (item) => (email && item.email === email) || (phone && normalizePhone(item.phone) === phone),
    );
    if (matches.length === 0) return 'new';
    if (actorId && matches.every((item) => item.id === actorId)) return 'self';
    return 'conflict';
  }

  function ensureApplicantUser(
    input: {
      name: string;
      email: string;
      phone: string;
      passwordHash: string;
      avatarUrl?: string;
    },
    actorId?: string | null,
  ): PublicUser {
    const ownership = checkApplicantAccount(input, actorId);
    if (ownership === 'conflict') throw new ApplicantAccountConflictError();
    const users = loadUsers();
    if (ownership === 'self') {
      // The requester's own account: an application never rewrites its
      // password, name, phone, role or verification state.
      const own = users.find((item) => item.id === actorId);
      if (own) return publicUser(own);
      throw new ApplicantAccountConflictError();
    }
    const user: StoredUser = {
      id: newUserId(),
      name: input.name,
      email: normalizeEmail(input.email),
      phone: normalizePhone(input.phone),
      role: 'client',
      passwordHash: input.passwordHash,
      avatarUrl: input.avatarUrl || '',
    };
    user.avatarUrl = input.avatarUrl || resolveUserAvatar(dataDir, user);
    // Typing an email on an application proves nothing about owning it, and a
    // verified email unlocks guest orders placed with it — so the applicant
    // confirms it with a code like any sign-up.
    const issued = issueEmailVerification(user);
    users.push(user);
    saveUsers(users);
    void sendVerificationEmail(user.email, issued.code, issued.token).catch(() => undefined);
    return publicUser(user);
  }

  function addVendorUser(input: {
    name: string;
    email: string;
    phone: string;
    passwordHash: string;
    avatarUrl?: string;
    avatarDataUrl?: string;
    socials?: VendorSocials;
  }): PublicUser {
    const users = loadUsers();
    const email = normalizeEmail(input.email);
    const phone = normalizePhone(input.phone);
    const existing = users.find((item) => item.email === email);
    if (existing) {
      // Approval grants the vendor role; it never rewrites the account's
      // password, name or phone from the application, and never demotes staff.
      if (!isPrivilegedRole(existing.role)) existing.role = 'vendor';
      if (input.avatarUrl) existing.avatarUrl = input.avatarUrl;
      if (input.avatarDataUrl) attachAvatarFromBody(existing, input);
      else existing.avatarUrl = resolveUserAvatar(dataDir, existing);
      if (input.socials) existing.socials = input.socials;
      saveUsers(users);
      return publicUser(existing);
    }
    const user: StoredUser = {
      id: newUserId(),
      name: input.name,
      email,
      phone,
      role: 'vendor',
      passwordHash: input.passwordHash,
      avatarUrl: input.avatarUrl || '',
      socials: input.socials || emptyVendorSocials(),
    };
    if (input.avatarDataUrl) attachAvatarFromBody(user, input);
    else user.avatarUrl = resolveUserAvatar(dataDir, user);
    // Approval vouches for the business, not the mailbox (see ensureApplicantUser).
    const issued = issueEmailVerification(user);
    users.push(user);
    saveUsers(users);
    void sendVerificationEmail(user.email, issued.code, issued.token).catch(() => undefined);
    return publicUser(user);
  }

  function saveUserSocials(userId: string, socials: VendorSocials): PublicUser | null {
    const users = loadUsers();
    const user = users.find((item) => item.id === userId);
    if (!user) return null;
    user.socials = socials;
    saveUsers(users);
    return publicUser(user);
  }

  function findUserByEmail(email: string): StoredUser | null {
    return loadUsers().find((item) => item.email === normalizeEmail(email)) || null;
  }

  function listVendorUsers(): PublicUser[] {
    return listUsersByRole('vendor');
  }

  function listUsersByRole(role: AccountRole): PublicUser[] {
    return loadUsers().filter((item) => item.role === role).map(publicUser);
  }

  function deleteUserHandler(req: Request, res: Response) {
    const actor = requireAdmin(req, res);
    if (!actor) return;
    const { id } = req.params as { id: string };
    if (id === actor.id) {
      return res.status(400).json({ success: false, error: 'لا يمكنك حذف حسابك وأنت داخل اللوحة.' });
    }
    const users = loadUsers();
    const user = users.find((item) => item.id === id);
    if (!user) return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });
    if (isFounderAccount(user.email)) {
      return res.status(400).json({ success: false, error: 'لا يمكن حذف حساب الإدارة الرئيسي.' });
    }
    if (!actorMayTouchRole(actor, user.role)) {
      return res.status(403).json({ success: false, error: PRIVILEGED_ONLY });
    }
    if (user.role === 'admin' && users.filter((item) => item.role === 'admin').length <= 1) {
      return res.status(400).json({ success: false, error: 'لا يمكن حذف آخر مدير لكل الحسابات.' });
    }
    removeAccount(user, users, 'admin');
    res.json({ success: true });
  }

  /** Drops the account, every session it had, its photos, and what other modules keep for it. */
  function removeAccount(user: StoredUser, users: StoredUser[], by: AccountDeletedBy) {
    const removed = publicUser(user);
    saveUsers(users.filter((item) => item.id !== user.id));
    invalidateUserSessions(user.id);
    for (const listener of userDeletedListeners) {
      try {
        listener(removed, by);
      } catch (error) {
        console.warn('[auth] cleanup after deleting', user.id, 'failed:', (error as Error)?.message || error);
      }
    }
    removeAvatarFiles(dataDir, user.id);
  }

  /**
   * DELETE /api/auth/me — the signed-in person deletes their own account, from
   * inside the app and without contacting support (App Store guideline
   * 5.1.1(v)). The password is asked again so a borrowed phone can't do it.
   */
  function deleteOwnAccountHandler(req: Request, res: Response) {
    const actor = userFromRequest(req);
    if (!actor) return res.status(401).json({ success: false, error: 'يلزم تسجيل الدخول.' });
    const users = loadUsers();
    const user = users.find((item) => item.id === actor.id);
    if (!user) return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });
    if (!selfDeleteLimiter.allow(user.id)) {
      return res.status(429).json({ success: false, error: LOGIN_RATE_LIMIT });
    }
    if (!verifyPassword(String(req.body?.password || ''), user.passwordHash)) {
      return res.status(403).json({ success: false, error: 'الرقم السري غير صحيح.' });
    }
    selfDeleteLimiter.reset(user.id);
    if (isFounderAccount(user.email)) {
      return res.status(400).json({ success: false, error: 'لا يمكن حذف حساب الإدارة الرئيسي.' });
    }
    if (user.role === 'admin' && users.filter((item) => item.role === 'admin').length <= 1) {
      return res.status(400).json({ success: false, error: 'لا يمكن حذف آخر مدير لكل الحسابات.' });
    }
    for (const check of selfDeleteChecks) {
      const reason = check(actor);
      if (reason) return res.status(409).json({ success: false, error: reason });
    }
    removeAccount(user, users, 'self');
    clearSessionCookie(res);
    res.json({ success: true });
  }

  function invalidateUserSessions(userId: string) {
    const file = sessionsFile(dataDir);
    if (!fs.existsSync(file)) return;
    const sessions = loadSessions();
    let changed = false;
    for (const [token, id] of Object.entries(sessions)) {
      if (id === userId) {
        delete sessions[token];
        changed = true;
      }
    }
    if (changed) saveSessions(sessions);
  }

  /**
   * Step 1 of the reset: mail a 6-digit code. The answer is identical whether
   * or not the email is registered, so this cannot be used to probe accounts.
   */
  async function forgotPasswordHandler(req: Request, res: Response) {
    try {
      const ip = clientIp(req);
      const email = normalizeEmail(req.body?.email);
      if (!forgotLimiter.allow(ip) || (email && !forgotLimiter.allow(`email:${email}`))) {
        return res.status(429).json({ success: false, error: RESET_RATE_LIMIT });
      }
      if (!email || !email.includes('@')) {
        return res.status(400).json({ success: false, error: RESET_EMAIL_REQUIRED });
      }

      const users = loadUsers();
      const user = users.find((item) => item.email === email);
      const code = generateSixDigitCode();
      // Hash even for unknown emails so both paths cost the same.
      const codeHash = hashPassword(`reset:${code}`);
      let resetCode: string | undefined;
      if (user) {
        user.passwordResetCodeHash = codeHash;
        user.passwordResetExpiresAt = Date.now() + RESET_CODE_TTL_MS;
        user.passwordResetAttempts = 0;
        saveUsers(users);
        if (isProduction()) {
          // Do not let SMTP latency tell registered and unknown emails apart.
          void sendPasswordResetEmail(user.email, code).catch(() => undefined);
        } else if (!(await sendPasswordResetEmail(user.email, code))) {
          // Local runs without SMTP, mirroring register's `verificationCode`.
          resetCode = code;
        }
      }
      res.json({
        success: true,
        message: resetCode ? RESET_REQUEST_FALLBACK : RESET_REQUEST_SENT,
        ...(resetCode ? { resetCode } : {}),
      });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر استعادة الحساب. حاول مرة أخرى.' });
    }
  }

  /** Step 2: the mailed code plus a new password. Five wrong codes burn the code. */
  function resetPasswordHandler(req: Request, res: Response) {
    try {
      const ip = clientIp(req);
      if (!resetLimiter.allow(ip)) {
        return res.status(429).json({ success: false, error: RESET_RATE_LIMIT });
      }
      const email = normalizeEmail(req.body?.email);
      const code = String(req.body?.code || '').replace(/\D/g, '');
      const newPassword = String(req.body?.newPassword || '');
      if (!email || !code || !newPassword) {
        return res.status(400).json({ success: false, error: RESET_FIELDS_REQUIRED });
      }
      if (newPassword.length < PASSWORD_MIN_LENGTH) {
        return res.status(400).json({ success: false, error: WEAK_PASSWORD });
      }

      const users = loadUsers();
      const user = users.find((item) => item.email === email);
      if (!user?.passwordResetCodeHash) {
        return res.status(400).json({ success: false, error: RESET_CODE_INVALID });
      }
      if (
        isEmailVerificationExpired(user.passwordResetExpiresAt) ||
        (user.passwordResetAttempts || 0) >= RESET_MAX_ATTEMPTS
      ) {
        clearPasswordReset(user);
        saveUsers(users);
        return res.status(400).json({ success: false, error: RESET_CODE_INVALID });
      }
      // scrypt + timingSafeEqual: constant-time compare of the stored hash.
      if (!isSixDigitCode(code) || !verifyPassword(`reset:${code}`, user.passwordResetCodeHash)) {
        user.passwordResetAttempts = (user.passwordResetAttempts || 0) + 1;
        if (user.passwordResetAttempts >= RESET_MAX_ATTEMPTS) clearPasswordReset(user);
        saveUsers(users);
        return res.status(400).json({ success: false, error: RESET_CODE_INVALID });
      }

      user.passwordHash = hashPassword(newPassword);
      clearPasswordReset(user);
      // The code arrived by email, so the mailbox is proven.
      if (isProduction() && !isStoredEmailVerified(user)) clearEmailVerificationSecrets(user);
      saveUsers(users);
      invalidateUserSessions(user.id);
      notifyPasswordChanged(user.email);

      res.json({ success: true, message: RESET_SUCCESS });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر استعادة الحساب. حاول مرة أخرى.' });
    }
  }

  function avatarHandler(req: Request, res: Response) {
    const actor = userFromRequest(req);
    if (!actor) return res.status(401).json({ success: false, error: 'يلزم تسجيل الدخول.' });
    const dataUrl = String(req.body?.avatarDataUrl || req.body?.avatarUrl || '');
    const problem = dataUrlProblem(dataUrl, AVATAR_MAX_BYTES);
    if (problem) {
      return res.status(400).json({
        success: false,
        error:
          problem === 'size'
            ? 'حجم الصورة كبير — الحد الأقصى 2 ميغابايت.'
            : 'الصيغة غير مدعومة — ارفع صورة jpg أو png أو webp.',
      });
    }
    const users = loadUsers();
    const user = users.find((item) => item.id === actor.id);
    if (!user) return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });
    attachAvatarFromBody(user, req.body);
    saveUsers(users);
    res.json({ success: true, user: publicUser(user) });
  }

  /**
   * PATCH /api/auth/me — the signed-in person edits their own name, mobile and
   * password. Email and role are not editable here: the email is the verified
   * identity, and roles belong to admins.
   */
  function updateProfileHandler(req: Request, res: Response) {
    const actor = userFromRequest(req);
    if (!actor) return res.status(401).json({ success: false, error: 'يلزم تسجيل الدخول.' });
    const users = loadUsers();
    const user = users.find((item) => item.id === actor.id);
    if (!user) return res.status(404).json({ success: false, error: 'الحساب غير موجود.' });
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

    if (body.name !== undefined) {
      const name = String(body.name || '').replace(/\s+/g, ' ').trim();
      if (!name) return res.status(400).json({ success: false, error: 'اكتب اسمك.' });
      if (name.length > NAME_MAX) return res.status(400).json({ success: false, error: NAME_TOO_LONG });
      user.name = name;
    }
    if (body.phone !== undefined) {
      const raw = normalizePhone(String(body.phone || ''));
      const phone = raw ? normalizeSaudiMobile(raw) : '';
      if (phone === null) return res.status(400).json({ success: false, error: BAD_MOBILE });
      if (phone && users.some((item) => item.id !== user.id && normalizePhone(item.phone) === phone)) {
        return res.status(409).json({ success: false, error: 'رقم الجوال مسجّل مسبقاً.' });
      }
      user.phone = phone;
    }
    let passwordChanged = false;
    if (body.newPassword !== undefined) {
      const next = String(body.newPassword || '');
      if (!verifyPassword(String(body.currentPassword || ''), user.passwordHash)) {
        return res.status(403).json({ success: false, error: 'الرقم السري الحالي غير صحيح.' });
      }
      if (next.length < PASSWORD_MIN_LENGTH) return res.status(400).json({ success: false, error: WEAK_PASSWORD });
      user.passwordHash = hashPassword(next);
      passwordChanged = true;
    }
    saveUsers(users);
    // A new password signs out every other device; this one stays signed in.
    if (passwordChanged) {
      const current = parseCookies(req)[COOKIE];
      const sessions = loadSessions();
      for (const [token, id] of Object.entries(sessions)) {
        if (id === user.id && token !== current) delete sessions[token];
      }
      saveSessions(sessions);
    }
    res.json({ success: true, user: publicUser(user) });
  }

  /** `{ user }` only when the request's own session is that account. */
  function ownUserOnly(req: Request, user: StoredUser): { user?: PublicUser } {
    return userFromRequest(req)?.id === user.id ? { user: publicUser(user) } : {};
  }

  function markVerified(user: StoredUser, users: StoredUser[]) {
    clearEmailVerificationSecrets(user);
    saveUsers(users);
    return publicUser(user);
  }

  async function verifyEmailHandler(req: Request, res: Response) {
    try {
      const email = normalizeEmail(req.body?.email);
      const phone = normalizePhone(req.body?.phone);
      const code = String(req.body?.code || '').replace(/\D/g, '');
      if (!email || !email.includes('@')) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_NOT_FOUND });
      }
      if (!isSixDigitCode(code)) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_EMPTY });
      }

      const ip = clientIp(req);
      if (!verifyAttemptLimiter.allow(`${ip}:${email}`)) {
        return res.status(429).json({ success: false, error: EMAIL_VERIFY_ATTEMPT_RATE });
      }

      const users = loadUsers();
      const user = users.find(
        (item) => item.email === email && (!phone || normalizePhone(item.phone) === phone),
      );
      if (!user) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_NOT_FOUND });
      }
      if (isStoredEmailVerified(user)) {
        // No code was checked here, so only the signed-in owner gets the account
        // back — otherwise any email returned that account's id, phone and role.
        return res.json({ success: true, message: EMAIL_VERIFY_ALREADY, ...ownUserOnly(req, user) });
      }
      if (isEmailVerificationExpired(user.emailVerifyExpiresAt)) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_EXPIRED });
      }
      if (!user.emailVerifyCodeHash || !verifyValueMatches(code, user.emailVerifyCodeHash, user.email)) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_INVALID });
      }

      const published = markVerified(user, users);
      res.json({ success: true, user: published, message: EMAIL_VERIFY_SUCCESS });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر تأكيد البريد. حاول مرة أخرى.' });
    }
  }

  async function resendVerificationHandler(req: Request, res: Response) {
    try {
      const email = normalizeEmail(req.body?.email);
      const phone = normalizePhone(req.body?.phone);
      if (!email) {
        return res.status(400).json({ success: false, error: 'البريد الإلكتروني مطلوب.' });
      }
      const ip = clientIp(req);
      if (!resendLimiter.allow(`${ip}:${email}`)) {
        return res.status(429).json({ success: false, error: EMAIL_VERIFY_RATE });
      }

      const users = loadUsers();
      // With a mobile it must match the account's. Without one, the account must have
      // no mobile either, or be the signed-in requester. The code only ever goes to the
      // account's own mailbox.
      const signedIn = userFromRequest(req);
      const user = users.find(
        (item) =>
          item.email === email &&
          (phone ? normalizePhone(item.phone) === phone : !normalizePhone(item.phone) || signedIn?.id === item.id),
      );
      if (!user) {
        return res.status(400).json({ success: false, error: EMAIL_VERIFY_NOT_FOUND });
      }
      // Email + phone is not proof of ownership, so the account itself only
      // goes back to its signed-in owner.
      if (isStoredEmailVerified(user)) {
        return res.json({ success: true, emailSent: true, message: EMAIL_VERIFY_ALREADY, ...ownUserOnly(req, user) });
      }

      const issued = issueEmailVerification(user);
      saveUsers(users);
      const emailSent = await sendVerificationEmail(user.email, issued.code, issued.token);
      res.json({
        success: true,
        ...ownUserOnly(req, user),
        ...verificationPayload(emailSent, issued.code, EMAIL_RESEND_SENT, EMAIL_RESEND_FALLBACK),
      });
    } catch {
      res.status(500).json({ success: false, error: 'تعذر إعادة إرسال رمز التأكيد.' });
    }
  }

  /**
   * The emailed link. A browser lands back on the SPA with `?emailVerified=1`
   * (or `0` plus a reason); API callers asking for JSON still get JSON.
   */
  function verifyEmailTokenHandler(req: Request, res: Response) {
    const wantsHtml = req.method === 'GET' && req.accepts(['json', 'html']) === 'html';
    const done = (status: number, body: Record<string, unknown>, reason?: 'invalid' | 'expired' | 'error') => {
      if (wantsHtml) {
        return res.redirect(302, reason ? `/?emailVerified=0&reason=${reason}` : '/?emailVerified=1');
      }
      return res.status(status).json(body);
    };
    try {
      const token = String(req.query?.token || req.body?.token || '').trim();
      if (!token || token.length < 16) {
        return done(400, { success: false, error: EMAIL_VERIFY_INVALID }, 'invalid');
      }
      const users = loadUsers();
      const user = users.find(
        (item) =>
          item.emailVerifyTokenHash && verifyValueMatches(token, item.emailVerifyTokenHash, item.email),
      );
      if (!user) {
        return done(400, { success: false, error: EMAIL_VERIFY_INVALID }, 'invalid');
      }
      if (isEmailVerificationExpired(user.emailVerifyExpiresAt) && user.emailVerified === false) {
        return done(400, { success: false, error: EMAIL_VERIFY_EXPIRED }, 'expired');
      }
      const published = markVerified(user, users);
      return done(200, { success: true, user: published, message: EMAIL_VERIFY_SUCCESS });
    } catch {
      return done(500, { success: false, error: 'تعذر تأكيد البريد. حاول مرة أخرى.' }, 'error');
    }
  }

  return {
    userFromRequest,
    requireRole,
    loginHandler,
    registerHandler,
    meHandler,
    logoutHandler,
    listUsersHandler,
    createUserHandler,
    updateUserHandler,
    deleteUserHandler,
    deleteOwnAccountHandler,
    onUserDeleted,
    onBeforeSelfDelete,
    addVendorUser,
    checkApplicantAccount,
    ensureApplicantUser,
    startSession,
    saveUserSocials,
    findUserByEmail,
    listVendorUsers,
    listUsersByRole,
    avatarHandler,
    updateProfileHandler,
    forgotPasswordHandler,
    resetPasswordHandler,
    verifyEmailHandler,
    resendVerificationHandler,
    verifyEmailTokenHandler,
  };
}

export type RoleGuardOptions = {
  /**
   * Only the listed roles pass — `accounts_manager` no longer counts as
   * `admin`. For money and platform-key settings that stay with the owner.
   */
  exact?: boolean;
};

/** `requireRole`'s check. Without `exact` it is `roleAllowed` (accounts_manager passes for admin). */
export function roleGuardAllows(
  userRole: string | null | undefined,
  roles: readonly string[],
  options: RoleGuardOptions = {},
): boolean {
  if (options.exact) return Boolean(userRole) && roles.includes(String(userRole));
  return roleAllowed(userRole, roles);
}

export function parseCookies(req: { headers: { cookie?: string } }): Record<string, string> {
  const header = req.headers.cookie || '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const raw = part.slice(idx + 1).trim();
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(raw);
    } catch {
      // A malformed value (e.g. a stray `%`) is skipped, not a 500.
    }
  }
  return out;
}
