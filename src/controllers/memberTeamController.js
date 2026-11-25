import bcrypt from 'bcryptjs';
import { getDb } from '../db/drizzle.js';
import { company_users, teams, team_members } from '../models/team.js';
import { users } from '../models/user.js';
import { eq, and, inArray, desc, sql } from 'drizzle-orm';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ASSIGNABLE_ROLES = ['admin', 'employee'];
const VALID_STATUSES = ['active', 'invited', 'disabled'];

const safeMemberSelect = {
  id: company_users.id,
  company_id: company_users.company_id,
  user_id: company_users.user_id,
  name: company_users.name,
  email: company_users.email,
  role: company_users.role,
  status: company_users.status,
  created_at: company_users.created_at,
  updated_at: company_users.updated_at,
};

/**
 * Ensure legacy companies have their creator recorded as 'owner' in company_users.
 */
async function ensureOwnerInCompanyUsers(db, company) {
  if (!company?.user_id) return;

  const [existingOwner] = await db
    .select({ id: company_users.id })
    .from(company_users)
    .where(and(eq(company_users.company_id, company.id), eq(company_users.role, 'owner')))
    .limit(1);

  if (existingOwner) return;

  const [ownerUser] = await db
    .select()
    .from(users)
    .where(eq(users.id, company.user_id))
    .limit(1);

  if (!ownerUser) return;

  try {
    await db.insert(company_users).values({
      company_id: company.id,
      user_id: ownerUser.id,
      name: ownerUser.name,
      email: ownerUser.email,
      password_hash: ownerUser.password_hash || 'OWNER_MANAGED',
      role: 'owner',
      status: 'active',
    });
  } catch {
    // Ignore race conditions / duplicate index
  }
}

/**
 * GET /api/companies/:companyId/members
 * List all company members (excluding password_hash) along with their assigned teams.
 */
export const getCompanyMembers = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;

    await ensureOwnerInCompanyUsers(db, company);

    const members = await db
      .select(safeMemberSelect)
      .from(company_users)
      .where(eq(company_users.company_id, company.id))
      .orderBy(desc(company_users.created_at));

    const memberIds = members.map((m) => m.id);
    const teamsByMember = new Map();

    if (memberIds.length > 0) {
      const assignments = await db
        .select({
          company_user_id: team_members.company_user_id,
          team_id: teams.id,
          team_name: teams.name,
          role_in_team: team_members.role_in_team,
          assigned_at: team_members.assigned_at,
        })
        .from(team_members)
        .innerJoin(teams, eq(team_members.team_id, teams.id))
        .where(inArray(team_members.company_user_id, memberIds));

      for (const row of assignments) {
        const list = teamsByMember.get(row.company_user_id) || [];
        list.push({
          id: row.team_id,
          name: row.team_name,
          role_in_team: row.role_in_team,
          assigned_at: row.assigned_at,
        });
        teamsByMember.set(row.company_user_id, list);
      }
    }

    const enriched = members.map((m) => ({
      ...m,
      teams: teamsByMember.get(m.id) || [],
    }));

    return res.status(200).json({
      success: true,
      currentRole: req.companyRole,
      members: enriched,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/members
 * Add a company member (admin or employee) with hashed password.
 * Restricted to owner / admin.
 */
export const addCompanyMember = async (req, res, next) => {
  try {
    const { name = '', email, password, role = 'employee' } = req.body;
    const db = getDb();
    const company = req.company;

    if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }

    if (!password || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters long.' });
    }

    const normalizedRole = String(role).toLowerCase().trim();
    if (!ASSIGNABLE_ROLES.includes(normalizedRole)) {
      return res.status(400).json({
        success: false,
        error: 'Role must be either "admin" or "employee".',
      });
    }

    const normalizedEmail = email.toLowerCase().trim();

    // Check duplicate email in this company
    const [existing] = await db
      .select({ id: company_users.id })
      .from(company_users)
      .where(
        and(
          eq(company_users.company_id, company.id),
          sql`LOWER(${company_users.email}) = LOWER(${normalizedEmail})`
        )
      )
      .limit(1);

    if (existing) {
      return res.status(409).json({
        success: false,
        error: 'A member with this email already exists in this company.',
      });
    }

    // Link user_id if a main user already exists with this email
    const [linkedUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`LOWER(${users.email}) = LOWER(${normalizedEmail})`)
      .limit(1);

    const salt = await bcrypt.genSalt(10);
    const password_hash = await bcrypt.hash(password, salt);

    const displayName =
      typeof name === 'string' && name.trim().length > 0
        ? name.trim()
        : normalizedEmail.split('@')[0];

    const [created] = await db
      .insert(company_users)
      .values({
        company_id: company.id,
        user_id: linkedUser?.id || null,
        name: displayName,
        email: normalizedEmail,
        password_hash,
        role: normalizedRole,
        status: 'active',
      })
      .returning(safeMemberSelect);

    return res.status(201).json({
      success: true,
      message: `Member ${created.email} added as ${created.role}.`,
      member: { ...created, teams: [] },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/members/:memberId
 * Update a member's role, status, or name. Restricted to owner / admin.
 */
export const updateCompanyMember = async (req, res, next) => {
  try {
    const { memberId } = req.params;
    const { role, status, name } = req.body;
    const db = getDb();
    const company = req.company;

    const [target] = await db
      .select()
      .from(company_users)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)))
      .limit(1);

    if (!target) {
      return res.status(404).json({ success: false, error: 'Company member not found.' });
    }

    if (target.role === 'owner') {
      return res.status(403).json({
        success: false,
        error: 'Cannot modify or demote the company owner.',
      });
    }

    if (target.role === 'admin' && req.companyRole !== 'owner') {
      return res.status(403).json({
        success: false,
        error: 'Only the company owner can modify an admin.',
      });
    }

    const updates = { updated_at: new Date() };

    if (role !== undefined) {
      const normalizedRole = String(role).toLowerCase().trim();
      if (!ASSIGNABLE_ROLES.includes(normalizedRole)) {
        return res.status(400).json({
          success: false,
          error: 'Role must be either "admin" or "employee".',
        });
      }
      updates.role = normalizedRole;
    }

    if (status !== undefined) {
      const normalizedStatus = String(status).toLowerCase().trim();
      if (!VALID_STATUSES.includes(normalizedStatus)) {
        return res.status(400).json({
          success: false,
          error: 'Status must be "active", "invited", or "disabled".',
        });
      }
      updates.status = normalizedStatus;
    }

    if (name !== undefined && typeof name === 'string') {
      updates.name = name.trim();
    }

    const [updated] = await db
      .update(company_users)
      .set(updates)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)))
      .returning(safeMemberSelect);

    return res.status(200).json({
      success: true,
      message: 'Member updated successfully.',
      member: updated,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/members/:memberId
 * Remove a member from the company. Restricted to owner / admin.
 */
export const deleteCompanyMember = async (req, res, next) => {
  try {
    const { memberId } = req.params;
    const db = getDb();
    const company = req.company;

    const [target] = await db
      .select()
      .from(company_users)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)))
      .limit(1);

    if (!target) {
      return res.status(404).json({ success: false, error: 'Company member not found.' });
    }

    if (target.role === 'owner') {
      return res.status(403).json({
        success: false,
        error: 'Cannot remove the company owner.',
      });
    }

    if (target.role === 'admin' && req.companyRole !== 'owner') {
      return res.status(403).json({
        success: false,
        error: 'Only the company owner can remove an admin.',
      });
    }

    await db
      .delete(company_users)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)));

    return res.status(200).json({
      success: true,
      message: `Member "${target.email}" removed from company.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/teams
 * List all teams in the company along with their assigned members.
 */
export const getCompanyTeams = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;

    const companyTeams = await db
      .select()
      .from(teams)
      .where(eq(teams.company_id, company.id))
      .orderBy(desc(teams.created_at));

    const teamIds = companyTeams.map((t) => t.id);
    const membersByTeam = new Map();

    if (teamIds.length > 0) {
      const assignments = await db
        .select({
          team_id: team_members.team_id,
          role_in_team: team_members.role_in_team,
          assigned_at: team_members.assigned_at,
          member_id: company_users.id,
          name: company_users.name,
          email: company_users.email,
          role: company_users.role,
          status: company_users.status,
        })
        .from(team_members)
        .innerJoin(company_users, eq(team_members.company_user_id, company_users.id))
        .where(inArray(team_members.team_id, teamIds));

      for (const row of assignments) {
        const list = membersByTeam.get(row.team_id) || [];
        list.push({
          id: row.member_id,
          name: row.name,
          email: row.email,
          role: row.role,
          status: row.status,
          role_in_team: row.role_in_team,
          assigned_at: row.assigned_at,
        });
        membersByTeam.set(row.team_id, list);
      }
    }

    const enrichedTeams = companyTeams.map((t) => ({
      ...t,
      members: membersByTeam.get(t.id) || [],
    }));

    return res.status(200).json({
      success: true,
      currentRole: req.companyRole,
      teams: enrichedTeams,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/teams
 * Create a new team under the company. Restricted to owner / admin.
 */
export const createCompanyTeam = async (req, res, next) => {
  try {
    const { name, description = '' } = req.body;
    const db = getDb();
    const company = req.company;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Team name is required.' });
    }

    const trimmedName = name.trim();

    const [existing] = await db
      .select({ id: teams.id })
      .from(teams)
      .where(
        and(
          eq(teams.company_id, company.id),
          sql`LOWER(${teams.name}) = LOWER(${trimmedName})`
        )
      )
      .limit(1);

    if (existing) {
      return res.status(409).json({
        success: false,
        error: `A team named "${trimmedName}" already exists in this company.`,
      });
    }

    const createdBy =
      req.user.accountType === 'user' ? req.user.id : (req.user.user_id || null);

    const [created] = await db
      .insert(teams)
      .values({
        company_id: company.id,
        name: trimmedName,
        description: typeof description === 'string' ? description.trim() : '',
        created_by: createdBy,
      })
      .returning();

    return res.status(201).json({
      success: true,
      message: `Team "${created.name}" created successfully.`,
      team: { ...created, members: [] },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/teams/:teamId
 * Delete a team. Restricted to owner / admin.
 */
export const deleteCompanyTeam = async (req, res, next) => {
  try {
    const { teamId } = req.params;
    const db = getDb();
    const company = req.company;

    const [deleted] = await db
      .delete(teams)
      .where(and(eq(teams.id, teamId), eq(teams.company_id, company.id)))
      .returning({ id: teams.id, name: teams.name });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Team not found.' });
    }

    return res.status(200).json({
      success: true,
      message: `Team "${deleted.name}" deleted.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/teams/:teamId/members
 * Assign one or more existing company_users to a team. Restricted to owner / admin.
 */
export const assignTeamMembers = async (req, res, next) => {
  try {
    const { teamId } = req.params;
    const { company_user_id, company_user_ids, role_in_team = 'member' } = req.body;
    const db = getDb();
    const company = req.company;

    const idsToAssign = Array.isArray(company_user_ids)
      ? company_user_ids.filter(Boolean)
      : company_user_id
      ? [company_user_id]
      : [];

    if (idsToAssign.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Provide at least one company_user_id to assign.',
      });
    }

    const [team] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.company_id, company.id)))
      .limit(1);

    if (!team) {
      return res.status(404).json({ success: false, error: 'Team not found in this company.' });
    }

    // Verify all members belong to this company
    const validMembers = await db
      .select(safeMemberSelect)
      .from(company_users)
      .where(
        and(
          eq(company_users.company_id, company.id),
          inArray(company_users.id, idsToAssign)
        )
      );

    if (validMembers.length !== idsToAssign.length) {
      return res.status(400).json({
        success: false,
        error: 'One or more selected members do not belong to this company.',
      });
    }

    // Insert with conflict protection so members are never duplicated in the same team
    const roleLabel = typeof role_in_team === 'string' && role_in_team.trim() ? role_in_team.trim() : 'member';
    for (const member of validMembers) {
      await db
        .insert(team_members)
        .values({
          team_id: team.id,
          company_user_id: member.id,
          role_in_team: roleLabel,
        })
        .onConflictDoNothing();
    }

    return res.status(200).json({
      success: true,
      message: `Assigned ${validMembers.length} member${validMembers.length === 1 ? '' : 's'} to "${team.name}".`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/teams/:teamId/members/:companyUserId
 * Remove a member from a team. Restricted to owner / admin.
 */
export const removeTeamMember = async (req, res, next) => {
  try {
    const { teamId, companyUserId } = req.params;
    const db = getDb();
    const company = req.company;

    const [team] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.company_id, company.id)))
      .limit(1);

    if (!team) {
      return res.status(404).json({ success: false, error: 'Team not found in this company.' });
    }

    const [removed] = await db
      .delete(team_members)
      .where(
        and(
          eq(team_members.team_id, team.id),
          eq(team_members.company_user_id, companyUserId)
        )
      )
      .returning();

    if (!removed) {
      return res.status(404).json({
        success: false,
        error: 'Member is not assigned to this team.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Member removed from team.',
    });
  } catch (err) {
    next(err);
  }
};

export default {
  getCompanyMembers,
  addCompanyMember,
  updateCompanyMember,
  deleteCompanyMember,
  getCompanyTeams,
  createCompanyTeam,
  deleteCompanyTeam,
  assignTeamMembers,
  removeTeamMember,
};
