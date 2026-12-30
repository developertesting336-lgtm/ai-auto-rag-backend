import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { getDb } from '../db/drizzle.js';
import { users } from '../models/user.js';
import { company_users } from '../models/team.js';
import { refresh_tokens } from '../models/refreshToken.js';
import { eq, sql, desc, and, or, isNull, lt } from 'drizzle-orm';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCESS_TOKEN_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || '15m';
const REFRESH_TOKEN_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days sliding window
const MAX_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days absolute max per family
const ROTATION_GRACE_PERIOD_MS = 20 * 1000; // 20s grace period for concurrent refresh race
const REFRESH_COOKIE_NAME = 'af_refresh_token';

const generateAccessToken = (user) => {
  const secret = process.env.JWT_SECRET;

  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: user.role,
      accountType: user.accountType || 'user',
      ...(user.company_id ? { company_id: user.company_id } : {}),
    },
    secret,
    { expiresIn: ACCESS_TOKEN_EXPIRES_IN }
  );
};

function hashRefreshToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '').toLowerCase();
  return Boolean(req.secure || proto === 'https');
}

function setRefreshCookie(res, req, rawRefreshToken) {
  const secure = isSecureRequest(req);
  res.cookie(REFRESH_COOKIE_NAME, rawRefreshToken, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/',
    maxAge: REFRESH_TOKEN_TTL_MS,
  });
}

function clearRefreshCookie(res, req) {
  const secure = isSecureRequest(req);
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/',
  });
}

async function issueSessionTokens(
  db,
  user,
  req,
  res,
  existingFamilyId = null,
  existingFamilyCreatedAt = null
) {
  const accessToken = generateAccessToken(user);
  const rawRefreshToken = crypto.randomBytes(48).toString('hex');
  const tokenHash = hashRefreshToken(rawRefreshToken);
  const familyId = existingFamilyId || crypto.randomUUID();
  const familyCreatedAt = existingFamilyCreatedAt ? new Date(existingFamilyCreatedAt) : new Date();
  const absoluteMaxExpiresAt = familyCreatedAt.getTime() + MAX_SESSION_LIFETIME_MS;
  const slidingExpiresAt = Date.now() + REFRESH_TOKEN_TTL_MS;
  const expiresAt = new Date(Math.min(slidingExpiresAt, absoluteMaxExpiresAt));

  const forwarded = req.headers['x-forwarded-for'];
  const ipAddress =
    typeof forwarded === 'string' && forwarded.length > 0
      ? forwarded.split(',')[0].trim()
      : req.ip || req.socket?.remoteAddress || null;

  await db.insert(refresh_tokens).values({
    user_id: user.id,
    account_type: user.accountType || 'user',
    company_id: user.company_id || null,
    token_hash: tokenHash,
    family_id: familyId,
    family_created_at: familyCreatedAt,
    expires_at: expiresAt,
    ip_address: ipAddress,
    user_agent: req.headers['user-agent'] || null,
  });

  setRefreshCookie(res, req, rawRefreshToken);

  // Non-blocking cleanup of expired or stale revoked refresh tokens
  cleanupExpiredRefreshTokens(db);

  return { accessToken, tokenHash };
}

/**
 * Delete expired refresh tokens (expires_at < NOW()) and stale revoked tokens (> 1 day old).
 */
export async function cleanupExpiredRefreshTokens(dbInstance = null) {
  try {
    const db = dbInstance || getDb();
    const now = new Date();
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await db
      .delete(refresh_tokens)
      .where(or(lt(refresh_tokens.expires_at, now), lt(refresh_tokens.revoked_at, oneDayAgo)));
  } catch {
    // Ignore cleanup errors if DB is not yet initialized
  }
}

/**
 * Revoke all active refresh token sessions for a user (used on password change, disable, etc.).
 */
export async function revokeAllUserSessions(db, userId) {
  if (!userId) return;
  await db.delete(refresh_tokens).where(eq(refresh_tokens.user_id, userId));
}

// Periodic background cleanup every 6 hours (skipped in Cloudflare Workers global scope)
const isCloudflareWorker =
  (typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers') ||
  Boolean(process.env.CF_WORKERS);

if (!isCloudflareWorker && !process.env.VERCEL) {
  const refreshCleanupTimer = setInterval(() => {
    cleanupExpiredRefreshTokens();
  }, 6 * 60 * 60 * 1000);

  if (typeof refreshCleanupTimer.unref === 'function') {
    refreshCleanupTimer.unref();
  }
}

export const register = async (req, res, next) => {
  try {
    const { name, email, password, role = 'user', avatar_url = null } = req.body;
    const db = getDb();

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Name is required.' });
    }

    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }

    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }

    // Check existing email
    const [existingUser] = await db
      .select()
      .from(users)
      .where(sql`LOWER(${users.email}) = LOWER(${email.trim()})`);

    if (existingUser) {
      return res.status(409).json({ success: false, error: 'An account with this email address already exists.' });
    }

    const salt = await bcrypt.genSalt(10);
    const password_hash = await bcrypt.hash(password, salt);

    const [newUser] = await db
      .insert(users)
      .values({
        name: name.trim(),
        email: email.toLowerCase().trim(),
        password_hash,
        role: ['user', 'admin'].includes(role) ? role : 'user',
        avatar_url,
      })
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        avatar_url: users.avatar_url,
        is_active: users.is_active,
        created_at: users.created_at,
        updated_at: users.updated_at,
      });

    const userWithType = { ...newUser, accountType: 'user' };
    const { accessToken } = await issueSessionTokens(db, userWithType, req, res);

    return res.status(201).json({
      success: true,
      message: 'Account registered successfully.',
      token: accessToken,
      user: userWithType,
    });
  } catch (err) {
    next(err);
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const db = getDb();

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Please provide both email and password.' });
    }

    const [user] = await db
      .select()
      .from(users)
      .where(sql`LOWER(${users.email}) = LOWER(${email.trim()})`);

    if (user) {
      if (!user.is_active) {
        return res.status(403).json({ success: false, error: 'Your account has been deactivated.' });
      }

      if (!user.password_hash) {
        return res.status(401).json({ success: false, error: 'No password set for this account.' });
      }

      const isMatch = await bcrypt.compare(password, user.password_hash);
      if (!isMatch) {
        return res.status(401).json({ success: false, error: 'Invalid email or password credentials.' });
      }

      const userSafe = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        accountType: 'user',
        avatar_url: user.avatar_url,
        is_active: user.is_active,
        created_at: user.created_at,
        updated_at: user.updated_at,
      };

      const { accessToken } = await issueSessionTokens(db, userSafe, req, res);

      return res.status(200).json({
        success: true,
        message: 'Login successful.',
        token: accessToken,
        user: userSafe,
      });
    }

    // Fallback: Check company_users table for company members created with email + password
    const companyMembers = await db
      .select()
      .from(company_users)
      .where(sql`LOWER(${company_users.email}) = LOWER(${email.trim()})`)
      .orderBy(desc(company_users.created_at));

    if (!companyMembers || companyMembers.length === 0) {
      return res.status(401).json({ success: false, error: 'Invalid email or password credentials.' });
    }

    // Find matching active member credentials
    let matchedMember = null;
    for (const m of companyMembers) {
      if (m.password_hash && (await bcrypt.compare(password, m.password_hash))) {
        matchedMember = m;
        break;
      }
    }

    if (!matchedMember) {
      return res.status(401).json({ success: false, error: 'Invalid email or password credentials.' });
    }

    if (matchedMember.status === 'disabled') {
      return res.status(403).json({ success: false, error: 'Your company member account has been disabled.' });
    }

    const memberSafe = {
      id: matchedMember.id,
      name: matchedMember.name || matchedMember.email.split('@')[0],
      email: matchedMember.email,
      role: matchedMember.role,
      accountType: 'company_user',
      company_id: matchedMember.company_id,
      is_active: matchedMember.status === 'active',
      created_at: matchedMember.created_at,
      updated_at: matchedMember.updated_at,
    };

    const { accessToken } = await issueSessionTokens(db, memberSafe, req, res);

    return res.status(200).json({
      success: true,
      message: 'Login successful.',
      token: accessToken,
      user: memberSafe,
    });
  } catch (err) {
    next(err);
  }
};

export const getMe = async (req, res, next) => {
  try {
    return res.status(200).json({
      success: true,
      user: req.user,
    });
  } catch (err) {
    next(err);
  }
};

export const updateProfile = async (req, res, next) => {
  try {
    const { name, avatar_url } = req.body;
    const db = getDb();

    const updateData = { updated_at: new Date() };
    if (name && typeof name === 'string' && name.trim().length > 0) {
      updateData.name = name.trim();
    }
    if (avatar_url !== undefined) {
      updateData.avatar_url = avatar_url;
    }

    const [updatedUser] = await db
      .update(users)
      .set(updateData)
      .where(eq(users.id, req.user.id))
      .returning({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        avatar_url: users.avatar_url,
        is_active: users.is_active,
        created_at: users.created_at,
        updated_at: users.updated_at,
      });

    return res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      user: updatedUser,
    });
  } catch (err) {
    next(err);
  }
};

export const changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const db = getDb();

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, error: 'Current password and new password are required.' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'New password must be at least 6 characters long.' });
    }

    const isCompanyUser = req.user.accountType === 'company_user';
    const [account] = isCompanyUser
      ? await db
          .select({ password_hash: company_users.password_hash })
          .from(company_users)
          .where(eq(company_users.id, req.user.id))
      : await db
          .select({ password_hash: users.password_hash })
          .from(users)
          .where(eq(users.id, req.user.id));

    if (!account || !account.password_hash) {
      return res.status(400).json({ success: false, error: 'User password not found.' });
    }

    const isMatch = await bcrypt.compare(currentPassword, account.password_hash);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Current password does not match.' });
    }

    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(newPassword, salt);

    if (isCompanyUser) {
      await db
        .update(company_users)
        .set({ password_hash: newHash, updated_at: new Date() })
        .where(eq(company_users.id, req.user.id));
    } else {
      await db
        .update(users)
        .set({ password_hash: newHash, updated_at: new Date() })
        .where(eq(users.id, req.user.id));
    }

    // Revoke all existing sessions on password change, then issue a fresh session for current device
    await revokeAllUserSessions(db, req.user.id);
    const { accessToken } = await issueSessionTokens(db, req.user, req, res);

    return res.status(200).json({
      success: true,
      message: 'Password changed successfully. All other sessions have been signed out.',
      token: accessToken,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/refresh
 * Rotate 3-day refresh token cookie and issue a fresh 30-minute access token.
 * Includes reuse detection: if a revoked token is reused, revokes the entire session family.
 */
export const refreshAccessToken = async (req, res, next) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const rawRefreshToken = cookies[REFRESH_COOKIE_NAME] || req.body?.refreshToken;

    if (!rawRefreshToken) {
      return res.status(401).json({
        success: false,
        error: 'Refresh token missing. Please log in again.',
      });
    }

    const db = getDb();
    const tokenHash = hashRefreshToken(rawRefreshToken);

    const [tokenRecord] = await db
      .select()
      .from(refresh_tokens)
      .where(eq(refresh_tokens.token_hash, tokenHash))
      .limit(1);

    if (!tokenRecord) {
      clearRefreshCookie(res, req);
      return res.status(401).json({
        success: false,
        error: 'Invalid refresh token. Please log in again.',
      });
    }

    // Check absolute 30-day session lifetime for this family
    const familyCreatedAt = tokenRecord.family_created_at
      ? new Date(tokenRecord.family_created_at).getTime()
      : new Date(tokenRecord.created_at).getTime();

    if (Date.now() - familyCreatedAt >= MAX_SESSION_LIFETIME_MS) {
      await db
        .delete(refresh_tokens)
        .where(eq(refresh_tokens.family_id, tokenRecord.family_id));

      clearRefreshCookie(res, req);
      return res.status(401).json({
        success: false,
        error: 'Session reached maximum 30-day lifetime. Please log in again.',
      });
    }

    const isWithinGracePeriod =
      Boolean(tokenRecord.revoked_at) &&
      Boolean(tokenRecord.replaced_by_hash) &&
      Date.now() - new Date(tokenRecord.revoked_at).getTime() <= ROTATION_GRACE_PERIOD_MS;

    // Reuse detection: if revoked outside the 20s concurrent-request grace period, revoke entire family
    if (tokenRecord.revoked_at && !isWithinGracePeriod) {
      await db
        .delete(refresh_tokens)
        .where(eq(refresh_tokens.family_id, tokenRecord.family_id));

      clearRefreshCookie(res, req);
      return res.status(401).json({
        success: false,
        error: 'Refresh token reuse detected. Session revoked for security.',
      });
    }

    if (new Date(tokenRecord.expires_at) <= new Date()) {
      await db
        .delete(refresh_tokens)
        .where(eq(refresh_tokens.family_id, tokenRecord.family_id));

      clearRefreshCookie(res, req);
      return res.status(401).json({
        success: false,
        error: 'Refresh token expired. Please log in again.',
      });
    }

    // Load live user or company_user
    let userSafe = null;
    if (tokenRecord.account_type === 'company_user') {
      const [member] = await db
        .select()
        .from(company_users)
        .where(eq(company_users.id, tokenRecord.user_id))
        .limit(1);

      if (!member || member.status === 'disabled') {
        clearRefreshCookie(res, req);
        return res.status(403).json({
          success: false,
          error: 'Company member account is inactive or no longer exists.',
        });
      }

      userSafe = {
        id: member.id,
        name: member.name || member.email.split('@')[0],
        email: member.email,
        role: member.role,
        accountType: 'company_user',
        company_id: member.company_id,
        is_active: member.status === 'active',
        created_at: member.created_at,
        updated_at: member.updated_at,
      };
    } else {
      const [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, tokenRecord.user_id))
        .limit(1);

      if (!user || !user.is_active) {
        clearRefreshCookie(res, req);
        return res.status(403).json({
          success: false,
          error: 'User account is inactive or no longer exists.',
        });
      }

      userSafe = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        accountType: 'user',
        avatar_url: user.avatar_url,
        is_active: user.is_active,
        created_at: user.created_at,
        updated_at: user.updated_at,
      };
    }

    // If within 20s rotation grace period (concurrent tabs / StrictMode), issue fresh access token without re-rotating
    if (isWithinGracePeriod) {
      return res.status(200).json({
        success: true,
        token: generateAccessToken(userSafe),
        user: userSafe,
      });
    }

    // Rotate token: issue new refresh token in same family (preserving family_created_at) & mark old one replaced
    const { accessToken, tokenHash: newHash } = await issueSessionTokens(
      db,
      userSafe,
      req,
      res,
      tokenRecord.family_id,
      tokenRecord.family_created_at || tokenRecord.created_at
    );

    await db
      .update(refresh_tokens)
      .set({
        revoked_at: new Date(),
        replaced_by_hash: newHash,
      })
      .where(eq(refresh_tokens.id, tokenRecord.id));

    return res.status(200).json({
      success: true,
      token: accessToken,
      user: userSafe,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/logout
 * Revoke the current refresh token in PostgreSQL and clear the HttpOnly cookie.
 */
export const logoutUser = async (req, res, next) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const rawRefreshToken = cookies[REFRESH_COOKIE_NAME] || req.body?.refreshToken;

    if (rawRefreshToken) {
      const db = getDb();
      const tokenHash = hashRefreshToken(rawRefreshToken);

      // Delete the entire session family on explicit logout
      const [tokenRecord] = await db
        .select({ family_id: refresh_tokens.family_id })
        .from(refresh_tokens)
        .where(eq(refresh_tokens.token_hash, tokenHash))
        .limit(1);

      if (tokenRecord?.family_id) {
        await db
          .delete(refresh_tokens)
          .where(eq(refresh_tokens.family_id, tokenRecord.family_id));
      } else {
        await db
          .delete(refresh_tokens)
          .where(eq(refresh_tokens.token_hash, tokenHash));
      }
    }

    clearRefreshCookie(res, req);
    return res.status(200).json({
      success: true,
      message: 'Logged out successfully.',
    });
  } catch (err) {
    next(err);
  }
};

export default {
  register,
  login,
  refreshAccessToken,
  logoutUser,
  getMe,
  updateProfile,
  changePassword,
};
