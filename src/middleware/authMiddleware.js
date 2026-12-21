import jwt from 'jsonwebtoken';
import { getDb } from '../db/drizzle.js';
import { users } from '../models/user.js';
import { company_users } from '../models/team.js';
import { eq } from 'drizzle-orm';

/**
 * Middleware to verify JWT token and authenticate user
 */
export const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const queryToken = req.query?.token ? String(req.query.token) : null;
    if ((!authHeader || !authHeader.startsWith('Bearer ')) && !queryToken) {
      return res.status(401).json({
        success: false,
        error: 'Access denied. Bearer token missing.',
      });
    }

    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : queryToken;
    const secret = process.env.JWT_SECRET || 'supersecret_jwt_key_ai_automation_sas_2026';

    let decoded;
    try {
      decoded = jwt.verify(token, secret);
    } catch (tokenErr) {
      if (tokenErr.name === 'TokenExpiredError') {
        return res.status(401).json({
          success: false,
          error: 'Token has expired. Please log in again.',
        });
      }
      return res.status(401).json({
        success: false,
        error: 'Invalid token signature.',
      });
    }

    // Fetch user from DB using Drizzle
    const db = getDb();

    if (decoded.accountType === 'company_user') {
      const [member] = await db
        .select({
          id: company_users.id,
          company_id: company_users.company_id,
          user_id: company_users.user_id,
          name: company_users.name,
          email: company_users.email,
          role: company_users.role,
          status: company_users.status,
          created_at: company_users.created_at,
          updated_at: company_users.updated_at,
        })
        .from(company_users)
        .where(eq(company_users.id, decoded.id))
        .limit(1);

      if (!member) {
        return res.status(401).json({
          success: false,
          error: 'The company member belonging to this token no longer exists.',
        });
      }

      if (member.status === 'disabled') {
        return res.status(403).json({
          success: false,
          error: 'Your company member account has been disabled.',
        });
      }

      req.user = {
        id: member.id,
        company_id: member.company_id,
        user_id: member.user_id,
        name: member.name || member.email.split('@')[0],
        email: member.email,
        role: member.role,
        accountType: 'company_user',
        is_active: member.status === 'active',
        created_at: member.created_at,
        updated_at: member.updated_at,
      };
      return next();
    }

    const [user] = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        avatar_url: users.avatar_url,
        is_active: users.is_active,
        created_at: users.created_at,
        updated_at: users.updated_at,
      })
      .from(users)
      .where(eq(users.id, decoded.id))
      .limit(1);

    if (!user) {
      return res.status(401).json({
        success: false,
        error: 'The user belonging to this token no longer exists.',
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        error: 'Your account has been deactivated.',
      });
    }

    // Attach user to request object
    req.user = { ...user, accountType: 'user' };
    next();
  } catch (err) {
    next(err);
  }
};

/**
 * Middleware to restrict route access to specific roles
 * @param  {...string} roles - e.g. 'admin', 'moderator'
 */
export const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required.',
      });
    }

    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: `Forbidden: requires one of the following roles: ${roles.join(', ')}`,
      });
    }

    next();
  };
};

export default { verifyToken, requireRole };
