import { getDb } from '../db/drizzle.js';
import { activity_audit_logs } from '../models/auditLog.js';
import { connected_emails } from '../models/connectedEmail.js';
import { email_campaigns, campaign_email_logs } from '../models/campaign.js';
import { inbound_emails } from '../models/emailIntegration.js';
import { decryptKey } from '../utils/crypto.js';
import { sendUnipileEmail } from '../services/unipileService.js';
import { ensureAuditLogTable } from '../services/auditLogService.js';
import { handleWebhook } from './emailController.js';
import { handleCampaignWebhook } from './campaignController.js';
import { eq, and, desc, or, sql } from 'drizzle-orm';

/**
 * GET /api/companies/:companyId/audit-logs
 * Owner-only log viewer showing incoming Unipile webhooks, AI executions, and team member actions.
 */
export const getCompanyAuditLogs = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureAuditLogTable(db);

    const category = req.query.category ? String(req.query.category).trim() : 'all';
    const status = req.query.status ? String(req.query.status).trim() : 'all';
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));

    const conditions = [
      or(
        eq(activity_audit_logs.company_id, company.id),
        and(sql`${activity_audit_logs.company_id} IS NULL`, eq(activity_audit_logs.user_id, company.user_id))
      ),
    ];

    if (category && category !== 'all') {
      conditions.push(eq(activity_audit_logs.category, category));
    }
    if (status && status !== 'all') {
      conditions.push(eq(activity_audit_logs.status, status));
    }

    let logs = await db
      .select()
      .from(activity_audit_logs)
      .where(and(...conditions))
      .orderBy(desc(activity_audit_logs.created_at))
      .limit(limit);

    if (search) {
      logs = logs.filter(
        (l) =>
          (l.summary || '').toLowerCase().includes(search) ||
          (l.action || '').toLowerCase().includes(search) ||
          (l.actor_name || '').toLowerCase().includes(search) ||
          (l.actor_email || '').toLowerCase().includes(search) ||
          (l.error_message || '').toLowerCase().includes(search)
      );
    }

    return res.status(200).json({
      success: true,
      logs,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/audit-logs/:logId/retry
 * One-click retry for failed webhook deliveries, AI executions, or failed reply sends.
 */
export const retryCompanyAuditLog = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { logId } = req.params;
    await ensureAuditLogTable(db);

    const [log] = await db
      .select()
      .from(activity_audit_logs)
      .where(
        and(
          eq(activity_audit_logs.id, logId),
          or(
            eq(activity_audit_logs.company_id, company.id),
            and(sql`${activity_audit_logs.company_id} IS NULL`, eq(activity_audit_logs.user_id, company.user_id))
          )
        )
      )
      .limit(1);

    if (!log) {
      return res.status(404).json({ success: false, error: 'Audit log entry not found.' });
    }

    if (!log.payload) {
      return res.status(400).json({ success: false, error: 'No stored payload available to retry this event.' });
    }

    let retryOk = false;
    let retryMessage = '';
    let retryError = null;

    if (log.action === 'unipile_webhook') {
      const token = log.payload?._webhookToken || log.target_id || '';
      const rawBody = log.payload?.body || log.payload;
      let capturedStatus = 200;
      let capturedJson = null;

      const syntheticReq = {
        params: { token },
        query: { token },
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      };
      const syntheticRes = {
        status(code) {
          capturedStatus = code;
          return this;
        },
        json(data) {
          capturedJson = data;
          return this;
        },
      };

      await handleWebhook(syntheticReq, syntheticRes);
      retryOk = capturedStatus < 400 && capturedJson?.success !== false;
      retryMessage = capturedJson?.message || (retryOk ? 'Webhook reprocessed successfully.' : 'Webhook retry failed.');
      if (!retryOk) retryError = capturedJson?.error || capturedJson?.warning || 'Webhook retry failed.';
    } else if (log.action === 'campaign_webhook' || log.action === 'ai_campaign_reply') {
      const token = log.payload?._webhookToken || log.target_id || '';
      const rawBody = log.payload?.body || log.payload;
      let capturedStatus = 200;
      let capturedJson = null;

      const syntheticReq = {
        params: { token },
        query: { token },
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      };
      const syntheticRes = {
        status(code) {
          capturedStatus = code;
          return this;
        },
        json(data) {
          capturedJson = data;
          return this;
        },
      };

      await handleCampaignWebhook(syntheticReq, syntheticRes);
      retryOk = capturedStatus < 400 && capturedJson?.success !== false && capturedJson?.replyStatus !== 'failed';
      retryMessage = capturedJson?.message || 'Campaign webhook retried.';
      if (!retryOk) retryError = capturedJson?.error || capturedJson?.warning || 'Campaign webhook retry failed.';
    } else if (log.action === 'reply_sent') {
      const p = log.payload || {};
      let creds = null;

      if (p.accountId) {
        const [ce] = await db
          .select()
          .from(connected_emails)
          .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.unipile_account_id, p.accountId)))
          .limit(1);
        if (ce?.unipile_api_key_encrypted) {
          creds = {
            dsn: ce.unipile_dsn || 'https://api.unipile.com',
            apiKey: decryptKey(ce.unipile_api_key_encrypted),
            accountId: ce.unipile_account_id,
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
          error: 'No active Connected Email credentials available to retry sending this reply.',
        });
      }

      const sendResult = await sendUnipileEmail({
        dsn: creds.dsn,
        apiKey: creds.apiKey,
        accountId: creds.accountId,
        toEmail: p.toEmail,
        toName: p.toName || p.toEmail,
        cc: Array.isArray(p.cc) ? p.cc : [],
        subject: p.subject || 'Re: Your Email',
        text: p.text || '',
        replyToMessageId: p.replyToMessageId || undefined,
      });

      retryOk = sendResult.ok;
      if (retryOk) {
        retryMessage = `Reply resent to ${p.toEmail}.`;
        if (p.mailId && p.source === 'campaign') {
          await db
            .update(campaign_email_logs)
            .set({ reply_status: 'replied', ai_generated_reply: p.text, inbox_state: 'resolved' })
            .where(eq(campaign_email_logs.id, p.mailId));
        } else if (p.mailId) {
          await db
            .update(inbound_emails)
            .set({ reply_status: 'replied', reply_text: p.text, inbox_state: 'resolved' })
            .where(eq(inbound_emails.id, p.mailId));
        }
      } else {
        retryError = `Unipile HTTP ${sendResult.status}: ${JSON.stringify(sendResult.errorData || {})}`;
      }
    } else {
      return res.status(400).json({
        success: false,
        error: `Action "${log.action}" is not retryable.`,
      });
    }

    const [updatedLog] = await db
      .update(activity_audit_logs)
      .set({
        status: retryOk ? 'success' : 'failed',
        error_message: retryOk ? null : retryError,
        retryable: !retryOk,
        retry_count: (log.retry_count || 0) + 1,
        last_retried_at: new Date(),
      })
      .where(eq(activity_audit_logs.id, log.id))
      .returning();

    return res.status(retryOk ? 200 : 502).json({
      success: retryOk,
      message: retryMessage || (retryOk ? 'Retry succeeded.' : 'Retry failed.'),
      error: retryOk ? undefined : retryError,
      log: updatedLog,
    });
  } catch (err) {
    next(err);
  }
};

export default {
  getCompanyAuditLogs,
  retryCompanyAuditLog,
};
