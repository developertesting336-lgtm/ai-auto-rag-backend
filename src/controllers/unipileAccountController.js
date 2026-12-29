import crypto from 'crypto';
import { getDb } from '../db/drizzle.js';
import { unipile_accounts } from '../models/unipileAccount.js';
import { connected_emails } from '../models/connectedEmail.js';
import { encryptKey, decryptKey, maskApiKey } from '../utils/crypto.js';
import { fetchUnipileEmailsList, normalizeUnipileBaseUrl } from '../services/unipileService.js';
import { getCachedJson, setCachedJson, deleteCachedKeys } from '../services/redisCache.js';
import { eq, and, desc, ne } from 'drizzle-orm';

const safeUnipileSelect = {
  id: unipile_accounts.id,
  company_id: unipile_accounts.company_id,
  user_id: unipile_accounts.user_id,
  account_name: unipile_accounts.account_name,
  unipile_account_id: unipile_accounts.unipile_account_id,
  unipile_dsn: unipile_accounts.unipile_dsn,
  api_key_hint: unipile_accounts.api_key_hint,
  status: unipile_accounts.status,
  created_at: unipile_accounts.created_at,
  updated_at: unipile_accounts.updated_at,
};

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * GET /api/companies/:companyId/unipile-accounts
 */
export const getUnipileAccounts = async (req, res, next) => {
  try {
    const cacheKey = `dash:unipile_accounts:${req.company.id}`;
    const cached = await getCachedJson(cacheKey);
    if (cached && Array.isArray(cached.unipileAccounts)) {
      return res.status(200).json({
        success: true,
        unipileAccounts: cached.unipileAccounts,
        cached: true,
      });
    }

    const db = getDb();
    const accounts = await db
      .select(safeUnipileSelect)
      .from(unipile_accounts)
      .where(eq(unipile_accounts.company_id, req.company.id))
      .orderBy(desc(unipile_accounts.created_at));

    await setCachedJson(cacheKey, { unipileAccounts: accounts }, 3600);

    return res.status(200).json({
      success: true,
      unipileAccounts: accounts,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/unipile-accounts
 * Owner adds a Unipile Account (Account ID, DSN URL, API Key) with KEYS_HASH AES-256 encryption + SHA-256 hash.
 */
export const addUnipileAccount = async (req, res, next) => {
  try {
    const { account_name, unipile_account_id = '', unipile_dsn, unipile_api_key } = req.body;

    if (!account_name || !account_name.trim()) {
      return res.status(400).json({ success: false, error: 'Account label / name is required.' });
    }
    if (!unipile_api_key || !unipile_api_key.trim()) {
      return res.status(400).json({ success: false, error: 'Unipile API Key is required.' });
    }

    const db = getDb();
    const trimmedAccountId = typeof unipile_account_id === 'string' && unipile_account_id.trim()
      ? unipile_account_id.trim()
      : null;
    const trimmedDsn = (unipile_dsn && unipile_dsn.trim() ? unipile_dsn.trim() : 'https://api.unipile.com/v2').replace(/\/+$/, '');
    const trimmedKey = unipile_api_key.trim();

    if (trimmedAccountId) {
      const [existing] = await db
        .select({ id: unipile_accounts.id })
        .from(unipile_accounts)
        .where(
          and(
            eq(unipile_accounts.company_id, req.company.id),
            eq(unipile_accounts.unipile_account_id, trimmedAccountId)
          )
        )
        .limit(1);

      if (existing) {
        return res.status(409).json({
          success: false,
          error: `Unipile Account ID "${trimmedAccountId}" is already added to this company.`,
        });
      }
    }

    const encryptedKey = encryptKey(trimmedKey);
    const keyHash = hashApiKey(trimmedKey);
    const keyHint = maskApiKey(trimmedKey);
    const createdBy = req.user.accountType === 'user' ? req.user.id : (req.user.user_id || null);

    const [created] = await db
      .insert(unipile_accounts)
      .values({
        company_id: req.company.id,
        user_id: createdBy,
        account_name: account_name.trim(),
        unipile_account_id: trimmedAccountId,
        unipile_dsn: trimmedDsn,
        api_key_encrypted: encryptedKey,
        api_key_hash: keyHash,
        api_key_hint: keyHint,
        status: 'active',
      })
      .returning(safeUnipileSelect);

    await deleteCachedKeys([`dash:unipile_accounts:${req.company.id}`]);

    return res.status(201).json({
      success: true,
      message: `Unipile account "${created.account_name}" saved and encrypted.`,
      unipileAccount: created,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/unipile-accounts/:accountId/test
 * Test live connectivity against Unipile API to verify fetching/sending capability.
 */
export const testUnipileAccount = async (req, res, next) => {
  try {
    const { accountId } = req.params;
    const db = getDb();

    const [account] = await db
      .select()
      .from(unipile_accounts)
      .where(and(eq(unipile_accounts.id, accountId), eq(unipile_accounts.company_id, req.company.id)))
      .limit(1);

    if (!account) {
      return res.status(404).json({ success: false, error: 'Unipile account not found.' });
    }

    const plainKey = decryptKey(account.api_key_encrypted);
    if (!plainKey) {
      return res.status(400).json({ success: false, error: 'Failed to decrypt Unipile API key.' });
    }

    const dsn = account.unipile_dsn.replace(/\/+$/, '');

    try {
      if (account.unipile_account_id) {
        const result = await fetchUnipileEmailsList({
          dsn,
          apiKey: plainKey,
          accountId: account.unipile_account_id,
          limit: 1,
        });

        if (!result.ok) {
          return res.status(400).json({
            success: false,
            error: `Unipile returned HTTP ${result.status}: ${String(result.errorText || '').slice(0, 200)}`,
          });
        }

        const count = Array.isArray(result.data?.items) ? result.data.items.length : 0;
        return res.status(200).json({
          success: true,
          message: `Connected to Unipile v2! Verified mail fetch/send access (${count} sample email checked).`,
        });
      }

      const baseUrl = normalizeUnipileBaseUrl(dsn);
      let uniRes = await fetch(`${baseUrl}/v2/accounts`, {
        headers: { 'X-API-KEY': plainKey, Accept: 'application/json' },
      });
      if (uniRes.status === 404) {
        uniRes = await fetch(`${baseUrl}/api/v1/accounts`, {
          headers: { 'X-API-KEY': plainKey, Accept: 'application/json' },
        });
      }
      if (!uniRes.ok) {
        const errText = await uniRes.text().catch(() => '');
        return res.status(400).json({
          success: false,
          error: `Unipile returned HTTP ${uniRes.status}: ${errText.slice(0, 200)}`,
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Connected to Unipile v2! API key and DSN verified.',
      });
    } catch (fetchErr) {
      return res.status(400).json({
        success: false,
        error: `Could not reach Unipile DSN (${dsn}): ${fetchErr.message}`,
      });
    }
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/unipile-accounts/:accountId
 * Owner updates an existing Unipile account and syncs linked connected_emails.
 */
export const updateUnipileAccount = async (req, res, next) => {
  try {
    const { accountId } = req.params;
    const { account_name, unipile_account_id, unipile_dsn, unipile_api_key, status } = req.body;
    const db = getDb();

    const [existing] = await db
      .select()
      .from(unipile_accounts)
      .where(and(eq(unipile_accounts.id, accountId), eq(unipile_accounts.company_id, req.company.id)))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Unipile account not found.' });
    }

    const updates = { updated_at: new Date() };
    if (account_name && account_name.trim()) updates.account_name = account_name.trim();
    if (unipile_dsn && unipile_dsn.trim()) updates.unipile_dsn = unipile_dsn.trim().replace(/\/+$/, '');
    if (status && ['active', 'disabled'].includes(status)) updates.status = status;

    if (unipile_account_id && unipile_account_id.trim()) {
      const trimmedAccId = unipile_account_id.trim();
      const [dup] = await db
        .select({ id: unipile_accounts.id })
        .from(unipile_accounts)
        .where(
          and(
            eq(unipile_accounts.company_id, req.company.id),
            eq(unipile_accounts.unipile_account_id, trimmedAccId),
            ne(unipile_accounts.id, accountId)
          )
        )
        .limit(1);
      if (dup) {
        return res.status(409).json({
          success: false,
          error: `Unipile Account ID "${trimmedAccId}" is already used by another account in this company.`,
        });
      }
      updates.unipile_account_id = trimmedAccId;
    }

    if (unipile_api_key && typeof unipile_api_key === 'string' && unipile_api_key.trim()) {
      const trimmedKey = unipile_api_key.trim();
      updates.api_key_encrypted = encryptKey(trimmedKey);
      updates.api_key_hash = hashApiKey(trimmedKey);
      updates.api_key_hint = maskApiKey(trimmedKey);
    }

    const [updated] = await db
      .update(unipile_accounts)
      .set(updates)
      .where(and(eq(unipile_accounts.id, accountId), eq(unipile_accounts.company_id, req.company.id)))
      .returning(safeUnipileSelect);

    // Sync linked connected_emails with updated credentials
    const emailSyncUpdates = { updated_at: new Date() };
    if (updates.unipile_account_id) emailSyncUpdates.unipile_account_id = updates.unipile_account_id;
    if (updates.unipile_dsn) emailSyncUpdates.unipile_dsn = updates.unipile_dsn;
    if (updates.api_key_encrypted) {
      emailSyncUpdates.unipile_api_key_encrypted = updates.api_key_encrypted;
      emailSyncUpdates.unipile_key_hint = updates.api_key_hint;
    }
    if (Object.keys(emailSyncUpdates).length > 1) {
      await db
        .update(connected_emails)
        .set(emailSyncUpdates)
        .where(
          and(
            eq(connected_emails.company_id, req.company.id),
            eq(connected_emails.unipile_account_ref_id, accountId)
          )
        );
    }

    await deleteCachedKeys([
      `dash:unipile_accounts:${req.company.id}`,
      `dash:connected_emails:${req.company.id}`,
    ]);

    return res.status(200).json({
      success: true,
      message: `Unipile account "${updated.account_name}" updated.`,
      unipileAccount: updated,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/unipile-accounts/:accountId
 */
export const deleteUnipileAccount = async (req, res, next) => {
  try {
    const { accountId } = req.params;
    const db = getDb();

    const [deleted] = await db
      .delete(unipile_accounts)
      .where(and(eq(unipile_accounts.id, accountId), eq(unipile_accounts.company_id, req.company.id)))
      .returning({ id: unipile_accounts.id, account_name: unipile_accounts.account_name });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Unipile account not found.' });
    }

    await deleteCachedKeys([
      `dash:unipile_accounts:${req.company.id}`,
      `dash:connected_emails:${req.company.id}`,
    ]);

    return res.status(200).json({
      success: true,
      message: `Unipile account "${deleted.account_name}" removed.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/unipile-accounts/:accountId/remote-accounts
 * Fetches connected accounts (emails, WhatsApp, LinkedIn) directly from Unipile v2 Accounts API
 * so owners don't have to copy-paste account_id manually.
 */
export const fetchRemoteUnipileAccounts = async (req, res, next) => {
  try {
    const { accountId } = req.params;
    const db = getDb();

    const [uniAcc] = await db
      .select()
      .from(unipile_accounts)
      .where(and(eq(unipile_accounts.id, accountId), eq(unipile_accounts.company_id, req.company.id)))
      .limit(1);

    if (!uniAcc) {
      return res.status(404).json({ success: false, error: 'Unipile account not found.' });
    }

    const plainKey = decryptKey(uniAcc.api_key_encrypted);
    if (!plainKey) {
      return res.status(400).json({ success: false, error: 'Stored Unipile API key could not be decrypted.' });
    }

    const baseUrl = normalizeUnipileBaseUrl(uniAcc.unipile_dsn);
    let uniRes = await fetch(`${baseUrl}/v2/accounts`, {
      headers: { 'X-API-KEY': plainKey, Accept: 'application/json' },
    });
    let apiVersion = 'v2';

    if (uniRes.status === 404 || uniRes.status === 405) {
      uniRes = await fetch(`${baseUrl}/api/v1/accounts`, {
        headers: { 'X-API-KEY': plainKey, Accept: 'application/json' },
      });
      apiVersion = 'v1';
    }

    if (!uniRes.ok) {
      const errText = await uniRes.text().catch(() => '');
      return res.status(400).json({
        success: false,
        error: `Unipile Accounts API returned HTTP ${uniRes.status}: ${errText.slice(0, 200)}`,
      });
    }

    const data = await uniRes.json().catch(() => ({}));
    const rawItems = Array.isArray(data)
      ? data
      : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.accounts)
      ? data.accounts
      : [];

    const accounts = rawItems
      .filter((item) => item && (item.id || item.account_id))
      .map((item) => {
        const provider = String(
          item.provider || item.type || item.source || item.connection_params?.im?.provider || 'unknown'
        ).toLowerCase();
        const email =
          item.email ||
          item.identifier ||
          item.connection_params?.mail?.username ||
          item.connection_params?.mail?.email ||
          item.connection_params?.im?.username ||
          item.username ||
          '';
        const name = item.name || item.display_name || (email ? email.split('@')[0] : String(item.id || item.account_id));
        const status = String(item.status || item.sources?.[0]?.status || 'active').toLowerCase();
        return {
          id: String(item.id || item.account_id),
          name: String(name),
          email: String(email || ''),
          provider,
          status,
        };
      });

    return res.status(200).json({
      success: true,
      apiVersion,
      accounts,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      error: `Failed to fetch accounts from Unipile: ${err.message}`,
    });
  }
};

export default {
  getUnipileAccounts,
  addUnipileAccount,
  updateUnipileAccount,
  testUnipileAccount,
  deleteUnipileAccount,
};
