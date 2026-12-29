import { getDb } from '../db/drizzle.js';
import { companies } from '../models/company.js';
import { company_users } from '../models/team.js';
import { custom_roles } from '../models/customRole.js';
import { DEFAULT_ROLE_PERMISSIONS, sanitizePermissionsMap } from '../constants/permissions.js';
import { eq, and, or, sql } from 'drizzle-orm';

async function resolvePermissionsForMember(db, companyId, role, customRoleId) {
  if (role === 'owner') {
    return { customRole: null, permissions: DEFAULT_ROLE_PERMISSIONS.owner };
  }
  if (customRoleId) {
    try {
      const [cr] = await db
        .select({
          id: custom_roles.id,
          name: custom_roles.name,
          slug: custom_roles.slug,
          color: custom_roles.color,
          permissions: custom_roles.permissions,
        })
        .from(custom_roles)
        .where(and(eq(custom_roles.id, customRoleId), eq(custom_roles.company_id, companyId)))
        .limit(1);
      if (cr) {
        return {
          customRole: { id: cr.id, name: cr.name, slug: cr.slug, color: cr.color },
          permissions: sanitizePermissionsMap(cr.permissions),
        };
      }
    } catch {
      // Fall back to base role defaults if custom_roles table is not ready yet
    }
  }
  return {
    customRole: null,
    permissions: DEFAULT_ROLE_PERMISSIONS[role] || DEFAULT_ROLE_PERMISSIONS.employee,
  };
}

/**
 * Resolve a user's effective role & granular permissions within a given company.
 */
export async function resolveCompanyRole(user, companyId) {
  if (!user || !companyId) return { company: null, role: null, customRole: null, permissions: null };

  const db = getDb();
  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (!company) {
    return { company: null, role: null, customRole: null, permissions: null };
  }

  // 1. Company member account (logged in via company_users credentials)
  if (user.accountType === 'company_user') {
    if (user.company_id !== company.id) {
      return { company, role: null, customRole: null, permissions: null };
    }
    const [member] = await db
      .select()
      .from(company_users)
      .where(and(eq(company_users.id, user.id), eq(company_users.company_id, company.id)))
      .limit(1);

    if (!member || member.status === 'disabled') {
      return { company, role: null, customRole: null, permissions: null };
    }
    const { customRole, permissions } = await resolvePermissionsForMember(
      db,
      company.id,
      member.role,
      member.custom_role_id
    );
    return { company, role: member.role, customRole, permissions };
  }

  // 2. Main user account who created/owns the company
  if (company.user_id === user.id) {
    return {
      company,
      role: 'owner',
      customRole: null,
      permissions: DEFAULT_ROLE_PERMISSIONS.owner,
    };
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
    return { company, role: null, customRole: null, permissions: null };
  }

  const { customRole, permissions } = await resolvePermissionsForMember(
    db,
    company.id,
    membership.role,
    membership.custom_role_id
  );
  return { company, role: membership.role, customRole, permissions };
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

      const { company, role, customRole, permissions } = await resolveCompanyRole(req.user, companyId);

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
      req.customRole = customRole;
      req.companyPermissions = permissions;
      next();
    } catch (err) {
      next(err);
    }
  };
};

/**
 * Express middleware to enforce a specific granular permission key (owners always pass).
 */
export const requireCompanyPermission = (permissionKey) => {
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

      const { company, role, customRole, permissions } = await resolveCompanyRole(req.user, companyId);
      if (!company) {
        return res.status(404).json({ success: false, error: 'Company not found.' });
      }
      if (!role) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: you are not a member of this company.',
        });
      }
      if (role !== 'owner' && !permissions?.[permissionKey]) {
        return res.status(403).json({
          success: false,
          error: `Forbidden: your role lacks the "${permissionKey}" permission.`,
        });
      }

      req.company = company;
      req.companyRole = role;
      req.customRole = customRole;
      req.companyPermissions = permissions;
      next();
    } catch (err) {
      next(err);
    }
  };
};
