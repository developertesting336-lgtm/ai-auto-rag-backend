import crypto from 'crypto';
import { getDb } from '../db/drizzle.js';
import { email_integrations, inbound_emails } from '../models/emailIntegration.js';
import { connected_emails } from '../models/connectedEmail.js';
import { email_campaigns } from '../models/campaign.js';
import { companies } from '../models/company.js';
import { users } from '../models/user.js';
import { eq, and, desc, or, sql } from 'drizzle-orm';
import { getUserSubscriptionStatus } from '../middleware/subscriptionMiddleware.js';
import { classifyEmailTagWithOwnerAi } from '../services/emailTaggingService.js';
import { deleteCachedKeys } from '../services/redisCache.js';
import { fetchUnipileEmailById } from '../services/unipileService.js';
import { broadcastCompanyEvent } from '../services/realtimeInboxService.js';
import { logActivityAudit } from '../services/auditLogService.js';
import { evaluateAndApplyRulesForEmail } from '../services/workflowRuleEngine.js';

const inFlightWebhookKeys = new Set();
import { unipile_accounts } from '../models/unipileAccount.js';
import { decryptKey } from '../utils/crypto.js';

/**
 * Generate a cryptographically secure unique webhook token
 */
function generateWebhookToken() {
  return `whk_${crypto.randomBytes(16).toString('hex')}`;
}

/**
 * Email & Unipile Integration Controller
 */
export const getUnipileSettings = async (req, res, next) => {
  try {
    const db = getDb();
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const baseUrl = `${protocol}://${host}`;

    let [settings] = await db
      .select()
      .from(email_integrations)
      .where(and(eq(email_integrations.user_id, req.user.id), eq(email_integrations.provider, 'unipile')))
      .limit(1);

    // If user has no record or missing webhook_token, auto-generate a unique one ONLY for platform owners in `users`
    if (!settings) {
      const [platformUser] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, req.user.id))
        .limit(1);

      if (!platformUser) {
        return res.status(200).json({
          success: true,
          settings: null,
          message: 'Webhook integration is managed by the company owner.',
        });
      }

      let token = generateWebhookToken();
      for (let attempt = 0; attempt < 5; attempt++) {
        const [dup] = await db
          .select({ id: email_integrations.id })
          .from(email_integrations)
          .where(eq(email_integrations.webhook_token, token))
          .limit(1);
        if (!dup) break;
        token = generateWebhookToken();
      }
      const generatedUrl = `${baseUrl}/api/email/webhook/${token}`;
      const [created] = await db
        .insert(email_integrations)
        .values({
          user_id: req.user.id,
          provider: 'unipile',
          api_key: '',
          webhook_token: token,
          webhook_url: generatedUrl,
          is_active: true,
        })
        .returning();
      settings = created;
    } else if (!settings.webhook_token || !settings.webhook_url) {
      let token = settings.webhook_token || generateWebhookToken();
      if (!settings.webhook_token) {
        for (let attempt = 0; attempt < 5; attempt++) {
          const [dup] = await db
            .select({ id: email_integrations.id })
            .from(email_integrations)
            .where(eq(email_integrations.webhook_token, token))
            .limit(1);
          if (!dup) break;
          token = generateWebhookToken();
        }
      }
      const generatedUrl = `${baseUrl}/api/email/webhook/${token}`;
      const [updated] = await db
        .update(email_integrations)
        .set({ webhook_token: token, webhook_url: generatedUrl, updated_at: new Date() })
        .where(eq(email_integrations.id, settings.id))
        .returning();
      settings = updated;
    }

    // Mask key for safety
    const maskedKey = settings.api_key && settings.api_key.length > 8
      ? `${settings.api_key.slice(0, 4)}••••${settings.api_key.slice(-4)}`
      : (settings.api_key ? '••••••••' : '');

    const dedicatedWebhookUrl = `${baseUrl}/api/email/webhook/${settings.webhook_token}`;

    return res.status(200).json({
      success: true,
      settings: {
        id: settings.id,
        provider: settings.provider,
        api_key_masked: maskedKey,
        webhook_token: settings.webhook_token,
        webhook_url: dedicatedWebhookUrl,
        account_id: settings.account_id,
        ai_prompt: settings.ai_prompt || '',
        is_active: settings.is_active,
        created_at: settings.created_at,
        updated_at: settings.updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const saveUnipileSettings = async (req, res, next) => {
  try {
    const { api_key, account_id, ai_prompt } = req.body;
    const db = getDb();
    const host = req.get('host');
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const baseUrl = `${protocol}://${host}`;

    // Check if settings record exists
    const [existing] = await db
      .select()
      .from(email_integrations)
      .where(and(eq(email_integrations.user_id, req.user.id), eq(email_integrations.provider, 'unipile')))
      .limit(1);

    const trimmedKey = typeof api_key === 'string' ? api_key.trim() : '';
    const finalKey = trimmedKey || existing?.api_key || '';

    // If new integration and no key provided
    if (!existing && !finalKey) {
      return res.status(400).json({ success: false, error: 'Unipile API key is required.' });
    }

    const trimmedAccountId = account_id !== undefined ? String(account_id).trim() : (existing?.account_id || null);
    const finalPrompt = ai_prompt !== undefined ? String(ai_prompt).trim() : (existing?.ai_prompt || null);

    let savedRecord;

    if (existing) {
      const token = existing.webhook_token || generateWebhookToken();
      const updateData = {
        updated_at: new Date(),
      };
      if (trimmedKey) updateData.api_key = trimmedKey;
      if (account_id !== undefined) updateData.account_id = trimmedAccountId;
      if (ai_prompt !== undefined) updateData.ai_prompt = finalPrompt;
      if (!existing.webhook_token) updateData.webhook_token = token;

      const [updated] = await db
        .update(email_integrations)
        .set(updateData)
        .where(eq(email_integrations.id, existing.id))
        .returning();
      savedRecord = updated;
    } else {
      const token = generateWebhookToken();
      const [created] = await db
        .insert(email_integrations)
        .values({
          user_id: req.user.id,
          provider: 'unipile',
          api_key: finalKey,
          webhook_token: token,
          account_id: trimmedAccountId || null,
          ai_prompt: finalPrompt || null,
        })
        .returning();
      savedRecord = created;
    }

    const maskedKey = savedRecord.api_key && savedRecord.api_key.length > 8
      ? `${savedRecord.api_key.slice(0, 4)}••••${savedRecord.api_key.slice(-4)}`
      : (savedRecord.api_key ? '••••••••' : '');

    const dedicatedWebhookUrl = `${baseUrl}/api/email/webhook/${savedRecord.webhook_token}`;

    return res.status(200).json({
      success: true,
      message: 'Unipile configuration updated successfully.',
      settings: {
        id: savedRecord.id,
        provider: savedRecord.provider,
        api_key_masked: maskedKey,
        webhook_token: savedRecord.webhook_token,
        webhook_url: dedicatedWebhookUrl,
        account_id: savedRecord.account_id,
        ai_prompt: savedRecord.ai_prompt || '',
        is_active: savedRecord.is_active,
        updated_at: savedRecord.updated_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Dedicated endpoint to update AI Email Automation Prompt & Instructions
 */
export const saveEmailPrompt = async (req, res, next) => {
  try {
    const { prompt } = req.body;
    const db = getDb();

    if (prompt === undefined || typeof prompt !== 'string') {
      return res.status(400).json({ success: false, error: 'Prompt string is required.' });
    }

    const trimmedPrompt = prompt.trim();

    const [existing] = await db
      .select()
      .from(email_integrations)
      .where(and(eq(email_integrations.user_id, req.user.id), eq(email_integrations.provider, 'unipile')))
      .limit(1);

    let savedRecord;

    if (existing) {
      const [updated] = await db
        .update(email_integrations)
        .set({
          ai_prompt: trimmedPrompt,
          updated_at: new Date(),
        })
        .where(eq(email_integrations.id, existing.id))
        .returning();
      savedRecord = updated;
    } else {
      const token = generateWebhookToken();
      const [created] = await db
        .insert(email_integrations)
        .values({
          user_id: req.user.id,
          provider: 'unipile',
          api_key: '',
          webhook_token: token,
          ai_prompt: trimmedPrompt,
          is_active: true,
        })
        .returning();
      savedRecord = created;
    }

    return res.status(200).json({
      success: true,
      message: 'AI email prompt instructions saved successfully.',
      ai_prompt: savedRecord.ai_prompt || '',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Inbound Webhook Listener for Unipile events
 * High-scale multi-tenant identification:
 * 1. Primary: Unique URL token (/api/email/webhook/:token)
 * 2. Secondary: Unipile account_id matching from payload
 */
export const handleWebhook = async (req, res) => {
  try {
    const db = getDb();
    const token = req.params.token || req.query.token;
    let payload = req.body || {};
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        payload = {};
      }
    }

    console.log(
      '[Unipile Webhook Debug] /api/email/webhook',
      JSON.stringify(
        {
          token: token || null,
          contentType: req.headers['content-type'] || null,
          payload,
        },
        null,
        2
      )
    );

    const accountId =
      payload.account_id ||
      payload.payload?.account_id ||
      payload.payload?.email?.account_id ||
      payload.data?.account_id ||
      payload.accountId ||
      payload.data?.accountId;

    let integration = null;

    // Strategy 1: URL Token (Guaranteed O(1) multi-tenant lookup)
    if (token) {
      const [found] = await db
        .select()
        .from(email_integrations)
        .where(eq(email_integrations.webhook_token, token.trim()))
        .limit(1);
      integration = found;
    }

    // Strategy 2: Unipile Account ID matching (Indexed lookup)
    if (!integration && accountId) {
      const [found] = await db
        .select()
        .from(email_integrations)
        .where(eq(email_integrations.account_id, String(accountId).trim()))
        .limit(1);
      integration = found;
    }

    if (!integration) {
      console.warn('[Unipile Webhook] Unidentified event: No matching token or account_id found.');
      // Return 200 so Unipile does not aggressively retry invalid endpoints
      return res.status(200).json({
        success: false,
        warning: 'Unrecognized webhook token or account_id. Please verify your integration setup.',
      });
    }

    // Subscription & 7-Day Trial Check: After 1 week, email automation halts unless paid
    const subStatus = await getUserSubscriptionStatus(integration.user_id);
    if (!subStatus.hasActiveSubscription) {
      console.warn(`[Unipile Webhook] User ${integration.user_id} 7-day trial expired or unpaid. Halting automation.`);
      return res.status(200).json({
        success: false,
        warning: 'Email automation halted: 7-day free trial expired. An active subscription is required to process and automate emails.',
        trialExpired: subStatus.isTrialExpired,
      });
    }

    // Ignore non-inbound webhook events (e.g. email.folder.update, mail_sent, mail_moved)
    const eventName = String(payload.event || payload.type || '').toLowerCase().trim();
    const providerHint = String(
      payload.account_provider || payload.provider || payload.channel || payload.account_type || ''
    ).toLowerCase();
    const detectedChannel =
      providerHint.includes('whatsapp') || eventName.includes('whatsapp')
        ? 'whatsapp'
        : providerHint.includes('linkedin') || eventName.includes('linkedin')
        ? 'linkedin'
        : 'email';
    const externalChatId =
      payload.chat_id ||
      payload.payload?.chat_id ||
      payload.payload?.message?.chat_id ||
      payload.message?.chat_id ||
      null;

    if (
      eventName &&
      ![
        'mail_received',
        'email_received',
        'email.received',
        'email.new',
        'mail.new',
        'message.new',
        'message_received',
        'new_message',
        'whatsapp.message',
        'linkedin.message',
        'inbound_email',
      ].includes(eventName)
    ) {
      return res.status(200).json({
        success: true,
        ignored: true,
        reason: `Ignored non-inbound event "${eventName}".`,
      });
    }

    // Only process INBOX folder events when Unipile v2 sends per-folder notifications (avoids duplicate IMPORTANT / CATEGORY_PERSONAL copies)
    const folderId = String(payload.payload?.folder_id || '').toUpperCase().trim();
    if (folderId && folderId !== 'INBOX') {
      return res.status(200).json({
        success: true,
        ignored: true,
        reason: `Ignored non-INBOX folder "${folderId}".`,
      });
    }

    // Extract email data from Unipile v2 (payload.payload.email) / v1 (mail_received) event
    let emailData =
      payload.payload?.email ||
      payload.payload?.message ||
      (payload.payload && payload.payload.object !== 'EmailFolder' ? payload.payload : null) ||
      payload.email ||
      payload.message ||
      payload.data ||
      payload;

    // For Event wrappers (payload.object === 'Event'), avoid falling back to Event id (evt_...)
    const messageId =
      emailData.email_id ||
      emailData.id ||
      emailData.message_id ||
      emailData.provider_id ||
      payload.email_id ||
      (payload.object !== 'Event' ? payload.id : null) ||
      null;
    const resolvedAccountId = accountId ? String(accountId).trim() : (integration.account_id || null);

    // Resolve company_id and team_id from connected_emails / email_campaigns / companies
    let resolvedCompanyId = null;
    let resolvedTeamId = null;
    let unipileCreds = null;

    if (resolvedAccountId) {
      const [connEmail] = await db
        .select({
          id: connected_emails.id,
          company_id: connected_emails.company_id,
          team_id: connected_emails.team_id,
          unipile_dsn: connected_emails.unipile_dsn,
          unipile_api_key_encrypted: connected_emails.unipile_api_key_encrypted,
        })
        .from(connected_emails)
        .where(eq(connected_emails.unipile_account_id, resolvedAccountId))
        .limit(1);

      if (connEmail) {
        resolvedCompanyId = connEmail.company_id;
        if (connEmail.unipile_api_key_encrypted) {
          unipileCreds = {
            dsn: connEmail.unipile_dsn,
            apiKey: decryptKey(connEmail.unipile_api_key_encrypted),
          };
        }
        if (connEmail.team_id) {
          resolvedTeamId = connEmail.team_id;
        } else {
          const [linkedCampaign] = await db
            .select({ team_id: email_campaigns.team_id })
            .from(email_campaigns)
            .where(
              and(
                or(
                  eq(email_campaigns.connected_email_id, connEmail.id),
                  eq(email_campaigns.unipile_account_id, resolvedAccountId)
                ),
                eq(email_campaigns.status, 'active')
              )
            )
            .limit(1);
          if (linkedCampaign?.team_id) {
            resolvedTeamId = linkedCampaign.team_id;
          }
        }
      }
    }

    if (!resolvedCompanyId) {
      const [ownerCompany] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.user_id, integration.user_id))
        .orderBy(desc(companies.created_at))
        .limit(1);
      if (ownerCompany) resolvedCompanyId = ownerCompany.id;
    }

    // If Unipile sent a thin webhook (only email_id + account_id), fetch metadata from Unipile v2
    const hasBasicFields = Boolean(
      emailData.from_attendee || emailData.from || emailData.sender || emailData.subject
    );
    if (!hasBasicFields && messageId && resolvedAccountId) {
      if (!unipileCreds && resolvedCompanyId) {
        const [uniAcc] = await db
          .select()
          .from(unipile_accounts)
          .where(eq(unipile_accounts.company_id, resolvedCompanyId))
          .limit(1);
        if (uniAcc?.api_key_encrypted) {
          unipileCreds = {
            dsn: uniAcc.unipile_dsn,
            apiKey: decryptKey(uniAcc.api_key_encrypted),
          };
        }
      }
      if (unipileCreds?.apiKey) {
        const fetched = await fetchUnipileEmailById({
          dsn: unipileCreds.dsn,
          apiKey: unipileCreds.apiKey,
          accountId: resolvedAccountId,
          messageId: String(messageId),
        });
        if (fetched.ok && fetched.data) {
          emailData = { ...emailData, ...fetched.data };
        }
      }
    }

    let fromEmail = '';
    let fromName = '';

    const rawFromSource = emailData.from_attendee || emailData.from_attendees || emailData.from || emailData.sender;
    const rawFrom = Array.isArray(rawFromSource) ? rawFromSource[0] : rawFromSource;

    if (typeof rawFrom === 'object' && rawFrom !== null) {
      fromEmail = rawFrom.identifier || rawFrom.email || rawFrom.address || '';
      fromName = rawFrom.display_name || rawFrom.name || '';
    } else if (typeof rawFrom === 'string') {
      const match = rawFrom.match(/^(.*?)\s*<(.+?)>$/);
      if (match) {
        fromName = match[1].trim();
        fromEmail = match[2].trim();
      } else {
        fromEmail = rawFrom.trim();
      }
    }

    const rawTo = emailData.to_attendees || emailData.to || emailData.recipients;
    const toEmail = Array.isArray(rawTo)
      ? rawTo.map((t) => (typeof t === 'object' && t !== null ? t.identifier || t.email || t.address : t)).join(', ')
      : (rawTo || '');

    const subject = (emailData.subject || emailData.title || '').trim();
    const body = emailData.plain_text || emailData.body_plain || emailData.body || emailData.body_html || emailData.html || emailData.text || emailData.snippet || '';
    const plainText = String(body).replace(/<[^>]*>?/gm, '').trim();
    const snippet = (emailData.snippet ? String(emailData.snippet).replace(/<[^>]*>?/gm, '').trim() : '') || (plainText ? plainText.slice(0, 180) : '');

    // Reject empty/non-email payloads so "Unknown Sender / No Subject" ghost rows are never saved
    if (!fromEmail && !subject && !plainText) {
      return res.status(200).json({
        success: true,
        ignored: true,
        reason: 'Webhook payload contained no sender, subject, or body.',
      });
    }

    const finalSubject = subject || 'No Subject';

    // Deduplicate concurrent same-millisecond webhooks & retries
    const dedupKey = messageId
      ? `${integration.user_id}:msg:${String(messageId)}`
      : `${integration.user_id}:fb:${fromEmail.toLowerCase()}|${finalSubject}|${snippet.slice(0, 60)}`;

    if (inFlightWebhookKeys.has(dedupKey)) {
      return res.status(200).json({
        success: true,
        received: true,
        duplicate: true,
        reason: 'Concurrent duplicate webhook suppressed.',
      });
    }

    inFlightWebhookKeys.add(dedupKey);
    try {
      if (messageId) {
        const [existingMail] = await db
          .select({ id: inbound_emails.id })
          .from(inbound_emails)
          .where(
            and(
              eq(inbound_emails.user_id, integration.user_id),
              eq(inbound_emails.message_id, String(messageId))
            )
          )
          .limit(1);

        if (existingMail) {
          return res.status(200).json({
            success: true,
            received: true,
            duplicate: true,
            emailId: existingMail.id,
          });
        }
      } else {
        const [existingFallback] = await db
          .select({ id: inbound_emails.id })
          .from(inbound_emails)
          .where(
            and(
              eq(inbound_emails.user_id, integration.user_id),
              eq(inbound_emails.from_email, fromEmail),
              eq(inbound_emails.subject, finalSubject),
              eq(inbound_emails.snippet, snippet)
            )
          )
          .limit(1);

        if (existingFallback) {
          return res.status(200).json({
            success: true,
            received: true,
            duplicate: true,
            emailId: existingFallback.id,
          });
        }
      }

      const aiTag = await classifyEmailTagWithOwnerAi({
        db,
        ownerUserId: integration.user_id,
        subject: finalSubject,
        fromEmail,
        fromName,
        bodyPreview: snippet || plainText,
      });

      // Store inbound email event in database (short preview + metadata; full email fetched & cached on open)
      let savedInbound;
      try {
        const [inserted] = await db
          .insert(inbound_emails)
          .values({
            user_id: integration.user_id,
            company_id: resolvedCompanyId,
            team_id: resolvedTeamId,
            account_id: resolvedAccountId,
            message_id: messageId ? String(messageId) : null,
            channel: detectedChannel,
            external_chat_id: externalChatId ? String(externalChatId) : null,
            from_email: fromEmail,
            from_name: fromName,
            to_email: toEmail,
            subject: finalSubject,
            snippet: snippet,
            body: plainText,
            tag: aiTag,
            reply_status: 'received',
            raw_payload: payload,
          })
          .returning();
        savedInbound = inserted;
      } catch (insertErr) {
        if (insertErr?.code === '23505') {
          return res.status(200).json({
            success: true,
            received: true,
            duplicate: true,
          });
        }
        throw insertErr;
      }

      // Run owner's active "If-Then" workflow automation rules on incoming email
      if (resolvedCompanyId && savedInbound) {
        try {
          const { updates } = await evaluateAndApplyRulesForEmail({
            db,
            companyId: resolvedCompanyId,
            ownerUserId: integration.user_id,
            mail: savedInbound,
            triggerType: 'email_received',
          });
          if (updates && Object.keys(updates).length > 0) {
            savedInbound = { ...savedInbound, ...updates };
          }
        } catch (ruleErr) {
          console.warn('[WorkflowRuleEngine] Error evaluating email_received rules:', ruleErr.message);
        }
      }

      // Invalidate cached thread emails if this incoming mail is a reply
      if (resolvedCompanyId) {
        const cleanSubject = finalSubject.replace(/^(re|fwd):\s*/gi, '').trim();
        const replyRef = emailData.in_reply_to || emailData.thread_id || null;
        if (replyRef || cleanSubject) {
          const relatedInbound = await db
            .select({ id: inbound_emails.id, reply_status: inbound_emails.reply_status })
            .from(inbound_emails)
            .where(
              and(
                eq(inbound_emails.company_id, resolvedCompanyId),
                replyRef
                  ? eq(inbound_emails.message_id, String(replyRef))
                  : sql`LOWER(REGEXP_REPLACE(COALESCE(${inbound_emails.subject}, ''), '^(re|fwd):\\s*', '', 'gi')) = LOWER(${cleanSubject})`
              )
            )
            .limit(20);

          const keysToDelete = relatedInbound.flatMap((r) => [
            `email:full:${resolvedCompanyId}:${r.id}:${r.reply_status || 'received'}`,
            `email:full:${resolvedCompanyId}:${r.id}:received`,
            `email:full:${resolvedCompanyId}:${r.id}:replied`,
          ]);
          await deleteCachedKeys(keysToDelete);
        }
      }

      // console.log(`[Unipile Webhook] Stored inbound email from "${fromEmail}" (Subject: "${subject}") for user ${integration.user_id}`);

      if (resolvedCompanyId) {
        broadcastCompanyEvent(resolvedCompanyId, 'new_email', {
          email: {
            id: savedInbound.id,
            source: 'inbound',
            campaign_id: null,
            campaign_name: 'Unipile Inbox',
            team_id: savedInbound.team_id || null,
            message_id: savedInbound.message_id || null,
            account_id: savedInbound.account_id || null,
            from_email: savedInbound.from_email || '',
            from_name: savedInbound.from_name || '',
            to_email: savedInbound.to_email || '',
            subject: savedInbound.subject || 'No Subject',
            snippet: savedInbound.snippet || '',
            body: savedInbound.body || savedInbound.snippet || '',
            tag: savedInbound.tag || null,
            assigned_to: null,
            inbox_state: 'open',
            reply_status: 'received',
            is_read: false,
            notes_count: 0,
            created_at: savedInbound.created_at,
          },
        });
      }

      await logActivityAudit({
        companyId: resolvedCompanyId,
        userId: integration.user_id,
        category: 'webhook',
        action: 'unipile_webhook',
        status: 'success',
        actorName: fromName || fromEmail || 'Unipile',
        actorEmail: fromEmail || null,
        targetId: token || integration.webhook_token || savedInbound.id,
        summary: `Inbound email webhook received from ${fromEmail || 'Unknown'} — "${finalSubject}"`,
        payload: { _webhookToken: token || integration.webhook_token || null, body: payload },
      });

      if (aiTag) {
        await logActivityAudit({
          companyId: resolvedCompanyId,
          userId: integration.user_id,
          category: 'ai_execution',
          action: 'ai_classification',
          status: 'success',
          targetId: savedInbound.id,
          summary: `AI classified email "${finalSubject}" as [${aiTag}]`,
          payload: { mailId: savedInbound.id, tag: aiTag, subject: finalSubject, fromEmail },
        });
      }

      return res.status(200).json({
        success: true,
        received: true,
        emailId: savedInbound.id,
        userId: integration.user_id,
      });
    } finally {
      inFlightWebhookKeys.delete(dedupKey);
    }
  } catch (err) {
    console.error('[Unipile Webhook Error]:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

/**
 * Fetch inbound emails for the logged-in user
 */
export const getInboundEmails = async (req, res, next) => {
  try {
    const db = getDb();
    const emails = await db
      .select()
      .from(inbound_emails)
      .where(eq(inbound_emails.user_id, req.user.id))
      .orderBy(desc(inbound_emails.created_at))
      .limit(100);

    return res.status(200).json({
      success: true,
      emails,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Fetch a single inbound email by ID, and if possible fetch live details from Unipile
 */
export const getInboundEmailById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const db = getDb();

    // Look up email by DB uuid
    const [email] = await db
      .select()
      .from(inbound_emails)
      .where(and(eq(inbound_emails.user_id, req.user.id), eq(inbound_emails.id, id)))
      .limit(1);

    if (!email) {
      return res.status(404).json({ success: false, error: 'Email record not found.' });
    }

    // Check if user has an active Unipile integration
    const [integration] = await db
      .select()
      .from(email_integrations)
      .where(and(eq(email_integrations.user_id, req.user.id), eq(email_integrations.provider, 'unipile')))
      .limit(1);

    let unipileLive = null;
    let unipileNote = null;

    // If email has Unipile message ID and user has API key, fetch live from Unipile
    if (email.message_id && integration?.api_key && !email.message_id.startsWith('msg_sim_')) {
      try {
        const unipileEndpoints = [
          `https://api.unipile.com/api/v1/emails/${email.message_id}`,
          `https://api.unipile.com/api/v1/messages/${email.message_id}`,
        ];

        for (const endpoint of unipileEndpoints) {
          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);

            const uniRes = await fetch(endpoint, {
              headers: {
                'X-API-KEY': integration.api_key,
                Accept: 'application/json',
              },
              signal: controller.signal,
            });
            clearTimeout(timeoutId);

            if (uniRes.ok) {
              const data = await uniRes.json();
              if (data && (data.id || data.subject || data.body)) {
                unipileLive = data;
                break;
              }
            }
          } catch (fetchErr) {
            unipileNote = `Unipile fetch note: ${fetchErr.message}`;
          }
        }
      } catch (err) {
        unipileNote = err.message;
      }
    }

    return res.status(200).json({
      success: true,
      email,
      unipileLive,
      unipileNote,
      source: unipileLive ? 'unipile_live' : 'database',
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Simulate an inbound email arrival for testing the webhook pipeline
 */
export const simulateInboundEmail = async (req, res, next) => {
  try {
    const {
      from_name = 'Jane Doe',
      from_email = 'jane.doe@acmecorp.com',
      to_email = 'support@yourdomain.com',
      subject = 'Question regarding enterprise refund & SLA policies',
      body = 'Hi Team,\n\nI reviewed your published documentation and wanted to verify your cancellation policy and standard response SLAs for enterprise accounts.\n\nCould you also share your security protocols?\n\nThank you,\nJane Doe\nVP of Operations, Acme Corp',
    } = req.body || {};

    const db = getDb();

    const [integration] = await db
      .select()
      .from(email_integrations)
      .where(and(eq(email_integrations.user_id, req.user.id), eq(email_integrations.provider, 'unipile')))
      .limit(1);

    const mockMessageId = `msg_sim_${crypto.randomBytes(8).toString('hex')}`;
    const plainSnippet = body.replace(/<[^>]*>?/gm, '').slice(0, 180);

    const [saved] = await db
      .insert(inbound_emails)
      .values({
        user_id: req.user.id,
        account_id: integration?.account_id || 'acc_unipile_demo',
        message_id: mockMessageId,
        from_email,
        from_name,
        to_email,
        subject,
        snippet: plainSnippet,
        body,
        reply_status: 'received',
        raw_payload: {
          event: 'mail_received',
          simulated: true,
          id: mockMessageId,
          account_id: integration?.account_id || 'acc_unipile_demo',
          date: new Date().toISOString(),
          from: { name: from_name, email: from_email },
          to: [{ email: to_email }],
          subject,
          snippet: plainSnippet,
          body,
        },
      })
      .returning();

    return res.status(201).json({
      success: true,
      message: 'Simulated inbound webhook email created and saved to database.',
      email: saved,
    });
  } catch (err) {
    next(err);
  }
};

export default {
  getUnipileSettings,
  saveUnipileSettings,
  saveEmailPrompt,
  handleWebhook,
  getInboundEmails,
  getInboundEmailById,
  simulateInboundEmail,
};

