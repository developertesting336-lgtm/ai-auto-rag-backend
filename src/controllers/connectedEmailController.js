import { getDb } from '../db/drizzle.js';
import { connected_emails } from '../models/connectedEmail.js';
import { unipile_accounts } from '../models/unipileAccount.js';
import { email_campaigns } from '../models/campaign.js';
import { teams } from '../models/team.js';
import { encryptKey, maskApiKey } from '../utils/crypto.js';
import { getCachedJson, setCachedJson, deleteCachedKeys } from '../services/redisCache.js';
import { eq, and, desc, ne, inArray, sql } from 'drizzle-orm';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

let teamIdsColEnsured = false;
const ensureTeamIdsColumn = async (db) => {
  if (teamIdsColEnsured) return;
  await db.execute(
    sql`ALTER TABLE connected_emails ADD COLUMN IF NOT EXISTS team_ids JSONB NOT NULL DEFAULT '[]'::jsonb;`
  );
  teamIdsColEnsured = true;
};

const normalizeConnectedEmailOut = (row) => {
  const arr = Array.isArray(row.team_ids) && row.team_ids.length > 0
    ? row.team_ids
    : row.team_id
    ? [row.team_id]
    : [];
  return {
    ...row,
    team_id: arr[0] || null,
    team_ids: arr,
  };
};

const resolveValidTeamIds = async (db, companyId, teamIdsInput, legacyTeamId) => {
  const rawList = Array.isArray(teamIdsInput)
    ? teamIdsInput
    : legacyTeamId
    ? [legacyTeamId]
    : [];
  const uniqueIds = [...new Set(rawList.map((id) => String(id || '').trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const found = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.company_id, companyId), inArray(teams.id, uniqueIds)));
  const foundSet = new Set(found.map((t) => t.id));
  const invalid = uniqueIds.filter((id) => !foundSet.has(id));
  if (invalid.length > 0) {
    throw Object.assign(new Error('One or more selected teams were not found for this company.'), { status: 400 });
  }
  return uniqueIds;
};

const safeConnectedEmailSelect = {
  id: connected_emails.id,
  company_id: connected_emails.company_id,
  user_id: connected_emails.user_id,
  unipile_account_ref_id: connected_emails.unipile_account_ref_id,
  team_id: connected_emails.team_id,
  team_ids: connected_emails.team_ids,
  label: connected_emails.label,
  email_address: connected_emails.email_address,
  provider: connected_emails.provider,
  unipile_account_id: connected_emails.unipile_account_id,
  unipile_key_hint: connected_emails.unipile_key_hint,
  unipile_dsn: connected_emails.unipile_dsn,
  status: connected_emails.status,
  created_at: connected_emails.created_at,
  updated_at: connected_emails.updated_at,
};

/**
 * GET /api/companies/:companyId/connected-emails
 * List all connected emails for the specified company.
 */
export const getConnectedEmails = async (req, res, next) => {
  try {
    const company = req.company;
    const cacheKey = `dash:connected_emails:${company.id}`;
    const cached = await getCachedJson(cacheKey);
    if (cached && Array.isArray(cached.connectedEmails)) {
      return res.status(200).json({
        success: true,
        connectedEmails: cached.connectedEmails,
        cached: true,
      });
    }

    const db = getDb();
    await ensureTeamIdsColumn(db);
    const rows = await db
      .select(safeConnectedEmailSelect)
      .from(connected_emails)
      .where(eq(connected_emails.company_id, company.id))
      .orderBy(desc(connected_emails.created_at));
    const emails = rows.map(normalizeConnectedEmailOut);

    await setCachedJson(cacheKey, { connectedEmails: emails }, 3600);

    return res.status(200).json({
      success: true,
      connectedEmails: emails,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/connected-emails
 * Owner adds a connected email (with encrypted Unipile API key) for this company.
 */
export const addConnectedEmail = async (req, res, next) => {
  try {
    const {
      label = '',
      email_address,
      unipile_account_ref_id = null,
      unipile_account_id = '',
      unipile_api_key = '',
      unipile_dsn = '',
      provider = 'unipile',
      team_id = null,
      team_ids,
    } = req.body;

    if (!email_address || typeof email_address !== 'string' || !EMAIL_REGEX.test(email_address.trim())) {
      return res.status(400).json({ success: false, error: 'A valid email address is required.' });
    }

    const db = getDb();
    const company = req.company;
    const normalizedEmail = email_address.toLowerCase().trim();

    let resolvedRefId = null;
    let resolvedAccountId = unipile_account_id ? unipile_account_id.trim() : '';
    let resolvedDsn = unipile_dsn && typeof unipile_dsn === 'string' ? unipile_dsn.trim() : null;
    let encryptedKey = '';
    let keyHint = '';

    if (unipile_account_ref_id) {
      const [uniAcc] = await db
        .select()
        .from(unipile_accounts)
        .where(
          and(
            eq(unipile_accounts.id, unipile_account_ref_id),
            eq(unipile_accounts.company_id, company.id)
          )
        )
        .limit(1);

      if (!uniAcc) {
        return res.status(404).json({
          success: false,
          error: 'Selected Unipile account not found for this company.',
        });
      }

      resolvedRefId = uniAcc.id;
      resolvedAccountId = resolvedAccountId || uniAcc.unipile_account_id || '';
      if (!resolvedAccountId) {
        return res.status(400).json({
          success: false,
          error: 'Unipile Account ID (acc_...) is required for this email.',
        });
      }
      resolvedDsn = uniAcc.unipile_dsn;
      encryptedKey = uniAcc.api_key_encrypted;
      keyHint = uniAcc.api_key_hint;
    } else {
      if (!resolvedAccountId) {
        return res.status(400).json({
          success: false,
          error: 'Please select a Unipile account or provide a Unipile Account ID.',
        });
      }
      if (!unipile_api_key || typeof unipile_api_key !== 'string' || !unipile_api_key.trim()) {
        return res.status(400).json({ success: false, error: 'Unipile API Key is required.' });
      }
      const trimmedKey = unipile_api_key.trim();
      encryptedKey = encryptKey(trimmedKey);
      keyHint = maskApiKey(trimmedKey);
    }

    const [existing] = await db
      .select({ id: connected_emails.id })
      .from(connected_emails)
      .where(
        and(
          eq(connected_emails.company_id, company.id),
          sql`LOWER(${connected_emails.email_address}) = LOWER(${normalizedEmail})`
        )
      )
      .limit(1);

    if (existing) {
      return res.status(409).json({
        success: false,
        error: `Email "${normalizedEmail}" is already connected to this company.`,
      });
    }

    await ensureTeamIdsColumn(db);
    const validTeamIds = await resolveValidTeamIds(db, company.id, team_ids, team_id);

    const createdBy = req.user.accountType === 'user' ? req.user.id : (req.user.user_id || null);

    const [created] = await db
      .insert(connected_emails)
      .values({
        company_id: company.id,
        user_id: createdBy,
        unipile_account_ref_id: resolvedRefId,
        team_id: validTeamIds[0] || null,
        team_ids: validTeamIds,
        label: label && typeof label === 'string' && label.trim() ? label.trim() : normalizedEmail.split('@')[0],
        email_address: normalizedEmail,
        provider: provider || 'unipile',
        unipile_account_id: resolvedAccountId,
        unipile_api_key_encrypted: encryptedKey,
        unipile_key_hint: keyHint,
        unipile_dsn: resolvedDsn,
        status: 'active',
      })
      .returning(safeConnectedEmailSelect);

    await deleteCachedKeys([
      `dash:connected_emails:${company.id}`,
      `dash:teams:${company.id}`,
    ]);

    return res.status(201).json({
      success: true,
      message: `Connected email "${created.email_address}" linked successfully.`,
      connectedEmail: normalizeConnectedEmailOut(created),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/connected-emails/:emailId
 * Owner updates a connected email (label, email_address, unipile_account_ref_id, status).
 */
export const updateConnectedEmail = async (req, res, next) => {
  try {
    const { emailId } = req.params;
    const { label, email_address, unipile_account_ref_id, unipile_account_id, team_id, team_ids, status } = req.body;
    const db = getDb();
    await ensureTeamIdsColumn(db);
    const company = req.company;

    const [existing] = await db
      .select()
      .from(connected_emails)
      .where(and(eq(connected_emails.id, emailId), eq(connected_emails.company_id, company.id)))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Connected email not found.' });
    }

    const updates = { updated_at: new Date() };
    if (label !== undefined) updates.label = typeof label === 'string' ? label.trim() : '';
    if (status && ['active', 'disabled'].includes(status)) updates.status = status;

    if (email_address !== undefined) {
      if (!email_address || typeof email_address !== 'string' || !EMAIL_REGEX.test(email_address.trim())) {
        return res.status(400).json({ success: false, error: 'A valid email address is required.' });
      }
      const normalizedEmail = email_address.toLowerCase().trim();
      const [dup] = await db
        .select({ id: connected_emails.id })
        .from(connected_emails)
        .where(
          and(
            eq(connected_emails.company_id, company.id),
            sql`LOWER(${connected_emails.email_address}) = LOWER(${normalizedEmail})`,
            ne(connected_emails.id, emailId)
          )
        )
        .limit(1);

      if (dup) {
        return res.status(409).json({
          success: false,
          error: `Email "${normalizedEmail}" is already connected to this company.`,
        });
      }
      updates.email_address = normalizedEmail;
    }

    if (unipile_account_ref_id) {
      const [uniAcc] = await db
        .select()
        .from(unipile_accounts)
        .where(
          and(
            eq(unipile_accounts.id, unipile_account_ref_id),
            eq(unipile_accounts.company_id, company.id)
          )
        )
        .limit(1);

      if (!uniAcc) {
        return res.status(404).json({
          success: false,
          error: 'Selected Unipile account not found for this company.',
        });
      }

      updates.unipile_account_ref_id = uniAcc.id;
      if (uniAcc.unipile_account_id && !unipile_account_id) {
        updates.unipile_account_id = uniAcc.unipile_account_id;
      }
      updates.unipile_dsn = uniAcc.unipile_dsn;
      updates.unipile_api_key_encrypted = uniAcc.api_key_encrypted;
      updates.unipile_key_hint = uniAcc.api_key_hint;
    }

    if (typeof unipile_account_id === 'string' && unipile_account_id.trim()) {
      updates.unipile_account_id = unipile_account_id.trim();
    }

    if (team_ids !== undefined || team_id !== undefined) {
      const validTeamIds = await resolveValidTeamIds(db, company.id, team_ids, team_id);
      updates.team_ids = validTeamIds;
      updates.team_id = validTeamIds[0] || null;
    }

    const [updated] = await db
      .update(connected_emails)
      .set(updates)
      .where(and(eq(connected_emails.id, emailId), eq(connected_emails.company_id, company.id)))
      .returning(safeConnectedEmailSelect);

    // Sync any campaigns using this connected email
    const campaignSync = {};
    if (updates.email_address) campaignSync.connected_email_address = updates.email_address;
    if (updates.unipile_account_id) campaignSync.unipile_account_id = updates.unipile_account_id;
    if (updates.unipile_dsn) campaignSync.unipile_dsn = updates.unipile_dsn;
    if (updates.unipile_api_key_encrypted) {
      campaignSync.unipile_api_key_encrypted = updates.unipile_api_key_encrypted;
      campaignSync.unipile_key_hint = updates.unipile_key_hint;
    }
    if (Object.keys(campaignSync).length > 0) {
      campaignSync.updated_at = new Date();
      await db
        .update(email_campaigns)
        .set(campaignSync)
        .where(eq(email_campaigns.connected_email_id, emailId));
    }

    await deleteCachedKeys([
      `dash:connected_emails:${company.id}`,
      `dash:teams:${company.id}`,
      ...(company.user_id ? [`dash:campaigns:${company.user_id}`] : []),
    ]);

    return res.status(200).json({
      success: true,
      message: `Connected email "${updated.email_address}" updated.`,
      connectedEmail: normalizeConnectedEmailOut(updated),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/connected-emails/:emailId
 * Owner removes a connected email from the company.
 */
export const deleteConnectedEmail = async (req, res, next) => {
  try {
    const { emailId } = req.params;
    const db = getDb();
    const company = req.company;

    const [deleted] = await db
      .delete(connected_emails)
      .where(and(eq(connected_emails.id, emailId), eq(connected_emails.company_id, company.id)))
      .returning({ id: connected_emails.id, email_address: connected_emails.email_address });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Connected email not found.' });
    }

    await deleteCachedKeys([`dash:connected_emails:${company.id}`]);

    return res.status(200).json({
      success: true,
      message: `Disconnected email "${deleted.email_address}".`,
    });
  } catch (err) {
    next(err);
  }
};

export default {
  getConnectedEmails,
  addConnectedEmail,
  updateConnectedEmail,
  deleteConnectedEmail,
};
