import { getDb } from '../db/drizzle.js';
import { custom_roles } from '../models/customRole.js';
import { company_users } from '../models/team.js';
import {
  PERMISSION_MODULES,
  DEFAULT_ROLE_PERMISSIONS,
  ROLE_STARTER_PRESETS,
  sanitizePermissionsMap,
} from '../constants/permissions.js';
import { logActivityAudit } from '../services/auditLogService.js';
import { deleteCachedKeys } from '../services/redisCache.js';
import { eq, and, asc, ne, sql } from 'drizzle-orm';

let tableEnsured = false;

export const ensureCustomRolesTable = async (db) => {
  if (tableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS custom_roles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      name VARCHAR(80) NOT NULL,
      slug VARCHAR(80) NOT NULL,
      description TEXT,
      color VARCHAR(30) NOT NULL DEFAULT 'indigo',
      permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_by UUID,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_custom_roles_company_id ON custom_roles(company_id);`
  );
  await db.execute(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_roles_company_slug_unique ON custom_roles(company_id, LOWER(slug));`
  );
  await db.execute(
    sql`ALTER TABLE company_users ADD COLUMN IF NOT EXISTS custom_role_id UUID;`
  );
  tableEnsured = true;
};

const toSlug = (name) =>
  String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'custom-role';

const ALLOWED_COLORS = ['indigo', 'emerald', 'amber', 'rose', 'sky', 'violet', 'zinc'];

/**
 * GET /api/companies/:companyId/roles
 * Returns all custom roles, built-in permission definitions, starter presets, and caller's effective permissions.
 */
export const getCustomRoles = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureCustomRolesTable(db);

    const roles = await db
      .select()
      .from(custom_roles)
      .where(eq(custom_roles.company_id, company.id))
      .orderBy(asc(custom_roles.created_at));

    return res.status(200).json({
      success: true,
      roles,
      modules: PERMISSION_MODULES,
      presets: ROLE_STARTER_PRESETS,
      defaults: DEFAULT_ROLE_PERMISSIONS,
      myPermissions: req.companyPermissions || DEFAULT_ROLE_PERMISSIONS[req.companyRole] || {},
      myCustomRole: req.customRole || null,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/roles
 * Owner-only: Create a new custom role with granular permissions.
 */
export const createCustomRole = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureCustomRolesTable(db);

    const { name, description = '', color = 'indigo', permissions = {} } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Role name is required.' });
    }

    const cleanName = String(name).trim().slice(0, 80);
    const slug = toSlug(cleanName);

    if (['owner', 'admin', 'employee'].includes(slug)) {
      return res.status(400).json({
        success: false,
        error: `"${cleanName}" is a built-in role name. Please choose a different name.`,
      });
    }

    const [dup] = await db
      .select({ id: custom_roles.id })
      .from(custom_roles)
      .where(and(eq(custom_roles.company_id, company.id), sql`LOWER(${custom_roles.slug}) = LOWER(${slug})`))
      .limit(1);

    if (dup) {
      return res.status(409).json({
        success: false,
        error: `A custom role named "${cleanName}" already exists.`,
      });
    }

    const safeColor = ALLOWED_COLORS.includes(color) ? color : 'indigo';
    const safePerms = sanitizePermissionsMap(permissions);

    const [created] = await db
      .insert(custom_roles)
      .values({
        company_id: company.id,
        name: cleanName,
        slug,
        description: description ? String(description).trim() : null,
        color: safeColor,
        permissions: safePerms,
        created_by: req.user.id,
      })
      .returning();

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: 'custom_role_created',
      status: 'success',
      actorName: req.user.name || req.user.email,
      actorEmail: req.user.email,
      actorRole: req.companyRole,
      targetId: created.id,
      summary: `${req.user.name || req.user.email} created custom role "${created.name}"`,
    });

    await deleteCachedKeys([`dash:members:${company.id}`]);

    return res.status(201).json({
      success: true,
      role: created,
      message: `Custom role "${created.name}" created.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/roles/:roleId
 * Owner-only: Update a custom role's name, description, color, or permissions.
 */
export const updateCustomRole = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { roleId } = req.params;
    await ensureCustomRolesTable(db);

    const [existing] = await db
      .select()
      .from(custom_roles)
      .where(and(eq(custom_roles.id, roleId), eq(custom_roles.company_id, company.id)))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Custom role not found.' });
    }

    const { name, description, color, permissions } = req.body;
    let nextName = existing.name;
    let nextSlug = existing.slug;

    if (name !== undefined) {
      if (!String(name).trim()) {
        return res.status(400).json({ success: false, error: 'Role name cannot be empty.' });
      }
      nextName = String(name).trim().slice(0, 80);
      nextSlug = toSlug(nextName);
      if (['owner', 'admin', 'employee'].includes(nextSlug)) {
        return res.status(400).json({
          success: false,
          error: `"${nextName}" is reserved for a built-in role.`,
        });
      }
      const [dup] = await db
        .select({ id: custom_roles.id })
        .from(custom_roles)
        .where(
          and(
            eq(custom_roles.company_id, company.id),
            sql`LOWER(${custom_roles.slug}) = LOWER(${nextSlug})`,
            ne(custom_roles.id, roleId)
          )
        )
        .limit(1);
      if (dup) {
        return res.status(409).json({
          success: false,
          error: `Another custom role named "${nextName}" already exists.`,
        });
      }
    }

    const [updated] = await db
      .update(custom_roles)
      .set({
        name: nextName,
        slug: nextSlug,
        description:
          description !== undefined
            ? description
              ? String(description).trim()
              : null
            : existing.description,
        color: color !== undefined && ALLOWED_COLORS.includes(color) ? color : existing.color,
        permissions:
          permissions !== undefined
            ? sanitizePermissionsMap(permissions)
            : existing.permissions,
        updated_at: new Date(),
      })
      .where(and(eq(custom_roles.id, roleId), eq(custom_roles.company_id, company.id)))
      .returning();

    await deleteCachedKeys([`dash:members:${company.id}`]);

    return res.status(200).json({
      success: true,
      role: updated,
      message: `Custom role "${updated.name}" updated.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/roles/:roleId
 * Owner-only: Delete a custom role and safely clear it from any assigned members.
 */
export const deleteCustomRole = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { roleId } = req.params;
    await ensureCustomRolesTable(db);

    const [deleted] = await db
      .delete(custom_roles)
      .where(and(eq(custom_roles.id, roleId), eq(custom_roles.company_id, company.id)))
      .returning({ id: custom_roles.id, name: custom_roles.name });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Custom role not found.' });
    }

    // Safely detach deleted role from any members who had it
    await db
      .update(company_users)
      .set({ custom_role_id: null })
      .where(
        and(
          eq(company_users.company_id, company.id),
          eq(company_users.custom_role_id, roleId)
        )
      );

    await deleteCachedKeys([`dash:members:${company.id}`]);

    return res.status(200).json({
      success: true,
      message: `Custom role "${deleted.name}" deleted.`,
    });
  } catch (err) {
    next(err);
  }
};
