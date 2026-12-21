import { getDb } from '../db/drizzle.js';
import { reply_templates } from '../models/replyTemplate.js';
import { company_users, teams } from '../models/team.js';
import { inbound_emails } from '../models/emailIntegration.js';
import { campaign_email_logs, email_campaigns } from '../models/campaign.js';
import { broadcastCompanyEvent } from '../services/realtimeInboxService.js';
import { logActivityAudit } from '../services/auditLogService.js';
import { eq, and, or, desc, isNull, sql } from 'drizzle-orm';

let tableEnsured = false;

export const ensureReplyTemplatesTable = async (db) => {
  if (tableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS reply_templates (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      created_by UUID,
      title VARCHAR(120) NOT NULL,
      shortcut VARCHAR(60),
      body TEXT NOT NULL,
      is_macro BOOLEAN NOT NULL DEFAULT FALSE,
      macro_tag VARCHAR(100),
      macro_assign_to UUID,
      macro_resolve BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_reply_templates_company_id ON reply_templates(company_id);`
  );
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_reply_templates_is_macro ON reply_templates(is_macro);`
  );
  tableEnsured = true;
};

/**
 * Replaces dynamic placeholders like {{customer_name}} or {{company_name}} with live values.
 */
const renderTemplatePlaceholders = (text, vars) => {
  if (!text) return '';
  return String(text).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    const normalized = String(key).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(vars, normalized)) {
      return vars[normalized] ?? '';
    }
    return match;
  });
};

/**
 * GET /api/companies/:companyId/templates
 * Returns all quick-reply templates and one-click macros for the company.
 */
export const getReplyTemplates = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureReplyTemplatesTable(db);

    const rows = await db
      .select()
      .from(reply_templates)
      .where(eq(reply_templates.company_id, company.id))
      .orderBy(desc(reply_templates.is_macro), desc(reply_templates.updated_at));

    const members = await db
      .select({
        id: company_users.id,
        name: company_users.name,
        email: company_users.email,
      })
      .from(company_users)
      .where(eq(company_users.company_id, company.id));

    const memberMap = new Map(
      members.map((m) => [m.id, m.name || m.email?.split('@')[0] || m.email])
    );

    const templates = rows.map((t) => ({
      ...t,
      macro_assign_to_name: t.macro_assign_to ? memberMap.get(t.macro_assign_to) || null : null,
    }));

    return res.status(200).json({
      success: true,
      templates,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/templates
 * Owner/Admin creates a quick-reply template or one-click macro.
 */
export const createReplyTemplate = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureReplyTemplatesTable(db);

    const {
      title,
      shortcut,
      body,
      is_macro = false,
      macro_tag,
      macro_assign_to,
      macro_resolve = false,
    } = req.body;

    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, error: 'Template title is required.' });
    }
    if (!body || !String(body).trim()) {
      return res.status(400).json({ success: false, error: 'Template reply body is required.' });
    }

    let assignToId = null;
    let assignToName = null;
    if (is_macro && macro_assign_to) {
      const [member] = await db
        .select({ id: company_users.id, name: company_users.name, email: company_users.email })
        .from(company_users)
        .where(
          and(
            eq(company_users.id, macro_assign_to),
            eq(company_users.company_id, company.id)
          )
        )
        .limit(1);
      if (!member) {
        return res.status(400).json({
          success: false,
          error: 'Assigned team member not found in this company.',
        });
      }
      assignToId = member.id;
      assignToName = member.name || member.email?.split('@')[0] || member.email;
    }

    const cleanShortcut = shortcut ? String(shortcut).trim().slice(0, 60) : null;

    const [created] = await db
      .insert(reply_templates)
      .values({
        company_id: company.id,
        created_by: req.user.id,
        title: String(title).trim().slice(0, 120),
        shortcut: cleanShortcut,
        body: String(body).trim(),
        is_macro: Boolean(is_macro),
        macro_tag: is_macro && macro_tag ? String(macro_tag).trim().slice(0, 100) : null,
        macro_assign_to: assignToId,
        macro_resolve: Boolean(is_macro && macro_resolve),
      })
      .returning();

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: created.is_macro ? 'macro_created' : 'template_created',
      status: 'success',
      actorName: req.user.name || req.user.email,
      actorEmail: req.user.email,
      actorRole: req.companyRole,
      targetId: created.id,
      summary: `${req.user.name || req.user.email} created ${created.is_macro ? 'macro' : 'quick-reply template'} "${created.title}"`,
    });

    return res.status(201).json({
      success: true,
      template: {
        ...created,
        macro_assign_to_name: assignToName,
      },
      message: `${created.is_macro ? 'Macro' : 'Template'} created.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/templates/:templateId
 * Owner/Admin updates a quick-reply template or macro.
 */
export const updateReplyTemplate = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { templateId } = req.params;
    await ensureReplyTemplatesTable(db);

    const {
      title,
      shortcut,
      body,
      is_macro,
      macro_tag,
      macro_assign_to,
      macro_resolve,
    } = req.body;

    const [existing] = await db
      .select()
      .from(reply_templates)
      .where(
        and(
          eq(reply_templates.id, templateId),
          eq(reply_templates.company_id, company.id)
        )
      )
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Template not found.' });
    }

    const nextIsMacro = is_macro !== undefined ? Boolean(is_macro) : existing.is_macro;

    let assignToId = existing.macro_assign_to;
    let assignToName = null;
    if (!nextIsMacro) {
      assignToId = null;
    } else if (macro_assign_to !== undefined) {
      if (!macro_assign_to) {
        assignToId = null;
      } else {
        const [member] = await db
          .select({ id: company_users.id, name: company_users.name, email: company_users.email })
          .from(company_users)
          .where(
            and(
              eq(company_users.id, macro_assign_to),
              eq(company_users.company_id, company.id)
            )
          )
          .limit(1);
        if (!member) {
          return res.status(400).json({
            success: false,
            error: 'Assigned team member not found in this company.',
          });
        }
        assignToId = member.id;
        assignToName = member.name || member.email?.split('@')[0] || member.email;
      }
    } else if (assignToId) {
      const [member] = await db
        .select({ name: company_users.name, email: company_users.email })
        .from(company_users)
        .where(eq(company_users.id, assignToId))
        .limit(1);
      if (member) {
        assignToName = member.name || member.email?.split('@')[0] || member.email;
      }
    }

    const [updated] = await db
      .update(reply_templates)
      .set({
        title: title !== undefined ? String(title).trim().slice(0, 120) : existing.title,
        shortcut:
          shortcut !== undefined
            ? shortcut
              ? String(shortcut).trim().slice(0, 60)
              : null
            : existing.shortcut,
        body: body !== undefined ? String(body).trim() : existing.body,
        is_macro: nextIsMacro,
        macro_tag: nextIsMacro
          ? macro_tag !== undefined
            ? macro_tag
              ? String(macro_tag).trim().slice(0, 100)
              : null
            : existing.macro_tag
          : null,
        macro_assign_to: assignToId,
        macro_resolve: nextIsMacro
          ? macro_resolve !== undefined
            ? Boolean(macro_resolve)
            : existing.macro_resolve
          : false,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(reply_templates.id, templateId),
          eq(reply_templates.company_id, company.id)
        )
      )
      .returning();

    return res.status(200).json({
      success: true,
      template: {
        ...updated,
        macro_assign_to_name: assignToName,
      },
      message: `${updated.is_macro ? 'Macro' : 'Template'} updated.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/templates/:templateId
 * Owner/Admin deletes a quick-reply template or macro.
 */
export const deleteReplyTemplate = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { templateId } = req.params;
    await ensureReplyTemplatesTable(db);

    const [deleted] = await db
      .delete(reply_templates)
      .where(
        and(
          eq(reply_templates.id, templateId),
          eq(reply_templates.company_id, company.id)
        )
      )
      .returning({ id: reply_templates.id, title: reply_templates.title, is_macro: reply_templates.is_macro });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Template not found.' });
    }

    return res.status(200).json({
      success: true,
      message: `${deleted.is_macro ? 'Macro' : 'Template'} "${deleted.title}" deleted.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/emails/:mailId/apply-macro
 * Executes a one-click macro on an email:
 * 1. Renders reply body with dynamic placeholders ({{customer_name}}, {{company_name}}, etc.)
 * 2. Applies tag (if configured)
 * 3. Assigns team member (if configured)
 * 4. Marks conversation as Resolved (if configured)
 * All database updates happen atomically and broadcast via SSE.
 */
export const applyEmailMacro = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { mailId } = req.params;
    const { template_id } = req.body;
    await ensureReplyTemplatesTable(db);

    if (!template_id) {
      return res.status(400).json({ success: false, error: 'template_id is required.' });
    }

    const [tpl] = await db
      .select()
      .from(reply_templates)
      .where(
        and(
          eq(reply_templates.id, template_id),
          eq(reply_templates.company_id, company.id)
        )
      )
      .limit(1);

    if (!tpl) {
      return res.status(404).json({ success: false, error: 'Template or macro not found.' });
    }

    // Locate the target email (campaign_email_logs first, then inbound_emails)
    let mailSource = null;
    let mailRecord = null;

    const [campRow] = await db
      .select({
        log: campaign_email_logs,
        teamId: email_campaigns.team_id,
      })
      .from(campaign_email_logs)
      .innerJoin(email_campaigns, eq(campaign_email_logs.campaign_id, email_campaigns.id))
      .where(
        and(
          eq(campaign_email_logs.id, mailId),
          or(
            eq(email_campaigns.company_id, company.id),
            eq(email_campaigns.user_id, company.user_id)
          )
        )
      )
      .limit(1);

    if (campRow) {
      mailSource = 'campaign';
      mailRecord = { ...campRow.log, team_id: campRow.teamId || null };
    } else {
      const [inboundRow] = await db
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
      if (inboundRow) {
        mailSource = 'inbound';
        mailRecord = inboundRow;
      }
    }

    if (!mailRecord) {
      return res.status(404).json({ success: false, error: 'Email not found.' });
    }

    // Resolve team name if available
    let teamName = '';
    if (mailRecord.team_id) {
      const [t] = await db
        .select({ name: teams.name })
        .from(teams)
        .where(eq(teams.id, mailRecord.team_id))
        .limit(1);
      if (t) teamName = t.name;
    }

    const customerEmail = mailRecord.from_email || '';
    const customerName =
      mailRecord.from_name ||
      (customerEmail ? customerEmail.split('@')[0].replace(/[._-]+/g, ' ') : 'there');

    const renderedBody = renderTemplatePlaceholders(tpl.body, {
      customer_name: customerName,
      customer_email: customerEmail,
      company_name: company.name || '',
      agent_name: req.user.name || req.user.email?.split('@')[0] || 'Support Team',
      subject: mailRecord.subject || '',
      team_name: teamName,
    });

    const updates = {};
    let assigneeInfo = { name: null, email: null };

    if (tpl.is_macro) {
      if (tpl.macro_tag) {
        updates.tag = tpl.macro_tag;
      }
      if (tpl.macro_assign_to) {
        const [member] = await db
          .select({ id: company_users.id, name: company_users.name, email: company_users.email })
          .from(company_users)
          .where(
            and(
              eq(company_users.id, tpl.macro_assign_to),
              eq(company_users.company_id, company.id)
            )
          )
          .limit(1);
        if (member) {
          updates.assigned_to = member.id;
          assigneeInfo = {
            name: member.name || member.email?.split('@')[0] || member.email,
            email: member.email,
          };
        }
      }
      if (tpl.macro_resolve) {
        updates.inbox_state = 'resolved';
      }
    }

    let payloadOut = {
      id: mailId,
      rendered_body: renderedBody,
      template_title: tpl.title,
      is_macro: tpl.is_macro,
      applied_tag: updates.tag || null,
      assigned_to: updates.assigned_to !== undefined ? updates.assigned_to : mailRecord.assigned_to || null,
      assigned_to_name: assigneeInfo.name,
      assigned_to_email: assigneeInfo.email,
      inbox_state: updates.inbox_state || mailRecord.inbox_state || 'open',
    };

    if (Object.keys(updates).length > 0) {
      if (mailSource === 'campaign') {
        await db
          .update(campaign_email_logs)
          .set(updates)
          .where(eq(campaign_email_logs.id, mailId));
      } else {
        await db
          .update(inbound_emails)
          .set(updates)
          .where(eq(inbound_emails.id, mailId));
      }

      if (payloadOut.assigned_to && !payloadOut.assigned_to_email) {
        const [m] = await db
          .select({ name: company_users.name, email: company_users.email })
          .from(company_users)
          .where(eq(company_users.id, payloadOut.assigned_to))
          .limit(1);
        if (m) {
          payloadOut.assigned_to_name = m.name || m.email?.split('@')[0] || m.email;
          payloadOut.assigned_to_email = m.email;
        }
      }

      broadcastCompanyEvent(company.id, 'email_updated', {
        id: mailId,
        tag: updates.tag !== undefined ? updates.tag : mailRecord.tag || null,
        assigned_to: payloadOut.assigned_to,
        assigned_to_name: payloadOut.assigned_to_name,
        assigned_to_email: payloadOut.assigned_to_email,
        inbox_state: payloadOut.inbox_state,
      });

      await logActivityAudit({
        companyId: company.id,
        userId: company.user_id,
        category: 'team_action',
        action: 'macro_applied',
        status: 'success',
        actorName: req.user.name || req.user.email,
        actorEmail: req.user.email,
        actorRole: req.companyRole,
        targetId: mailId,
        summary: `${req.user.name || req.user.email} applied macro "${tpl.title}"`,
        payload: {
          template_id: tpl.id,
          template_title: tpl.title,
          tag: updates.tag || null,
          assigned_to: payloadOut.assigned_to,
          inbox_state: payloadOut.inbox_state,
        },
      });
    }

    return res.status(200).json({
      success: true,
      ...payloadOut,
      tag: updates.tag !== undefined ? updates.tag : mailRecord.tag || null,
      message: tpl.is_macro
        ? `Macro "${tpl.title}" applied.`
        : `Template "${tpl.title}" inserted.`,
    });
  } catch (err) {
    next(err);
  }
};
