import { getDb } from '../db/drizzle.js';
import { companies } from '../models/company.js';
import { company_users } from '../models/team.js';
import { eq, and, or, sql } from 'drizzle-orm';

/**
 * Resolve a user's effective role within a given company ('owner' | 'admin' | 'employee' | null).
 */
export async function resolveCompanyRole(user, companyId) {
  if (!user || !companyId) return { company: null, role: null };

  const db = getDb();
  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (!company) {
    return { company: null, role: null };
  }

  // 1. Company member account (logged in via company_users credentials)
  if (user.accountType === 'company_user') {
    if (user.company_id !== company.id) {
      return { company, role: null };
    }
    const [member] = await db
      .select()
      .from(company_users)
      .where(and(eq(company_users.id, user.id), eq(company_users.company_id, company.id)))
      .limit(1);

    if (!member || member.status === 'disabled') {
      return { company, role: null };
    }
    return { company, role: member.role };
  }

  // 2. Main user account who created/owns the company
  if (company.user_id === user.id) {
    return { company, role: 'owner' };
  }

  // 3. Main user account linked as a member in company_users
  const [membership] = await db
    .select()
    .from(company_users)
    .where(
      and(
        eq(company_users.company_id, company.id),
        or(
          eq(company_users.user_id, user.id),
          sql`LOWER(${company_users.email}) = LOWER(${user.email})`
        )
      )
    )
    .limit(1);

  if (!membership || membership.status === 'disabled') {
    return { company, role: null };
  }

  return { company, role: membership.role };
}

/**
 * Express middleware to enforce company-level Role-Based Access Control (RBAC).
 * @param  {...('owner'|'admin'|'employee')} allowedRoles
 */
export const requireCompanyRole = (...allowedRoles) => {
  return async (req, res, next) => {
    try {
      if (!req.user) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const companyId =
        req.params.companyId ||
        req.params.company_id ||
        req.params.id ||
        req.body?.company_id ||
        req.query?.company_id;

      if (!companyId) {
        return res.status(400).json({ success: false, error: 'Company ID is required.' });
      }

      const { company, role } = await resolveCompanyRole(req.user, companyId);

      if (!company) {
        return res.status(404).json({ success: false, error: 'Company not found.' });
      }

      if (!role) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: you are not a member of this company.',
        });
      }

      if (allowedRoles.length > 0 && !allowedRoles.includes(role)) {
        return res.status(403).json({
          success: false,
          error: `Forbidden: requires one of the following company roles: ${allowedRoles.join(', ')}. Your role is "${role}".`,
        });
      }

      req.company = company;
      req.companyRole = role;
      next();
    } catch (err) {
      next(err);
    }
  };
};
