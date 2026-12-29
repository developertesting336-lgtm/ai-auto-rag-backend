import bcrypt from 'bcryptjs';
import { getDb } from '../db/drizzle.js';
import { company_users, teams, team_members } from '../models/team.js';
import { custom_roles } from '../models/customRole.js';
import { ensureCustomRolesTable } from './customRoleController.js';
import { users } from '../models/user.js';
import { refresh_tokens } from '../models/refreshToken.js';
import { email_campaigns, campaign_email_logs } from '../models/campaign.js';
import { inbound_emails, email_notes, email_reads } from '../models/emailIntegration.js';
import { unipile_accounts } from '../models/unipileAccount.js';
import { connected_emails } from '../models/connectedEmail.js';
import { ai_models } from '../models/aiModel.js';
import { company_policies } from '../models/company.js';
import { decryptKey } from '../utils/crypto.js';
import { getCachedJson, setCachedJson, deleteCachedKeys, deleteCachedByPattern } from '../services/redisCache.js';
import { classifyEmailTagWithOwnerAi } from '../services/emailTaggingService.js';
import { executeAiModelInference } from '../services/aiInferenceService.js';
import { generateEmbeddings } from '../services/embeddingService.js';
import { querySimilarPolicyChunks } from '../services/pineconeService.js';
import { fetchUnipileEmailById, fetchUnipileEmailsList, sendUnipileEmail, fetchUnipileAttachment } from '../services/unipileService.js';
import { registerSseClient, setMailPresence, broadcastCompanyEvent } from '../services/realtimeInboxService.js';
import { logActivityAudit } from '../services/auditLogService.js';
import { eq, and, or, inArray, desc, asc, ne, isNull, sql } from 'drizzle-orm';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ASSIGNABLE_ROLES = ['admin', 'employee'];
const VALID_STATUSES = ['active', 'invited', 'disabled'];

function normalizeThreadSubject(subject) {
  return String(subject || '')
    .replace(/^((re|fwd|fw)\s*:\s*)+/gi, '')
    .trim()
    .toLowerCase();
}

function extractThreadInfo(rawPayload, subject, fallbackId) {
  const emailObj =
    rawPayload?.payload?.email ||
    rawPayload?.payload?.message ||
    rawPayload?.email ||
    rawPayload?.message ||
    rawPayload?.data ||
    rawPayload ||
    {};

  const threadId = emailObj?.thread_id || rawPayload?.thread_id || null;
  const rawReplyTo = emailObj?.in_reply_to || rawPayload?.in_reply_to || null;
  const inReplyTo =
    typeof rawReplyTo === 'object' && rawReplyTo !== null
      ? rawReplyTo.message_id || rawReplyTo.id || null
      : rawReplyTo;

  const cleanSubj = normalizeThreadSubject(subject);
  const thread_key = threadId
    ? `thread:${threadId}`
    : cleanSubj && cleanSubj !== 'no subject'
    ? `subj:${cleanSubj}`
    : `id:${fallbackId}`;

  return {
    thread_key,
    in_reply_to: inReplyTo ? String(inReplyTo) : null,
  };
}

function extractAttachmentsFromPayload(rawPayload, unipileLive = null) {
  const emailObj =
    rawPayload?.payload?.email ||
    rawPayload?.payload?.message ||
    rawPayload?.email ||
    rawPayload?.message ||
    rawPayload?.data ||
    rawPayload ||
    {};

  const rawList = Array.isArray(unipileLive?.attachments) && unipileLive.attachments.length > 0
    ? unipileLive.attachments
    : Array.isArray(emailObj?.attachments)
    ? emailObj.attachments
    : Array.isArray(rawPayload?.attachments)
    ? rawPayload.attachments
    : [];

  return rawList
    .filter(Boolean)
    .map((att, idx) => ({
      id: String(att.id || att.attachment_id || att.part_id || idx),
      name: String(att.name || att.filename || att.file_name || `attachment-${idx + 1}`),
      content_type: String(att.content_type || att.mime_type || att.mimetype || 'application/octet-stream'),
      size: Number(att.size || att.file_size || 0) || undefined,
    }));
}

let emailReadsTableReady = false;
async function ensureEmailReadsTable(db) {
  if (emailReadsTableReady) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS email_reads (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        mail_id UUID NOT NULL,
        user_id UUID NOT NULL,
        read_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_reads_unique ON email_reads(company_id, mail_id, user_id);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_email_reads_user_company ON email_reads(company_id, user_id);`);
    emailReadsTableReady = true;
  } catch {
    // Non-fatal if already exists
  }
}

const safeMemberSelect = {
  id: company_users.id,
  company_id: company_users.company_id,
  user_id: company_users.user_id,
  name: company_users.name,
  email: company_users.email,
  role: company_users.role,
  custom_role_id: company_users.custom_role_id,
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

async function invalidateMemberTeamCaches(companyId) {
  await deleteCachedKeys([`dash:members:${companyId}`]);
  await deleteCachedByPattern(`dash:teams:${companyId}:*`);
}

/**
 * GET /api/companies/:companyId/members
 * List all company members (excluding password_hash) along with their assigned teams.
 */
export const getCompanyMembers = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const cacheKey = `dash:members:${company.id}`;
    const cached = await getCachedJson(cacheKey);
    if (cached && Array.isArray(cached.members)) {
      return res.status(200).json({
        success: true,
        currentRole: req.companyRole,
        members: cached.members,
        cached: true,
      });
    }

    await ensureCustomRolesTable(db);
    await ensureOwnerInCompanyUsers(db, company);

    const [members, customRoleRows] = await Promise.all([
      db
        .select(safeMemberSelect)
        .from(company_users)
        .where(eq(company_users.company_id, company.id))
        .orderBy(desc(company_users.created_at)),
      db
        .select({
          id: custom_roles.id,
          name: custom_roles.name,
          color: custom_roles.color,
        })
        .from(custom_roles)
        .where(eq(custom_roles.company_id, company.id)),
    ]);
    const customRoleMap = new Map(customRoleRows.map((r) => [r.id, r]));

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

    const enriched = members.map((m) => {
      const cr = m.custom_role_id ? customRoleMap.get(m.custom_role_id) : null;
      return {
        ...m,
        custom_role_name: cr?.name || null,
        custom_role_color: cr?.color || null,
        teams: teamsByMember.get(m.id) || [],
      };
    });

    await setCachedJson(cacheKey, { members: enriched }, 3600);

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
    const { name = '', email, password, role = 'employee', custom_role_id = null } = req.body;
    const db = getDb();
    await ensureCustomRolesTable(db);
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

    let resolvedCustomRoleId = null;
    let resolvedCustomRole = null;
    if (custom_role_id) {
      const [cr] = await db
        .select({ id: custom_roles.id, name: custom_roles.name, color: custom_roles.color })
        .from(custom_roles)
        .where(and(eq(custom_roles.id, custom_role_id), eq(custom_roles.company_id, company.id)))
        .limit(1);
      if (cr) {
        resolvedCustomRoleId = cr.id;
        resolvedCustomRole = cr;
      }
    }

    const [created] = await db
      .insert(company_users)
      .values({
        company_id: company.id,
        user_id: linkedUser?.id || null,
        name: displayName,
        email: normalizedEmail,
        password_hash,
        role: normalizedRole,
        custom_role_id: resolvedCustomRoleId,
        status: 'active',
      })
      .returning(safeMemberSelect);

    await invalidateMemberTeamCaches(company.id);

    return res.status(201).json({
      success: true,
      message: `Member ${created.email} added as ${resolvedCustomRole?.name || created.role}.`,
      member: {
        ...created,
        custom_role_name: resolvedCustomRole?.name || null,
        custom_role_color: resolvedCustomRole?.color || null,
        teams: [],
      },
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
    const { role, status, name, email, password, custom_role_id } = req.body;
    const db = getDb();
    await ensureCustomRolesTable(db);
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

    if (email !== undefined) {
      if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
        return res.status(400).json({ success: false, error: 'A valid email address is required.' });
      }
      const normalizedEmail = email.toLowerCase().trim();
      const [dup] = await db
        .select({ id: company_users.id })
        .from(company_users)
        .where(
          and(
            eq(company_users.company_id, company.id),
            sql`LOWER(${company_users.email}) = LOWER(${normalizedEmail})`,
            ne(company_users.id, memberId)
          )
        )
        .limit(1);

      if (dup) {
        return res.status(409).json({
          success: false,
          error: 'Another member with this email already exists in this company.',
        });
      }
      updates.email = normalizedEmail;
    }

    if (custom_role_id !== undefined) {
      if (!custom_role_id) {
        updates.custom_role_id = null;
      } else {
        const [cr] = await db
          .select({ id: custom_roles.id })
          .from(custom_roles)
          .where(and(eq(custom_roles.id, custom_role_id), eq(custom_roles.company_id, company.id)))
          .limit(1);
        if (!cr) {
          return res.status(400).json({ success: false, error: 'Selected custom role not found.' });
        }
        updates.custom_role_id = cr.id;
      }
    }

    if (password !== undefined && typeof password === 'string' && password.length > 0) {
      if (password.length < 6) {
        return res.status(400).json({
          success: false,
          error: 'Password must be at least 6 characters long.',
        });
      }
      const salt = await bcrypt.genSalt(10);
      updates.password_hash = await bcrypt.hash(password, salt);
    }

    const [updated] = await db
      .update(company_users)
      .set(updates)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)))
      .returning(safeMemberSelect);

    // Revoke all refresh token sessions if member was disabled or had role/password changed
    if (updates.status === 'disabled' || updates.role || updates.password_hash) {
      await db.delete(refresh_tokens).where(eq(refresh_tokens.user_id, memberId));
    }

    await invalidateMemberTeamCaches(company.id);

    if (updates.role || updates.status) {
      await logActivityAudit({
        companyId: company.id,
        userId: company.user_id,
        category: 'team_action',
        action: updates.role ? 'role_updated' : 'member_status_updated',
        status: 'success',
        actorName: req.user.name || req.user.email,
        actorEmail: req.user.email,
        actorRole: req.companyRole,
        targetId: memberId,
        summary: `Updated member ${updated.name || updated.email}: ${[
          updates.role ? `role → ${updates.role}` : null,
          updates.status ? `status → ${updates.status}` : null,
        ]
          .filter(Boolean)
          .join(', ')}`,
        payload: { memberId, memberEmail: updated.email, updates: { role: updates.role, status: updates.status } },
      });
    }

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

    await db.delete(refresh_tokens).where(eq(refresh_tokens.user_id, memberId));

    await db
      .delete(company_users)
      .where(and(eq(company_users.id, memberId), eq(company_users.company_id, company.id)));

    await invalidateMemberTeamCaches(company.id);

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
    const teamCacheScope = req.companyRole === 'employee' ? req.user.id : 'all';
    const cacheKey = `dash:teams:${company.id}:${teamCacheScope}`;
    const cached = await getCachedJson(cacheKey);
    if (cached && Array.isArray(cached.teams)) {
      return res.status(200).json({
        success: true,
        currentRole: req.companyRole,
        teams: cached.teams,
        cached: true,
      });
    }

    const companyTeams = await db
      .select()
      .from(teams)
      .where(eq(teams.company_id, company.id))
      .orderBy(desc(teams.created_at));

    const teamIds = companyTeams.map((t) => t.id);
    const membersByTeam = new Map();
    const emailsByTeam = new Map();

    if (teamIds.length > 0) {
      const [assignments, teamEmails] = await Promise.all([
        db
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
          .where(inArray(team_members.team_id, teamIds)),
        db
          .select({
            id: connected_emails.id,
            team_id: connected_emails.team_id,
            label: connected_emails.label,
            email_address: connected_emails.email_address,
            unipile_account_id: connected_emails.unipile_account_id,
          })
          .from(connected_emails)
          .where(inArray(connected_emails.team_id, teamIds)),
      ]);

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

      for (const ce of teamEmails) {
        if (!ce.team_id) continue;
        const list = emailsByTeam.get(ce.team_id) || [];
        list.push({
          id: ce.id,
          label: ce.label,
          email_address: ce.email_address,
          unipile_account_id: ce.unipile_account_id,
        });
        emailsByTeam.set(ce.team_id, list);
      }
    }

    let enrichedTeams = companyTeams.map((t) => ({
      ...t,
      members: membersByTeam.get(t.id) || [],
      connected_emails: emailsByTeam.get(t.id) || [],
    }));

    // Employees should only see teams they are assigned to
    if (req.companyRole === 'employee') {
      const userEmail = req.user.email?.toLowerCase();
      enrichedTeams = enrichedTeams.filter((t) =>
        t.members.some(
          (m) =>
            m.id === req.user.id ||
            (userEmail && m.email?.toLowerCase() === userEmail)
        )
      );
    }

    await setCachedJson(cacheKey, { teams: enrichedTeams }, 3600);

    return res.status(200).json({
      success: true,
      currentRole: req.companyRole,
      teams: enrichedTeams,
    });
  } catch (err) {
    next(err);
  }
};

function parseReplyGoalMinutes(value) {
  if (value === undefined || value === null || value === '') {
    return { value: null };
  }
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 43200) {
    return { error: 'Team reply goal must be a whole number between 1 and 43200 minutes (30 days).' };
  }
  return { value: num };
}

/**
 * POST /api/companies/:companyId/teams
 * Create a new team under the company. Restricted to owner / admin.
 */
export const createCompanyTeam = async (req, res, next) => {
  try {
    const { name, description = '', reply_goal_minutes } = req.body;
    const db = getDb();
    const company = req.company;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Team name is required.' });
    }

    const parsedGoal = parseReplyGoalMinutes(reply_goal_minutes);
    if (parsedGoal.error) {
      return res.status(400).json({ success: false, error: parsedGoal.error });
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
        reply_goal_minutes: parsedGoal.value,
        created_by: createdBy,
      })
      .returning();

    await invalidateMemberTeamCaches(company.id);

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
 * PUT /api/companies/:companyId/teams/:teamId
 * Update team name, description, or reply_goal_minutes. Restricted to owner / admin.
 */
export const updateCompanyTeam = async (req, res, next) => {
  try {
    const { teamId } = req.params;
    const { name, description, reply_goal_minutes } = req.body;
    const db = getDb();
    const company = req.company;

    const [existingTeam] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.company_id, company.id)))
      .limit(1);

    if (!existingTeam) {
      return res.status(404).json({ success: false, error: 'Team not found.' });
    }

    const updates = { updated_at: new Date() };

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return res.status(400).json({ success: false, error: 'Team name cannot be empty.' });
      }
      const trimmedName = name.trim();
      const [dup] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            eq(teams.company_id, company.id),
            sql`LOWER(${teams.name}) = LOWER(${trimmedName})`,
            ne(teams.id, teamId)
          )
        )
        .limit(1);

      if (dup) {
        return res.status(409).json({
          success: false,
          error: `Another team named "${trimmedName}" already exists in this company.`,
        });
      }
      updates.name = trimmedName;
    }

    if (description !== undefined) {
      updates.description = typeof description === 'string' ? description.trim() : '';
    }

    if (reply_goal_minutes !== undefined) {
      const parsedGoal = parseReplyGoalMinutes(reply_goal_minutes);
      if (parsedGoal.error) {
        return res.status(400).json({ success: false, error: parsedGoal.error });
      }
      updates.reply_goal_minutes = parsedGoal.value;
    }

    const [updated] = await db
      .update(teams)
      .set(updates)
      .where(and(eq(teams.id, teamId), eq(teams.company_id, company.id)))
      .returning();

    const assignments = await db
      .select({
        role_in_team: team_members.role_in_team,
        assigned_at: team_members.assigned_at,
        id: company_users.id,
        name: company_users.name,
        email: company_users.email,
        role: company_users.role,
        status: company_users.status,
      })
      .from(team_members)
      .innerJoin(company_users, eq(team_members.company_user_id, company_users.id))
      .where(eq(team_members.team_id, teamId));

    await invalidateMemberTeamCaches(company.id);

    return res.status(200).json({
      success: true,
      message: `Team "${updated.name}" updated successfully.`,
      team: { ...updated, members: assignments },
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

    await invalidateMemberTeamCaches(company.id);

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

    await invalidateMemberTeamCaches(company.id);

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

    await invalidateMemberTeamCaches(company.id);

    return res.status(200).json({
      success: true,
      message: 'Member removed from team.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/emails
 * Returns incoming mails (campaign logs + inbound webhook/synced emails) for this company/team.
 * Employees see mails routed to their assigned teams (plus unassigned company-wide mails).
 */
export const getCompanyEmails = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const requestedTeamId = req.query.teamId ? String(req.query.teamId).trim() : null;

    // Load all teams & members in company for name/goal/assignee lookup
    const [companyTeamsList, companyMembersList] = await Promise.all([
      db
        .select({ id: teams.id, name: teams.name, reply_goal_minutes: teams.reply_goal_minutes })
        .from(teams)
        .where(eq(teams.company_id, company.id)),
      db
        .select({ id: company_users.id, name: company_users.name, email: company_users.email })
        .from(company_users)
        .where(eq(company_users.company_id, company.id)),
    ]);
    const teamMap = new Map(companyTeamsList.map((t) => [t.id, t]));
    const memberMap = new Map(companyMembersList.map((m) => [m.id, m]));

    let allowedTeamIds = null;
    if (req.companyRole === 'employee') {
      // Find which teams this employee belongs to
      const myMemberRows = await db
        .select({ id: company_users.id })
        .from(company_users)
        .where(
          and(
            eq(company_users.company_id, company.id),
            or(
              eq(company_users.id, req.user.id),
              sql`LOWER(${company_users.email}) = LOWER(${req.user.email})`
            )
          )
        );
      const myIds = myMemberRows.map((r) => r.id);
      if (myIds.length > 0) {
        const myAssignments = await db
          .select({ team_id: team_members.team_id })
          .from(team_members)
          .where(inArray(team_members.company_user_id, myIds));
        allowedTeamIds = new Set(myAssignments.map((a) => a.team_id));
      } else {
        allowedTeamIds = new Set();
      }
    }

    // 1. Fetch campaign email logs belonging to this company's campaigns (or owner's campaigns)
    const campaignLogs = await db
      .select({
        id: campaign_email_logs.id,
        campaign_id: campaign_email_logs.campaign_id,
        campaign_name: email_campaigns.name,
        team_id: email_campaigns.team_id,
        message_id: campaign_email_logs.message_id,
        account_id: campaign_email_logs.account_id,
        from_email: campaign_email_logs.from_email,
        from_name: campaign_email_logs.from_name,
        to_email: campaign_email_logs.to_email,
        subject: campaign_email_logs.subject,
        snippet: campaign_email_logs.snippet,
        body: campaign_email_logs.body,
        tag: campaign_email_logs.tag,
        assigned_to: campaign_email_logs.assigned_to,
        inbox_state: campaign_email_logs.inbox_state,
        reply_status: campaign_email_logs.reply_status,
        ai_generated_reply: campaign_email_logs.ai_generated_reply,
        ai_model_used: campaign_email_logs.ai_model_used,
        raw_payload: campaign_email_logs.raw_payload,
        created_at: campaign_email_logs.created_at,
      })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        or(
          eq(email_campaigns.company_id, company.id),
          eq(email_campaigns.user_id, company.user_id)
        )
      )
      .orderBy(desc(campaign_email_logs.created_at))
      .limit(100);

    // 2. Fetch general inbound_emails belonging to the company or owner
    const directInbound = await db
      .select({
        id: inbound_emails.id,
        company_id: inbound_emails.company_id,
        team_id: inbound_emails.team_id,
        message_id: inbound_emails.message_id,
        channel: inbound_emails.channel,
        external_chat_id: inbound_emails.external_chat_id,
        account_id: inbound_emails.account_id,
        from_email: inbound_emails.from_email,
        from_name: inbound_emails.from_name,
        to_email: inbound_emails.to_email,
        subject: inbound_emails.subject,
        snippet: inbound_emails.snippet,
        body: inbound_emails.body,
        tag: inbound_emails.tag,
        assigned_to: inbound_emails.assigned_to,
        inbox_state: inbound_emails.inbox_state,
        reply_status: inbound_emails.reply_status,
        reply_text: inbound_emails.reply_text,
        raw_payload: inbound_emails.raw_payload,
        created_at: inbound_emails.created_at,
      })
      .from(inbound_emails)
      .where(
        or(
          eq(inbound_emails.company_id, company.id),
          and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
        )
      )
      .orderBy(desc(inbound_emails.created_at))
      .limit(100);

    let unified = [
      ...campaignLogs.map((l) => {
        const threadInfo = extractThreadInfo(l.raw_payload, l.subject, l.id);
        const atts = extractAttachmentsFromPayload(l.raw_payload);
        return {
          id: l.id,
          source: 'campaign',
          campaign_id: l.campaign_id,
          campaign_name: l.campaign_name,
          team_id: l.team_id || null,
          team_name: l.team_id ? (teamMap.get(l.team_id)?.name || null) : null,
          team_reply_goal_minutes: l.team_id ? (teamMap.get(l.team_id)?.reply_goal_minutes ?? null) : null,
          message_id: l.message_id || null,
          channel: 'email',
          external_chat_id: null,
          thread_key: threadInfo.thread_key,
          in_reply_to: threadInfo.in_reply_to,
          attachments: atts,
          attachments_count: atts.length,
          account_id: l.account_id || null,
          from_email: l.from_email || '',
          from_name: l.from_name || '',
          to_email: l.to_email || '',
          subject: l.subject || 'No Subject',
          snippet: l.snippet || '',
          body: l.body || l.snippet || '',
          tag: l.tag || null,
          assigned_to: l.assigned_to || null,
          assigned_to_name: l.assigned_to ? (memberMap.get(l.assigned_to)?.name || memberMap.get(l.assigned_to)?.email?.split('@')[0] || null) : null,
          assigned_to_email: l.assigned_to ? (memberMap.get(l.assigned_to)?.email || null) : null,
          inbox_state: l.inbox_state || (l.reply_status === 'replied' ? 'resolved' : 'open'),
          reply_status: l.reply_status || 'received',
          ai_generated_reply: l.ai_generated_reply || null,
          ai_model_used: l.ai_model_used || null,
          created_at: l.created_at,
        };
      }),
      ...directInbound.map((e) => {
        const threadInfo = extractThreadInfo(e.raw_payload, e.subject, e.id);
        const atts = extractAttachmentsFromPayload(e.raw_payload);
        return {
          id: e.id,
          source: 'inbound',
          campaign_id: null,
          campaign_name: 'Unipile Inbox',
          team_id: e.team_id || null,
          team_name: e.team_id ? (teamMap.get(e.team_id)?.name || null) : null,
          team_reply_goal_minutes: e.team_id ? (teamMap.get(e.team_id)?.reply_goal_minutes ?? null) : null,
          message_id: e.message_id || null,
          channel: e.channel || 'email',
          external_chat_id: e.external_chat_id || null,
          thread_key: threadInfo.thread_key,
          in_reply_to: threadInfo.in_reply_to,
          attachments: atts,
          attachments_count: atts.length,
          account_id: e.account_id || null,
          from_email: e.from_email || '',
          from_name: e.from_name || '',
          to_email: e.to_email || '',
          subject: e.subject || 'No Subject',
          snippet: e.snippet || '',
          body: e.body || e.snippet || '',
          tag: e.tag || null,
          assigned_to: e.assigned_to || null,
          assigned_to_name: e.assigned_to ? (memberMap.get(e.assigned_to)?.name || memberMap.get(e.assigned_to)?.email?.split('@')[0] || null) : null,
          assigned_to_email: e.assigned_to ? (memberMap.get(e.assigned_to)?.email || null) : null,
          inbox_state: e.inbox_state || (e.reply_status === 'replied' ? 'resolved' : 'open'),
          reply_status: e.reply_status || 'received',
          ai_generated_reply: e.reply_text || null,
          ai_model_used: null,
          created_at: e.created_at,
        };
      }),
    ];

    // Lookup multi-team routing rules from connected_emails so emails appear in ALL assigned teams without duplicating rows
    const companyConnEmails = await db
      .select({
        unipile_account_id: connected_emails.unipile_account_id,
        team_id: connected_emails.team_id,
        team_ids: connected_emails.team_ids,
      })
      .from(connected_emails)
      .where(eq(connected_emails.company_id, company.id));
    const accountTeamIdsMap = new Map();
    for (const ce of companyConnEmails) {
      if (!ce.unipile_account_id) continue;
      const list = Array.isArray(ce.team_ids) && ce.team_ids.length > 0
        ? ce.team_ids
        : ce.team_id
        ? [ce.team_id]
        : [];
      if (list.length > 0) accountTeamIdsMap.set(ce.unipile_account_id, list);
    }

    unified = unified.map((m) => {
      const merged = new Set();
      if (m.team_id) merged.add(m.team_id);
      if (m.account_id && accountTeamIdsMap.has(m.account_id)) {
        for (const tid of accountTeamIdsMap.get(m.account_id)) merged.add(tid);
      }
      const teamIdsArr = [...merged];
      return {
        ...m,
        team_ids: teamIdsArr,
        team_names: teamIdsArr.map((id) => teamMap.get(id)?.name).filter(Boolean),
      };
    });

    if (allowedTeamIds !== null) {
      unified = unified.filter(
        (m) =>
          (m.team_ids.length === 0) ||
          m.team_ids.some((tid) => allowedTeamIds.has(tid))
      );
    }
    if (requestedTeamId && requestedTeamId !== 'all') {
      unified = unified.filter(
        (m) => m.team_id === requestedTeamId || m.team_ids.includes(requestedTeamId)
      );
    }

    // Never display empty ghost rows ("Unknown Sender / No Subject / No email body")
    unified = unified.filter((m) => {
      const hasSender = Boolean((m.from_email || '').trim() || (m.from_name || '').trim());
      const hasSubject = Boolean((m.subject || '').trim() && m.subject !== 'No Subject');
      const hasBody = Boolean((m.snippet || '').trim() || (m.body || '').trim());
      return hasSender || hasSubject || hasBody;
    });

    unified.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    // Deduplicate emails by message_id or (sender + subject + snippet) so identical copies never show twice
    const seenEmailKeys = new Set();
    unified = unified.filter((m) => {
      const key = m.message_id
        ? `msg:${m.message_id}`
        : `fb:${(m.from_email || '').toLowerCase()}|${m.subject || ''}|${(m.snippet || '').slice(0, 80)}`;
      if (seenEmailKeys.has(key)) return false;
      seenEmailKeys.add(key);
      return true;
    });

    // Attach internal note/comment counts and per-user read status for each email
    const mailIds = unified.map((m) => m.id);
    if (mailIds.length > 0) {
      await ensureEmailReadsTable(db);
      const [noteCounts, userReads] = await Promise.all([
        db
          .select({
            mail_id: email_notes.mail_id,
            count: sql`COUNT(*)::int`,
          })
          .from(email_notes)
          .where(and(eq(email_notes.company_id, company.id), inArray(email_notes.mail_id, mailIds)))
          .groupBy(email_notes.mail_id),
        db
          .select({ mail_id: email_reads.mail_id })
          .from(email_reads)
          .where(
            and(
              eq(email_reads.company_id, company.id),
              eq(email_reads.user_id, req.user.id),
              inArray(email_reads.mail_id, mailIds)
            )
          ),
      ]);

      const countMap = new Map(noteCounts.map((r) => [r.mail_id, Number(r.count) || 0]));
      const readSet = new Set(userReads.map((r) => r.mail_id));
      unified = unified.map((m) => ({
        ...m,
        notes_count: countMap.get(m.id) || 0,
        is_read: readSet.has(m.id),
      }));
    }

    return res.status(200).json({
      success: true,
      emails: unified,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/emails/:mailId
 * Opens a mail in the Team Inbox and fetches its full content live through Unipile API when available.
 */
export const getCompanyEmailById = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const db = getDb();
    const company = req.company;

    let mailRecord = null;
    let source = 'database';
    let unipileCredentials = null;

    // 1. Check campaign_email_logs first
    const [campLog] = await db
      .select({
        log: campaign_email_logs,
        campaignName: email_campaigns.name,
        teamId: email_campaigns.team_id,
        campUnipileAccountId: email_campaigns.unipile_account_id,
        campUnipileDsn: email_campaigns.unipile_dsn,
        campUnipileKeyEnc: email_campaigns.unipile_api_key_encrypted,
      })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id))
        )
      )
      .limit(1);

    if (campLog) {
      mailRecord = {
        id: campLog.log.id,
        source: 'campaign',
        campaign_id: campLog.log.campaign_id,
        campaign_name: campLog.campaignName,
        team_id: campLog.teamId || null,
        message_id: campLog.log.message_id || null,
        account_id: campLog.log.account_id || campLog.campUnipileAccountId || null,
        from_email: campLog.log.from_email || '',
        from_name: campLog.log.from_name || '',
        to_email: campLog.log.to_email || '',
        subject: campLog.log.subject || 'No Subject',
        snippet: campLog.log.snippet || '',
        body: campLog.log.body || campLog.log.snippet || '',
        tag: campLog.log.tag || null,
        assigned_to: campLog.log.assigned_to || null,
        inbox_state: campLog.log.inbox_state || (campLog.log.reply_status === 'replied' ? 'resolved' : 'open'),
        reply_status: campLog.log.reply_status || 'received',
        ai_generated_reply: campLog.log.ai_generated_reply || null,
        ai_model_used: campLog.log.ai_model_used || null,
        attachments: extractAttachmentsFromPayload(campLog.log.raw_payload),
        created_at: campLog.log.created_at,
      };
      if (campLog.campUnipileKeyEnc) {
        unipileCredentials = {
          dsn: campLog.campUnipileDsn || 'https://api.unipile.com',
          apiKey: decryptKey(campLog.campUnipileKeyEnc),
        };
      }
    } else {
      // 2. Check inbound_emails
      const [inbound] = await db
        .select()
        .from(inbound_emails)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .limit(1);

      if (inbound) {
        mailRecord = {
          id: inbound.id,
          source: 'inbound',
          campaign_id: null,
          campaign_name: 'Unipile Inbox',
          team_id: inbound.team_id || null,
          message_id: inbound.message_id || null,
          account_id: inbound.account_id || null,
          from_email: inbound.from_email || '',
          from_name: inbound.from_name || '',
          to_email: inbound.to_email || '',
          subject: inbound.subject || 'No Subject',
          snippet: inbound.snippet || '',
          body: inbound.body || inbound.snippet || '',
          tag: inbound.tag || null,
          assigned_to: inbound.assigned_to || null,
          inbox_state: inbound.inbox_state || (inbound.reply_status === 'replied' ? 'resolved' : 'open'),
          reply_status: inbound.reply_status || 'received',
          ai_generated_reply: inbound.reply_text || null,
          ai_model_used: null,
          attachments: extractAttachmentsFromPayload(inbound.raw_payload),
          created_at: inbound.created_at,
        };
      }
    }

    if (!mailRecord) {
      return res.status(404).json({ success: false, error: 'Email not found in company inbox.' });
    }

    if (mailRecord.assigned_to) {
      const [assignee] = await db
        .select({ name: company_users.name, email: company_users.email })
        .from(company_users)
        .where(eq(company_users.id, mailRecord.assigned_to))
        .limit(1);
      mailRecord.assigned_to_name = assignee?.name || assignee?.email?.split('@')[0] || null;
      mailRecord.assigned_to_email = assignee?.email || null;
    } else {
      mailRecord.assigned_to_name = null;
      mailRecord.assigned_to_email = null;
    }

    // 3. Resolve company's Unipile account credentials if not already set from campaign
    if (!unipileCredentials) {
      const companyUniAccounts = await db
        .select()
        .from(unipile_accounts)
        .where(and(eq(unipile_accounts.company_id, company.id), eq(unipile_accounts.status, 'active')))
        .orderBy(desc(unipile_accounts.created_at));

      const matchedUni =
        companyUniAccounts.find((ua) => mailRecord.account_id && ua.unipile_account_id === mailRecord.account_id) ||
        companyUniAccounts[0];

      if (matchedUni) {
        unipileCredentials = {
          dsn: matchedUni.unipile_dsn,
          apiKey: decryptKey(matchedUni.api_key_encrypted),
        };
      }
    }

    let unipileLive = null;
    let unipileNote = null;
    const forceRefresh = req.query.refresh === 'true';
    const cacheKey = `email:full:${company.id}:${mailRecord.id}:${mailRecord.reply_status}`;

    // 3b. Mark email as read for the current logged-in team member (Gmail-style per-user read state)
    await ensureEmailReadsTable(db);
    await db
      .insert(email_reads)
      .values({
        company_id: company.id,
        mail_id: mailRecord.id,
        user_id: req.user.id,
      })
      .onConflictDoNothing();
    mailRecord.is_read = true;

    // 3c. Load internal notes & comments attached to this email
    const notes = await db
      .select()
      .from(email_notes)
      .where(and(eq(email_notes.company_id, company.id), eq(email_notes.mail_id, mailRecord.id)))
      .orderBy(asc(email_notes.created_at));

    // 3c. Check Upstash Redis cache first (1 hour TTL) unless ?refresh=true is requested
    if (!forceRefresh) {
      const cachedEmail = await getCachedJson(cacheKey);
      if (cachedEmail && (cachedEmail.body || cachedEmail.unipileLive)) {
        mailRecord.body = cachedEmail.body || mailRecord.body;
        if (cachedEmail.subject) mailRecord.subject = cachedEmail.subject;
        unipileLive = cachedEmail.unipileLive || null;
        source = 'redis_cache';

        return res.status(200).json({
          success: true,
          email: mailRecord,
          notes,
          source,
          unipileLive,
          unipileNote,
        });
      }
    }

    // 4. Fetch full email live from Unipile v2 (with v1 fallback) if we have a real message_id and Unipile credentials
    if (
      mailRecord.message_id &&
      unipileCredentials?.apiKey &&
      !mailRecord.message_id.startsWith('sim_') &&
      !mailRecord.message_id.startsWith('msg_sim_')
    ) {
      const uniResult = await fetchUnipileEmailById({
        dsn: unipileCredentials.dsn,
        apiKey: unipileCredentials.apiKey,
        accountId: mailRecord.account_id,
        messageId: mailRecord.message_id,
      });

      if (uniResult.ok && uniResult.data) {
        const data = uniResult.data;
        unipileLive = data;
        source = 'unipile_live';
        const fullText =
          data.plain_text ||
          data.body_plain ||
          (data.body ? String(data.body).replace(/<[^>]*>?/gm, '').trim() : '') ||
          (data.body_html ? String(data.body_html).replace(/<[^>]*>?/gm, '').trim() : '') ||
          data.text ||
          mailRecord.body;
        mailRecord.body = fullText || mailRecord.body;
        if (data.subject) mailRecord.subject = data.subject;
        const liveAtts = extractAttachmentsFromPayload(null, data);
        if (liveAtts.length > 0) {
          mailRecord.attachments = liveAtts;
          mailRecord.attachments_count = liveAtts.length;
        }

        // Cache full email in Upstash Redis for 1 hour (3600s)
        await setCachedJson(
          cacheKey,
          {
            body: mailRecord.body,
            subject: mailRecord.subject,
            unipileLive,
          },
          3600
        );
      } else if (uniResult.error) {
        unipileNote = uniResult.error;
      }
    }

    return res.status(200).json({
      success: true,
      email: mailRecord,
      notes,
      source,
      unipileLive,
      unipileNote,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/sync
 * Fetches recent incoming mails from the company's connected Unipile accounts
 * and stores (subject, sender, short body preview) in inbound_emails.
 */
export const syncCompanyEmailsFromUnipile = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;

    const [connectedMailRows, accountRows] = await Promise.all([
      db
        .select()
        .from(connected_emails)
        .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.status, 'active'))),
      db
        .select()
        .from(unipile_accounts)
        .where(and(eq(unipile_accounts.company_id, company.id), eq(unipile_accounts.status, 'active'))),
    ]);

    const syncTargetsMap = new Map();
    for (const ce of connectedMailRows) {
      if (ce.unipile_account_id && ce.unipile_api_key_encrypted) {
        syncTargetsMap.set(ce.unipile_account_id, {
          unipile_account_id: ce.unipile_account_id,
          unipile_dsn: ce.unipile_dsn || 'https://api.unipile.com',
          api_key_encrypted: ce.unipile_api_key_encrypted,
          team_id: ce.team_id || null,
        });
      }
    }
    for (const ua of accountRows) {
      if (ua.unipile_account_id && ua.api_key_encrypted && !syncTargetsMap.has(ua.unipile_account_id)) {
        syncTargetsMap.set(ua.unipile_account_id, {
          unipile_account_id: ua.unipile_account_id,
          unipile_dsn: ua.unipile_dsn,
          api_key_encrypted: ua.api_key_encrypted,
          team_id: null,
        });
      }
    }

    const accounts = Array.from(syncTargetsMap.values());

    if (accounts.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'No connected emails with a Unipile Account ID found for this company.',
      });
    }

    let syncedCount = 0;

    for (const acc of accounts) {
      const apiKey = decryptKey(acc.api_key_encrypted);
      if (!apiKey) continue;

      const dsn = acc.unipile_dsn.replace(/\/+$/, '');

      try {
        const listResult = await fetchUnipileEmailsList({
          dsn,
          apiKey,
          accountId: acc.unipile_account_id,
          limit: 25,
        });

        if (!listResult.ok) continue;
        const data = listResult.data;
        const items = Array.isArray(data?.items) ? data.items : [];

        for (const item of items) {
          const messageId = item.email_id || item.id || item.message_id || null;
          if (!messageId) continue;

          // Deduplicate by message_id for this company
          const [exists] = await db
            .select({ id: inbound_emails.id })
            .from(inbound_emails)
            .where(
              and(
                eq(inbound_emails.message_id, String(messageId)),
                or(eq(inbound_emails.company_id, company.id), eq(inbound_emails.user_id, company.user_id))
              )
            )
            .limit(1);

          if (exists) continue;

          const fromObj = item.from_attendee || item.from || {};
          const fromEmail =
            typeof fromObj === 'object'
              ? (fromObj.identifier || fromObj.email || fromObj.address || '')
              : String(fromObj || '');
          const fromName =
            typeof fromObj === 'object'
              ? (fromObj.display_name || fromObj.name || '')
              : '';
          const toEmail = Array.isArray(item.to_attendees || item.to)
            ? (item.to_attendees || item.to)
                .map((t) => (typeof t === 'object' ? t.identifier || t.email || '' : String(t)))
                .join(', ')
            : '';

          const subject = item.subject || 'No Subject';
          const rawPreview = item.snippet || item.body_plain || item.body || '';
          const plainPreview = String(rawPreview).replace(/<[^>]*>?/gm, '').trim().slice(0, 180);
          const aiTag = await classifyEmailTagWithOwnerAi({
            db,
            ownerUserId: company.user_id,
            subject,
            fromEmail,
            fromName,
            bodyPreview: plainPreview,
          });

          await db.insert(inbound_emails).values({
            user_id: company.user_id,
            company_id: company.id,
            team_id: acc.team_id || null,
            account_id: acc.unipile_account_id,
            message_id: String(messageId),
            from_email: fromEmail,
            from_name: fromName,
            to_email: toEmail,
            subject,
            snippet: plainPreview,
            body: '', // Full body is fetched live from Unipile when opened in Team Inbox
            tag: aiTag,
            reply_status: 'received',
            raw_payload: item,
          });

          // Invalidate cached parent/thread emails if this newly synced mail is a reply
          const cleanSubject = subject.replace(/^(re|fwd):\s*/gi, '').trim();
          const replyRef = item.in_reply_to || item.thread_id || null;
          if (replyRef || cleanSubject) {
            const relatedInbound = await db
              .select({ id: inbound_emails.id, reply_status: inbound_emails.reply_status })
              .from(inbound_emails)
              .where(
                and(
                  or(eq(inbound_emails.company_id, company.id), eq(inbound_emails.user_id, company.user_id)),
                  replyRef
                    ? eq(inbound_emails.message_id, String(replyRef))
                    : sql`LOWER(REGEXP_REPLACE(COALESCE(${inbound_emails.subject}, ''), '^(re|fwd):\\s*', '', 'gi')) = LOWER(${cleanSubject})`
                )
              )
              .limit(20);

            const keysToDelete = relatedInbound.flatMap((r) => [
              `email:full:${company.id}:${r.id}:${r.reply_status || 'received'}`,
              `email:full:${company.id}:${r.id}:received`,
              `email:full:${company.id}:${r.id}:replied`,
            ]);
            await deleteCachedKeys(keysToDelete);
          }

          syncedCount++;
        }
      } catch {
        // Continue syncing other accounts if one fails
      }
    }

    return res.status(200).json({
      success: true,
      syncedCount,
      message:
        syncedCount > 0
          ? `Synced ${syncedCount} new email${syncedCount === 1 ? '' : 's'} from Unipile.`
          : 'Inbox is already up to date with Unipile.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/emails/:mailId/notes
 * Returns all internal comments/notes attached to an email.
 */
export const getCompanyEmailNotes = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const db = getDb();
    const company = req.company;

    const notes = await db
      .select()
      .from(email_notes)
      .where(and(eq(email_notes.company_id, company.id), eq(email_notes.mail_id, mailId)))
      .orderBy(asc(email_notes.created_at));

    return res.status(200).json({
      success: true,
      notes,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/:mailId/notes
 * Attaches an internal comment or note from any team member to an email.
 */
export const addCompanyEmailNote = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { content, note_type = 'note' } = req.body;
    const db = getDb();
    const company = req.company;

    if (!content || typeof content !== 'string' || content.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Comment or note text is required.' });
    }

    const normalizedType = note_type === 'comment' ? 'comment' : 'note';

    const [created] = await db
      .insert(email_notes)
      .values({
        company_id: company.id,
        mail_id: mailId,
        author_id: req.user.id,
        author_name: req.user.name || req.user.email?.split('@')[0] || 'Team Member',
        author_email: req.user.email || '',
        author_role: req.companyRole || req.user.role || 'employee',
        note_type: normalizedType,
        content: content.trim(),
      })
      .returning();

    broadcastCompanyEvent(company.id, 'new_note', {
      mailId,
      note: created,
    });

    return res.status(201).json({
      success: true,
      note: created,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/companies/:companyId/emails/:mailId/assign
 * Assigns an email to a team member (owner/admin) and/or updates inbox_state (open/waiting/resolved).
 */
export const assignCompanyEmail = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { assigned_to, inbox_state } = req.body;
    const db = getDb();
    const company = req.company;

    if (assigned_to !== undefined && !['owner', 'admin'].includes(req.companyRole)) {
      return res.status(403).json({
        success: false,
        error: 'Only the company owner or admin can assign emails to team members.',
      });
    }

    const updates = {};
    let assigneeInfo = { name: null, email: null };

    if (assigned_to !== undefined) {
      if (assigned_to === null || assigned_to === '') {
        updates.assigned_to = null;
      } else {
        const [member] = await db
          .select({ id: company_users.id, name: company_users.name, email: company_users.email })
          .from(company_users)
          .where(and(eq(company_users.id, assigned_to), eq(company_users.company_id, company.id)))
          .limit(1);

        if (!member) {
          return res.status(404).json({ success: false, error: 'Selected member not found in this company.' });
        }
        updates.assigned_to = member.id;
        assigneeInfo = {
          name: member.name || member.email.split('@')[0],
          email: member.email,
        };
      }
    }

    if (inbox_state !== undefined) {
      const normalizedState = String(inbox_state).toLowerCase().trim();
      if (!['open', 'waiting', 'resolved'].includes(normalizedState)) {
        return res.status(400).json({
          success: false,
          error: 'inbox_state must be "open", "waiting", or "resolved".',
        });
      }
      updates.inbox_state = normalizedState;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, error: 'No updates provided.' });
    }

    // Try updating campaign_email_logs first
    const [updatedLog] = await db
      .update(campaign_email_logs)
      .set(updates)
      .where(eq(campaign_email_logs.id, mailId))
      .returning({
        id: campaign_email_logs.id,
        assigned_to: campaign_email_logs.assigned_to,
        inbox_state: campaign_email_logs.inbox_state,
      });

    let updatedRow = updatedLog;
    if (!updatedRow) {
      const [updatedInbound] = await db
        .update(inbound_emails)
        .set(updates)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .returning({
          id: inbound_emails.id,
          assigned_to: inbound_emails.assigned_to,
          inbox_state: inbound_emails.inbox_state,
        });
      updatedRow = updatedInbound;
    }

    if (!updatedRow) {
      return res.status(404).json({ success: false, error: 'Email not found.' });
    }

    if (updatedRow.assigned_to && !assigneeInfo.email) {
      const [m] = await db
        .select({ name: company_users.name, email: company_users.email })
        .from(company_users)
        .where(eq(company_users.id, updatedRow.assigned_to))
        .limit(1);
      if (m) {
        assigneeInfo = { name: m.name || m.email.split('@')[0], email: m.email };
      }
    }

    const payloadOut = {
      id: mailId,
      assigned_to: updatedRow.assigned_to || null,
      assigned_to_name: assigneeInfo.name,
      assigned_to_email: assigneeInfo.email,
      inbox_state: updatedRow.inbox_state || 'open',
    };

    broadcastCompanyEvent(company.id, 'email_updated', payloadOut);

    const actionParts = [];
    if (assigned_to !== undefined) {
      actionParts.push(assigneeInfo.name ? `assigned to ${assigneeInfo.name}` : 'unassigned');
    }
    if (inbox_state !== undefined) {
      actionParts.push(`status → ${payloadOut.inbox_state}`);
    }

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: assigned_to !== undefined ? 'email_assigned' : 'status_changed',
      status: 'success',
      actorName: req.user.name || req.user.email,
      actorEmail: req.user.email,
      actorRole: req.companyRole,
      targetId: mailId,
      summary: `${req.user.name || req.user.email} updated email (${actionParts.join(', ')})`,
      payload: payloadOut,
    });

    return res.status(200).json({
      success: true,
      ...payloadOut,
      message: 'Email updated.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/teams/:teamId/emails
 * Assign one or more connected_emails to a team so incoming emails land in that team's inbox.
 */
export const assignTeamEmails = async (req, res, next) => {
  try {
    const { teamId } = req.params;
    const { connected_email_ids } = req.body;
    const db = getDb();
    const company = req.company;

    const idsToAssign = Array.isArray(connected_email_ids) ? connected_email_ids.filter(Boolean) : [];
    if (idsToAssign.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Provide at least one connected_email_id to assign.',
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

    await db
      .update(connected_emails)
      .set({ team_id: team.id, updated_at: new Date() })
      .where(and(eq(connected_emails.company_id, company.id), inArray(connected_emails.id, idsToAssign)));

    await invalidateMemberTeamCaches(company.id);
    await deleteCachedKeys([`dash:connected_emails:${company.id}`]);

    return res.status(200).json({
      success: true,
      message: `Assigned ${idsToAssign.length} connected email${idsToAssign.length === 1 ? '' : 's'} to "${team.name}".`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/teams/:teamId/emails/:connectedEmailId
 * Unassign a connected email from a team.
 */
export const removeTeamEmail = async (req, res, next) => {
  try {
    const { teamId, connectedEmailId } = req.params;
    const db = getDb();
    const company = req.company;

    const [updated] = await db
      .update(connected_emails)
      .set({ team_id: null, updated_at: new Date() })
      .where(
        and(
          eq(connected_emails.id, connectedEmailId),
          eq(connected_emails.company_id, company.id),
          eq(connected_emails.team_id, teamId)
        )
      )
      .returning({ id: connected_emails.id });

    if (!updated) {
      return res.status(404).json({ success: false, error: 'Connected email is not assigned to this team.' });
    }

    await invalidateMemberTeamCaches(company.id);
    await deleteCachedKeys([`dash:connected_emails:${company.id}`]);

    return res.status(200).json({
      success: true,
      message: 'Connected email removed from team.',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/:mailId/reply
 * Reply to an inbound or campaign email via Unipile (supports multipart file attachments).
 */
export const replyCompanyEmail = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { to_email, cc, subject, body } = req.body || {};
    const files = Array.isArray(req.files) ? req.files : [];
    const db = getDb();
    const company = req.company;

    if (!body || !String(body).trim()) {
      return res.status(400).json({ success: false, error: 'Reply message body is required.' });
    }

    // 1. Locate mail in campaign_email_logs or inbound_emails
    let source = null;
    let mail = null;
    let creds = null;

    const [campLog] = await db
      .select({
        log: campaign_email_logs,
        campAccountId: email_campaigns.unipile_account_id,
        campDsn: email_campaigns.unipile_dsn,
        campKeyEnc: email_campaigns.unipile_api_key_encrypted,
      })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id))
        )
      )
      .limit(1);

    if (campLog) {
      source = 'campaign';
      mail = campLog.log;
      if (campLog.campKeyEnc && (campLog.log.account_id || campLog.campAccountId)) {
        creds = {
          dsn: campLog.campDsn || 'https://api.unipile.com',
          apiKey: decryptKey(campLog.campKeyEnc),
          accountId: campLog.log.account_id || campLog.campAccountId,
        };
      }
    } else {
      const [inbound] = await db
        .select()
        .from(inbound_emails)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .limit(1);

      if (inbound) {
        source = 'inbound';
        mail = inbound;
      }
    }

    if (!mail) {
      return res.status(404).json({ success: false, error: 'Email not found in this company.' });
    }

    // 2. Resolve Unipile credentials from connected_emails (matching account_id first, then any active in company)
    if (!creds && mail.account_id) {
      const [matchedCe] = await db
        .select()
        .from(connected_emails)
        .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.unipile_account_id, mail.account_id)))
        .limit(1);
      if (matchedCe?.unipile_api_key_encrypted) {
        creds = {
          dsn: matchedCe.unipile_dsn || 'https://api.unipile.com',
          apiKey: decryptKey(matchedCe.unipile_api_key_encrypted),
          accountId: matchedCe.unipile_account_id,
        };
      }
    }

    if (!creds) {
      const [fallbackCe] = await db
        .select()
        .from(connected_emails)
        .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.status, 'active')))
        .orderBy(desc(connected_emails.created_at))
        .limit(1);
      if (fallbackCe?.unipile_api_key_encrypted) {
        creds = {
          dsn: fallbackCe.unipile_dsn || 'https://api.unipile.com',
          apiKey: decryptKey(fallbackCe.unipile_api_key_encrypted),
          accountId: fallbackCe.unipile_account_id,
        };
      }
    }

    if (!creds?.apiKey || !creds?.accountId) {
      return res.status(400).json({
        success: false,
        error: 'No active Connected Email with Unipile credentials found to send this reply.',
      });
    }

    const recipientEmail = (to_email && String(to_email).trim()) || mail.from_email;
    if (!recipientEmail) {
      return res.status(400).json({ success: false, error: 'Recipient email address is missing.' });
    }

    const replySubject =
      (subject && String(subject).trim()) ||
      (mail.subject?.toLowerCase().startsWith('re:') ? mail.subject : `Re: ${mail.subject || 'Your Email'}`);
    const replyText = String(body).trim();
    const ccList = cc
      ? String(cc)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    const attachments = files.map((f) => ({
      filename: f.originalname || 'attachment',
      contentType: f.mimetype || 'application/octet-stream',
      buffer: f.buffer,
    }));

    const sendResult = await sendUnipileEmail({
      dsn: creds.dsn,
      apiKey: creds.apiKey,
      accountId: creds.accountId,
      toEmail: recipientEmail,
      toName: mail.from_name || recipientEmail,
      cc: ccList,
      subject: replySubject,
      text: replyText,
      replyToMessageId: mail.message_id || undefined,
      attachments,
    });

    if (!sendResult.ok) {
      const errText = `Failed to send reply via Unipile (HTTP ${sendResult.status}): ${JSON.stringify(sendResult.errorData || {})}`;
      await logActivityAudit({
        companyId: company.id,
        userId: company.user_id,
        category: 'team_action',
        action: 'reply_sent',
        status: 'failed',
        actorName: req.user.name || req.user.email,
        actorEmail: req.user.email,
        actorRole: req.companyRole,
        targetId: mailId,
        summary: `${req.user.name || req.user.email} failed to send reply to ${recipientEmail} ("${replySubject}")`,
        payload: {
          mailId,
          source,
          accountId: creds.accountId,
          toEmail: recipientEmail,
          toName: mail.from_name || recipientEmail,
          cc: ccList,
          subject: replySubject,
          text: replyText,
          replyToMessageId: mail.message_id || null,
        },
        errorMessage: errText,
        retryable: true,
      });
      return res.status(502).json({
        success: false,
        error: errText,
      });
    }

    // 3. Persist reply status & text
    if (source === 'campaign') {
      await db
        .update(campaign_email_logs)
        .set({
          reply_status: 'replied',
          ai_generated_reply: replyText,
          inbox_state: 'resolved',
        })
        .where(eq(campaign_email_logs.id, mailId));
    } else {
      await db
        .update(inbound_emails)
        .set({
          reply_status: 'replied',
          reply_text: replyText,
          inbox_state: 'resolved',
        })
        .where(eq(inbound_emails.id, mailId));
    }

    await deleteCachedByPattern(`email:full:${company.id}:${mailId}:*`);

    broadcastCompanyEvent(company.id, 'email_updated', {
      id: mailId,
      reply_status: 'replied',
      inbox_state: 'resolved',
      ai_generated_reply: replyText,
      ai_model_used: null,
    });

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: 'reply_sent',
      status: 'success',
      actorName: req.user.name || req.user.email,
      actorEmail: req.user.email,
      actorRole: req.companyRole,
      targetId: mailId,
      summary: `${req.user.name || req.user.email} sent reply to ${recipientEmail} ("${replySubject}")`,
      payload: {
        mailId,
        source,
        accountId: creds.accountId,
        toEmail: recipientEmail,
        cc: ccList,
        subject: replySubject,
        attachmentsCount: attachments.length,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Reply sent to ${recipientEmail}${attachments.length > 0 ? ` with ${attachments.length} attachment(s)` : ''}.`,
      reply_status: 'replied',
      inbox_state: 'resolved',
      reply_text: replyText,
      attachments_count: attachments.length,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/companies/:companyId/emails/:mailId/read
 * Toggle per-user read/unread state for an email (Gmail-style).
 */
export const toggleCompanyEmailReadStatus = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { is_read } = req.body || {};
    const db = getDb();
    const company = req.company;

    await ensureEmailReadsTable(db);
    const markRead = Boolean(is_read);

    if (markRead) {
      await db
        .insert(email_reads)
        .values({
          company_id: company.id,
          mail_id: mailId,
          user_id: req.user.id,
        })
        .onConflictDoNothing();
    } else {
      await db
        .delete(email_reads)
        .where(
          and(
            eq(email_reads.company_id, company.id),
            eq(email_reads.mail_id, mailId),
            eq(email_reads.user_id, req.user.id)
          )
        );
    }

    return res.status(200).json({
      success: true,
      mail_id: mailId,
      is_read: markRead,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/:mailId/summarize
 * Generates a concise spoken-friendly AI summary of the email conversation (email + reply + team notes).
 */
export const summarizeCompanyEmail = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const db = getDb();
    const company = req.company;

    // 1. Locate mail in campaign_email_logs or inbound_emails
    let mailRecord = null;
    const [campLog] = await db
      .select({ log: campaign_email_logs })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id))
        )
      )
      .limit(1);

    if (campLog) {
      mailRecord = {
        id: campLog.log.id,
        from_name: campLog.log.from_name,
        from_email: campLog.log.from_email,
        subject: campLog.log.subject,
        body: campLog.log.body || campLog.log.snippet || '',
        reply_status: campLog.log.reply_status,
        reply_text: campLog.log.ai_generated_reply || null,
        created_at: campLog.log.created_at,
      };
    } else {
      const [inbound] = await db
        .select()
        .from(inbound_emails)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .limit(1);

      if (inbound) {
        mailRecord = {
          id: inbound.id,
          from_name: inbound.from_name,
          from_email: inbound.from_email,
          subject: inbound.subject,
          body: inbound.body || inbound.snippet || '',
          reply_status: inbound.reply_status,
          reply_text: inbound.reply_text || null,
          created_at: inbound.created_at,
        };
      }
    }

    if (!mailRecord) {
      return res.status(404).json({ success: false, error: 'Email not found in this company.' });
    }

    // 2. Load attached internal team notes & comments for full conversation context
    const notes = await db
      .select({
        author_name: email_notes.author_name,
        note_type: email_notes.note_type,
        content: email_notes.content,
      })
      .from(email_notes)
      .where(and(eq(email_notes.company_id, company.id), eq(email_notes.mail_id, mailRecord.id)))
      .orderBy(asc(email_notes.created_at))
      .limit(15);

    // 3. Resolve owner's active AI model (or fallback to GEMINI_API_KEY)
    const [activeModel] = await db
      .select()
      .from(ai_models)
      .where(and(eq(ai_models.user_id, company.user_id), eq(ai_models.is_active, true)))
      .orderBy(desc(ai_models.created_at))
      .limit(1);

    const apiKey = activeModel ? decryptKey(activeModel.api_key_encrypted) : process.env.GEMINI_API_KEY;
    const provider = activeModel?.provider || 'gemini';
    const modelName = activeModel?.model_name || 'gemini-2.5-flash';
    const baseUrl = activeModel?.base_url || null;

    if (!apiKey) {
      return res.status(400).json({
        success: false,
        error: 'No active AI Model API key found for this workspace. Add one in the AI Models tab.',
      });
    }

    const senderLabel = mailRecord.from_name
      ? `${mailRecord.from_name} (${mailRecord.from_email})`
      : mailRecord.from_email || 'Unknown Sender';

    const notesText =
      notes.length > 0
        ? notes.map((n) => `- ${n.author_name || 'Teammate'} (${n.note_type}): ${n.content}`).join('\n')
        : 'None';

    const prompt = [
      `Sender: ${senderLabel}`,
      `Subject: ${mailRecord.subject || 'No Subject'}`,
      `Status: ${mailRecord.reply_status || 'received'}`,
      `\nEmail Body:\n${String(mailRecord.body || '').slice(0, 4000)}`,
      mailRecord.reply_text ? `\nSent/Drafted Reply:\n${String(mailRecord.reply_text).slice(0, 1500)}` : '',
      `\nInternal Team Notes:\n${notesText}`,
    ]
      .filter(Boolean)
      .join('\n');

    const aiResult = await executeAiModelInference({
      provider,
      model: modelName,
      apiKey,
      baseUrl,
      temperature: 0.4,
      systemPrompt:
        'Summarize this email conversation in 2 to 4 clear, natural spoken sentences so a team member can listen to it out loud. Mention who wrote in, their main request or question, whether a reply or team note exists, and the suggested next step. Do not use markdown, bullet points, asterisks, or raw URLs.',
      prompt,
    });

    return res.status(200).json({
      success: true,
      summary: aiResult.text?.trim() || 'No summary generated.',
      modelUsed: `${provider}/${modelName}`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/:mailId/draft-reply
 * Generates an AI reply suggestion (does NOT send) using the incoming email,
 * internal team notes, and company Pinecone policy documents, with tone control.
 */
export const draftCompanyEmailReply = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { tone = 'professional', currentDraft = '' } = req.body || {};
    const db = getDb();
    const company = req.company;

    const VALID_TONES = {
      professional: 'Professional, polished, clear, and business-appropriate.',
      friendly: 'Warm, approachable, conversational, and helpful.',
      concise: 'Brief, direct, and to the point (2–4 short sentences).',
      apologetic: 'Empathetic, apologetic for any inconvenience, reassuring, and solution-oriented.',
    };
    const normalizedTone = String(tone || 'professional').toLowerCase().trim();
    const toneInstruction = VALID_TONES[normalizedTone] || VALID_TONES.professional;

    // 1. Locate mail in campaign_email_logs or inbound_emails
    let mailRecord = null;
    const [campLog] = await db
      .select({ log: campaign_email_logs })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id))
        )
      )
      .limit(1);

    if (campLog) {
      mailRecord = {
        id: campLog.log.id,
        from_name: campLog.log.from_name,
        from_email: campLog.log.from_email,
        subject: campLog.log.subject,
        body: campLog.log.body || campLog.log.snippet || '',
      };
    } else {
      const [inbound] = await db
        .select()
        .from(inbound_emails)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .limit(1);

      if (inbound) {
        mailRecord = {
          id: inbound.id,
          from_name: inbound.from_name,
          from_email: inbound.from_email,
          subject: inbound.subject,
          body: inbound.body || inbound.snippet || '',
        };
      }
    }

    if (!mailRecord) {
      return res.status(404).json({ success: false, error: 'Email not found in this company.' });
    }

    // 2. Load internal team notes, owner's active AI model, and policy check in parallel
    const [notes, activeModels, policies] = await Promise.all([
      db
        .select({
          author_name: email_notes.author_name,
          note_type: email_notes.note_type,
          content: email_notes.content,
        })
        .from(email_notes)
        .where(and(eq(email_notes.company_id, company.id), eq(email_notes.mail_id, mailRecord.id)))
        .orderBy(asc(email_notes.created_at))
        .limit(15),
      db
        .select()
        .from(ai_models)
        .where(and(eq(ai_models.user_id, company.user_id), eq(ai_models.is_active, true)))
        .orderBy(desc(ai_models.created_at))
        .limit(1),
      db
        .select({ id: company_policies.id })
        .from(company_policies)
        .where(eq(company_policies.company_id, company.id))
        .limit(1),
    ]);

    const activeModel = activeModels[0] || null;
    const apiKey = activeModel ? decryptKey(activeModel.api_key_encrypted) : process.env.GEMINI_API_KEY;
    const provider = activeModel?.provider || 'gemini';
    const modelName = activeModel?.model_name || 'gemini-2.5-flash';
    const baseUrl = activeModel?.base_url || null;

    if (!apiKey) {
      return res.status(400).json({
        success: false,
        error: 'No active AI Model API key found for this workspace. Add one in the AI Models tab.',
      });
    }

    // 3. Query Pinecone policy documents if company has uploaded policies
    let policyChunks = [];
    try {
      if (policies.length > 0) {
        const queryText = `${mailRecord.subject || ''}\n${String(mailRecord.body || '').slice(0, 1200)}`.trim();
        if (queryText) {
          const embProvider = ['gemini', 'openai'].includes(String(provider).toLowerCase()) ? provider : 'gemini';
          const embKey = ['gemini', 'openai'].includes(String(provider).toLowerCase())
            ? apiKey
            : process.env.GEMINI_API_KEY;
          if (embKey) {
            const [queryVector] = await generateEmbeddings([queryText], embKey, embProvider);
            if (queryVector) {
              policyChunks = await querySimilarPolicyChunks({
                companyId: company.id,
                queryVector,
                topK: 4,
              });
            }
          }
        }
      }
    } catch (pineconeErr) {
      console.warn('[DraftReply] Pinecone policy lookup skipped:', pineconeErr.message);
    }

    const senderLabel = mailRecord.from_name
      ? `${mailRecord.from_name} <${mailRecord.from_email}>`
      : mailRecord.from_email || 'Customer';

    const notesContext =
      notes.length > 0
        ? notes.map((n) => `- ${n.author_name || 'Teammate'} (${n.note_type}): ${n.content}`).join('\n')
        : 'None';

    const policyContext =
      policyChunks.length > 0
        ? policyChunks.map((c, idx) => `[Policy ${idx + 1}: ${c.title || 'Company Policy'}]\n${c.text}`).join('\n\n')
        : 'No matching policy excerpts found.';

    const signerName = req.user?.name || company.name || 'Support Team';

    const systemPrompt = [
      `You are an AI email assistant for "${company.name}".`,
      `Write a ready-to-send reply body ONLY (no "Subject:" line, no markdown code blocks).`,
      `Required tone (${normalizedTone}): ${toneInstruction}`,
      `Use any relevant facts from the company's policy documents and internal team notes (never expose internal team notes verbatim to the customer—only use them to inform your answer).`,
      `Sign off politely as ${signerName}${company.name ? ` (${company.name})` : ''}.`,
    ].join(' ');

    const prompt = [
      `INCOMING EMAIL:`,
      `From: ${senderLabel}`,
      `Subject: ${mailRecord.subject || 'No Subject'}`,
      `Body:\n${String(mailRecord.body || '').slice(0, 3500)}`,
      `\nINTERNAL TEAM NOTES (for guidance only):`,
      notesContext,
      `\nRELEVANT COMPANY POLICY EXCERPTS (Pinecone):`,
      policyContext,
      currentDraft && String(currentDraft).trim()
        ? `\nCURRENT DRAFT TO REWRITE IN "${normalizedTone.toUpperCase()}" TONE:\n${String(currentDraft).trim().slice(0, 5000)}`
        : `\nGenerate a helpful, accurate reply suggestion in a ${normalizedTone} tone:`,
    ].join('\n');

    const aiResult = await executeAiModelInference({
      provider,
      model: modelName,
      apiKey,
      baseUrl,
      temperature: 0.5,
      systemPrompt,
      prompt,
    });

    const uniquePolicySources = Array.from(new Set(policyChunks.map((c) => c.title).filter(Boolean)));

    return res.status(200).json({
      success: true,
      draft: aiResult.text?.trim() || '',
      tone: normalizedTone,
      modelUsed: `${provider}/${modelName}`,
      policySources: uniquePolicySources,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/events
 * Server-Sent Events (SSE) stream for live emails, assignments, status changes, notes, and agent presence.
 */
export const streamCompanyInboxEvents = async (req, res) => {
  registerSseClient(req.company.id, req, res, req.user);
};

/**
 * POST /api/companies/:companyId/emails/:mailId/presence
 * Updates live viewing/replying presence for agent collision detection.
 */
export const updateCompanyEmailPresence = async (req, res, next) => {
  try {
    const { mailId } = req.params;
    const { action = 'viewing' } = req.body || {};
    const viewers = setMailPresence(req.company.id, mailId, req.user, action);
    return res.status(200).json({
      success: true,
      mailId,
      viewers,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/emails/:mailId/attachments/:attachmentId
 * Streams or downloads an incoming email attachment (from inline raw_payload or live Unipile API).
 */
export const downloadCompanyEmailAttachment = async (req, res, next) => {
  try {
    const { mailId, attachmentId } = req.params;
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const db = getDb();
    const company = req.company;

    let rawPayload = null;
    let messageId = null;
    let accountId = null;
    let unipileCreds = null;

    const [campLog] = await db
      .select({
        log: campaign_email_logs,
        campAccountId: email_campaigns.unipile_account_id,
        campDsn: email_campaigns.unipile_dsn,
        campKeyEnc: email_campaigns.unipile_api_key_encrypted,
      })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id))
        )
      )
      .limit(1);

    if (campLog) {
      rawPayload = campLog.log.raw_payload;
      messageId = campLog.log.message_id;
      accountId = campLog.log.account_id || campLog.campAccountId;
      if (campLog.campKeyEnc) {
        unipileCreds = {
          dsn: campLog.campDsn || 'https://api.unipile.com',
          apiKey: decryptKey(campLog.campKeyEnc),
        };
      }
    } else {
      const [inbound] = await db
        .select()
        .from(inbound_emails)
        .where(
          and(
            eq(inbound_emails.id, mailId),
            or(
              eq(inbound_emails.company_id, company.id),
              and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
            )
          )
        )
        .limit(1);

      if (inbound) {
        rawPayload = inbound.raw_payload;
        messageId = inbound.message_id;
        accountId = inbound.account_id;
      }
    }

    if (!messageId && !rawPayload) {
      return res.status(404).json({ success: false, error: 'Email not found.' });
    }

    // 1. Check if attachment has inline base64 data inside raw_payload
    const emailObj =
      rawPayload?.payload?.email ||
      rawPayload?.payload?.message ||
      rawPayload?.email ||
      rawPayload?.message ||
      rawPayload?.data ||
      rawPayload ||
      {};
    const rawAtts = Array.isArray(emailObj?.attachments)
      ? emailObj.attachments
      : Array.isArray(rawPayload?.attachments)
      ? rawPayload.attachments
      : [];

    const matchedAtt = rawAtts.find(
      (a, idx) => String(a?.id || a?.attachment_id || a?.part_id || idx) === String(attachmentId)
    );
    const filename = String(matchedAtt?.name || matchedAtt?.filename || matchedAtt?.file_name || `attachment-${attachmentId}`);
    const fallbackMime = String(matchedAtt?.content_type || matchedAtt?.mime_type || 'application/octet-stream');

    const inlineBase64 = matchedAtt?.data || matchedAtt?.content || matchedAtt?.base64;
    if (inlineBase64 && typeof inlineBase64 === 'string') {
      const buf = Buffer.from(inlineBase64, 'base64');
      res.setHeader('Content-Type', fallbackMime);
      res.setHeader(
        'Content-Disposition',
        `${isDownload ? 'attachment' : 'inline'}; filename="${filename.replace(/"/g, '')}"`
      );
      return res.status(200).send(buf);
    }

    // 2. Otherwise resolve Unipile credentials & fetch attachment live from Unipile
    if (!unipileCreds && accountId) {
      const [ce] = await db
        .select()
        .from(connected_emails)
        .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.unipile_account_id, accountId)))
        .limit(1);
      if (ce?.unipile_api_key_encrypted) {
        unipileCreds = {
          dsn: ce.unipile_dsn || 'https://api.unipile.com',
          apiKey: decryptKey(ce.unipile_api_key_encrypted),
        };
      }
    }
    if (!unipileCreds) {
      const [ua] = await db
        .select()
        .from(unipile_accounts)
        .where(eq(unipile_accounts.company_id, company.id))
        .limit(1);
      if (ua?.api_key_encrypted) {
        unipileCreds = {
          dsn: ua.unipile_dsn || 'https://api.unipile.com',
          apiKey: decryptKey(ua.api_key_encrypted),
        };
      }
    }

    if (!unipileCreds?.apiKey || !messageId) {
      return res.status(404).json({ success: false, error: 'Attachment binary is not available.' });
    }

    const fetched = await fetchUnipileAttachment({
      dsn: unipileCreds.dsn,
      apiKey: unipileCreds.apiKey,
      accountId,
      messageId,
      attachmentId,
    });

    if (!fetched.ok) {
      return res.status(404).json({ success: false, error: fetched.error || 'Attachment not found on Unipile.' });
    }

    res.setHeader('Content-Type', fetched.contentType || fallbackMime);
    res.setHeader(
      'Content-Disposition',
      `${isDownload ? 'attachment' : 'inline'}; filename="${filename.replace(/"/g, '')}"`
    );
    return res.status(200).send(fetched.buffer);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/analytics
 * Team & SLA Analytics Dashboard data (Avg First-Response Time, SLA Compliance vs Breach per Team,
 * Resolution Volume per Team Member, AI vs Human Ratio, and Busiest Hours).
 */
export const getCompanyAnalytics = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;

    const [teamRows, memberRows, campLogRows, inboundRows] = await Promise.all([
      db.select().from(teams).where(eq(teams.company_id, company.id)),
      db
        .select({
          id: company_users.id,
          name: company_users.name,
          email: company_users.email,
          role: company_users.role,
        })
        .from(company_users)
        .where(eq(company_users.company_id, company.id)),
      db
        .select({
          id: campaign_email_logs.id,
          team_id: email_campaigns.team_id,
          assigned_to: campaign_email_logs.assigned_to,
          inbox_state: campaign_email_logs.inbox_state,
          reply_status: campaign_email_logs.reply_status,
          ai_model_used: campaign_email_logs.ai_model_used,
          created_at: campaign_email_logs.created_at,
        })
        .from(campaign_email_logs)
        .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
        .where(or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id)))
        .limit(500),
      db
        .select({
          id: inbound_emails.id,
          team_id: inbound_emails.team_id,
          assigned_to: inbound_emails.assigned_to,
          inbox_state: inbound_emails.inbox_state,
          reply_status: inbound_emails.reply_status,
          reply_text: inbound_emails.reply_text,
          created_at: inbound_emails.created_at,
        })
        .from(inbound_emails)
        .where(
          or(
            eq(inbound_emails.company_id, company.id),
            and(isNull(inbound_emails.company_id), eq(inbound_emails.user_id, company.user_id))
          )
        )
        .limit(500),
    ]);

    const allMails = [
      ...campLogRows.map((l) => ({
        id: l.id,
        source: 'campaign',
        team_id: l.team_id || null,
        assigned_to: l.assigned_to || null,
        isResolved: l.inbox_state === 'resolved' || l.reply_status === 'replied',
        isAiHandled: Boolean(l.ai_model_used) && l.reply_status === 'replied',
        isHumanHandled: !l.ai_model_used && (l.inbox_state === 'resolved' || l.reply_status === 'replied'),
        created_at: new Date(l.created_at),
      })),
      ...inboundRows.map((e) => ({
        id: e.id,
        source: 'inbound',
        team_id: e.team_id || null,
        assigned_to: e.assigned_to || null,
        isResolved: e.inbox_state === 'resolved' || e.reply_status === 'replied',
        isAiHandled: false,
        isHumanHandled: e.inbox_state === 'resolved' || e.reply_status === 'replied',
        created_at: new Date(e.created_at),
      })),
    ];

    const nowMs = Date.now();
    const teamGoalMap = new Map(teamRows.map((t) => [t.id, Number(t.reply_goal_minutes) || 240]));

    // 1. SLA Compliance vs Breach per Team
    const teamStatsMap = new Map();
    for (const t of teamRows) {
      teamStatsMap.set(t.id, {
        teamId: t.id,
        teamName: t.name,
        goalMinutes: Number(t.reply_goal_minutes) || 240,
        total: 0,
        compliant: 0,
        atRisk: 0,
        breached: 0,
      });
    }

    let totalCompliant = 0;
    let totalBreached = 0;
    const responseMinutesSamples = [];

    for (const m of allMails) {
      const goalMins = m.team_id ? (teamGoalMap.get(m.team_id) || 240) : 240;
      const ageMins = Math.max(1, Math.round((nowMs - m.created_at.getTime()) / 60000));

      let bucket = 'compliant';
      if (m.isResolved) {
        bucket = 'compliant';
        totalCompliant++;
        // Estimate response time bounded by goal for resolved items if exact reply_at is unavailable
        responseMinutesSamples.push(Math.min(ageMins, goalMins));
      } else if (ageMins > goalMins) {
        bucket = 'breached';
        totalBreached++;
      } else if (ageMins >= goalMins * 0.75) {
        bucket = 'atRisk';
        totalCompliant++;
      } else {
        bucket = 'compliant';
        totalCompliant++;
      }

      if (m.team_id && teamStatsMap.has(m.team_id)) {
        const entry = teamStatsMap.get(m.team_id);
        entry.total++;
        entry[bucket]++;
      }
    }

    const teamSla = Array.from(teamStatsMap.values()).map((t) => ({
      ...t,
      complianceRate: t.total > 0 ? Math.round(((t.compliant + t.atRisk) / t.total) * 100) : 100,
    }));

    // 2. Resolution Volume per Team Member
    const memberStatsMap = new Map();
    for (const mem of memberRows) {
      memberStatsMap.set(mem.id, {
        memberId: mem.id,
        name: mem.name || mem.email.split('@')[0],
        email: mem.email,
        role: mem.role,
        assignedTotal: 0,
        resolvedCount: 0,
        openCount: 0,
      });
    }

    for (const m of allMails) {
      if (m.assigned_to && memberStatsMap.has(m.assigned_to)) {
        const entry = memberStatsMap.get(m.assigned_to);
        entry.assignedTotal++;
        if (m.isResolved) entry.resolvedCount++;
        else entry.openCount++;
      }
    }

    const memberResolution = Array.from(memberStatsMap.values())
      .map((m) => ({
        ...m,
        resolutionRate: m.assignedTotal > 0 ? Math.round((m.resolvedCount / m.assignedTotal) * 100) : 0,
      }))
      .sort((a, b) => b.resolvedCount - a.resolvedCount || b.assignedTotal - a.assignedTotal);

    // 3. AI-Handled vs Human-Handled Ratio
    const aiHandledCount = allMails.filter((m) => m.isAiHandled).length;
    const humanHandledCount = allMails.filter((m) => m.isHumanHandled).length;
    const resolvedCount = allMails.filter((m) => m.isResolved).length;
    const openCount = allMails.length - resolvedCount;

    // 4. Busiest Hours (0 - 23)
    const hourCounts = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00`,
      count: 0,
    }));
    for (const m of allMails) {
      if (!Number.isNaN(m.created_at.getTime())) {
        hourCounts[m.created_at.getHours()].count++;
      }
    }

    const avgFirstResponseMinutes =
      responseMinutesSamples.length > 0
        ? Math.round(responseMinutesSamples.reduce((a, b) => a + b, 0) / responseMinutesSamples.length)
        : 0;

    const overallSlaComplianceRate =
      allMails.length > 0 ? Math.round((totalCompliant / (totalCompliant + totalBreached || 1)) * 100) : 100;

    return res.status(200).json({
      success: true,
      analytics: {
        summary: {
          totalEmails: allMails.length,
          resolvedCount,
          openCount,
          avgFirstResponseMinutes,
          overallSlaComplianceRate,
          aiHandledCount,
          humanHandledCount,
          totalBreached,
        },
        teamSla,
        memberResolution,
        busiestHours: hourCounts,
      },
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
  updateCompanyTeam,
  deleteCompanyTeam,
  assignTeamMembers,
  removeTeamMember,
  assignTeamEmails,
  removeTeamEmail,
  getCompanyEmails,
  getCompanyEmailById,
  syncCompanyEmailsFromUnipile,
  getCompanyEmailNotes,
  addCompanyEmailNote,
  assignCompanyEmail,
  replyCompanyEmail,
  toggleCompanyEmailReadStatus,
  summarizeCompanyEmail,
  draftCompanyEmailReply,
};
