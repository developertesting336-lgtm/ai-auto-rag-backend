import { workflow_rules } from '../models/workflowRule.js';
import { inbound_emails } from '../models/emailIntegration.js';
import { teams, company_users } from '../models/team.js';
import { broadcastCompanyEvent } from './realtimeInboxService.js';
import { logActivityAudit } from './auditLogService.js';
import { eq, and, asc, or, ne, isNull, sql } from 'drizzle-orm';

let tableEnsured = false;

export const ensureWorkflowRulesTable = async (db) => {
  if (tableEnsured) return;
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS workflow_rules (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      created_by UUID,
      name VARCHAR(160) NOT NULL,
      description TEXT,
      trigger_type VARCHAR(40) NOT NULL DEFAULT 'email_received',
      match_mode VARCHAR(10) NOT NULL DEFAULT 'all',
      conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
      actions JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      priority INTEGER NOT NULL DEFAULT 100,
      executions_count INTEGER NOT NULL DEFAULT 0,
      last_triggered_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_workflow_rules_company_id ON workflow_rules(company_id);`
  );
  await db.execute(
    sql`CREATE INDEX IF NOT EXISTS idx_workflow_rules_trigger ON workflow_rules(trigger_type, is_active);`
  );
  tableEnsured = true;
};

const getFieldValue = (field, mail) => {
  const fromEmail = String(mail.from_email || '').toLowerCase().trim();
  const domain = fromEmail.includes('@') ? fromEmail.split('@')[1] : '';
  const subject = String(mail.subject || '').toLowerCase();
  const body = String(mail.body || mail.snippet || '').toLowerCase();

  switch (field) {
    case 'subject':
      return subject;
    case 'body':
      return body;
    case 'subject_or_body':
      return `${subject} ${body}`.trim();
    case 'from_email':
      return fromEmail;
    case 'sender_domain':
      return domain;
    case 'to_email':
      return String(mail.to_email || '').toLowerCase().trim();
    case 'tag':
      return String(mail.tag || '').toLowerCase().trim();
    case 'assigned_status':
      return mail.assigned_to ? 'assigned' : 'unassigned';
    default:
      return '';
  }
};

/**
 * Evaluates a single condition against an email record.
 * Comma-separated values are supported (e.g. "refund, invoice" matches if ANY value matches).
 */
export const evaluateCondition = (cond, mail) => {
  if (!cond || !cond.field) return false;
  const field = String(cond.field).trim();
  const operator = String(cond.operator || 'contains').trim();
  const rawVal = String(cond.value || '').toLowerCase().trim();

  if (operator === 'is_unassigned' || (field === 'assigned_status' && operator === 'equals' && rawVal === 'unassigned')) {
    return !mail.assigned_to;
  }

  const hay = getFieldValue(field, mail);
  const terms = rawVal
    .split(',')
    .map((t) => t.trim().replace(/^@/, ''))
    .filter(Boolean);

  if (terms.length === 0) return false;

  switch (operator) {
    case 'contains':
      return terms.some((t) => hay.includes(t));
    case 'not_contains':
      return terms.every((t) => !hay.includes(t));
    case 'equals':
      return terms.some((t) => hay === t);
    case 'ends_with':
      return terms.some((t) => hay.endsWith(t));
    case 'starts_with':
      return terms.some((t) => hay.startsWith(t));
    default:
      return false;
  }
};

export const doesRuleMatchEmail = (rule, mail) => {
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  if (conditions.length === 0) return true;
  if (rule.match_mode === 'any') {
    return conditions.some((c) => evaluateCondition(c, mail));
  }
  return conditions.every((c) => evaluateCondition(c, mail));
};

/**
 * Evaluates all active rules for a company on a newly received email (or dry-run test).
 * Applies matching actions directly to inbound_emails and broadcasts SSE updates.
 */
export const evaluateAndApplyRulesForEmail = async ({
  db,
  companyId,
  ownerUserId,
  mail,
  triggerType = 'email_received',
}) => {
  if (!companyId || !mail) return { matchedRules: [], updates: {} };
  await ensureWorkflowRulesTable(db);

  const rules = await db
    .select()
    .from(workflow_rules)
    .where(
      and(
        eq(workflow_rules.company_id, companyId),
        eq(workflow_rules.trigger_type, triggerType),
        eq(workflow_rules.is_active, true)
      )
    )
    .orderBy(asc(workflow_rules.priority), asc(workflow_rules.created_at));

  if (rules.length === 0) return { matchedRules: [], updates: {} };

  const updates = {};
  const matchedRules = [];
  let assigneeInfo = { name: null, email: null };
  let workingMail = { ...mail };

  for (const rule of rules) {
    if (!doesRuleMatchEmail(rule, workingMail)) continue;
    matchedRules.push(rule);

    const actions = Array.isArray(rule.actions) ? rule.actions : [];
    for (const action of actions) {
      if (!action || !action.type) continue;
      const val = action.value !== undefined && action.value !== null ? String(action.value).trim() : '';

      if (action.type === 'route_team' && val) {
        const [team] = await db
          .select({ id: teams.id, name: teams.name })
          .from(teams)
          .where(and(eq(teams.id, val), eq(teams.company_id, companyId)))
          .limit(1);
        if (team) {
          updates.team_id = team.id;
          workingMail.team_id = team.id;
        }
      } else if (action.type === 'assign_member' && val) {
        const [member] = await db
          .select({ id: company_users.id, name: company_users.name, email: company_users.email })
          .from(company_users)
          .where(and(eq(company_users.id, val), eq(company_users.company_id, companyId)))
          .limit(1);
        if (member) {
          updates.assigned_to = member.id;
          workingMail.assigned_to = member.id;
          assigneeInfo = {
            name: member.name || member.email?.split('@')[0] || member.email,
            email: member.email,
          };
        }
      } else if (action.type === 'apply_tag' && val) {
        updates.tag = val.slice(0, 100);
        workingMail.tag = updates.tag;
      } else if (action.type === 'set_state' && ['open', 'waiting', 'resolved'].includes(val.toLowerCase())) {
        updates.inbox_state = val.toLowerCase();
        workingMail.inbox_state = updates.inbox_state;
      }
    }

    // Increment execution stats
    await db
      .update(workflow_rules)
      .set({
        executions_count: sql`${workflow_rules.executions_count} + 1`,
        last_triggered_at: new Date(),
      })
      .where(eq(workflow_rules.id, rule.id));

    await logActivityAudit({
      companyId,
      userId: ownerUserId,
      category: 'team_action',
      action: 'workflow_rule_executed',
      status: 'success',
      actorName: 'Automation Rule',
      actorRole: 'system',
      targetId: mail.id || null,
      summary: `Rule "${rule.name}" triggered on "${mail.subject || 'email'}" (${triggerType})`,
      payload: {
        rule_id: rule.id,
        rule_name: rule.name,
        trigger_type: triggerType,
        actions_applied: rule.actions,
      },
    });
  }

  if (matchedRules.length > 0 && Object.keys(updates).length > 0 && mail.id) {
    await db
      .update(inbound_emails)
      .set(updates)
      .where(eq(inbound_emails.id, mail.id));

    broadcastCompanyEvent(companyId, 'email_updated', {
      id: mail.id,
      ...(updates.team_id !== undefined ? { team_id: updates.team_id } : {}),
      ...(updates.tag !== undefined ? { tag: updates.tag } : {}),
      ...(updates.assigned_to !== undefined
        ? {
            assigned_to: updates.assigned_to,
            assigned_to_name: assigneeInfo.name,
            assigned_to_email: assigneeInfo.email,
          }
        : {}),
      ...(updates.inbox_state !== undefined ? { inbox_state: updates.inbox_state } : {}),
    });
  }

  return { matchedRules, updates };
};

/**
 * Evaluates active SLA escalation rules (`sla_at_risk` / `sla_breached`) across open unassigned threads.
 */
export const runSlaRulesForCompany = async ({ db, companyId, ownerUserId }) => {
  await ensureWorkflowRulesTable(db);

  const slaRules = await db
    .select()
    .from(workflow_rules)
    .where(
      and(
        eq(workflow_rules.company_id, companyId),
        or(
          eq(workflow_rules.trigger_type, 'sla_at_risk'),
          eq(workflow_rules.trigger_type, 'sla_breached')
        ),
        eq(workflow_rules.is_active, true)
      )
    );

  if (slaRules.length === 0) {
    return { checked: 0, escalated: 0 };
  }

  const companyTeams = await db
    .select({ id: teams.id, reply_goal_minutes: teams.reply_goal_minutes })
    .from(teams)
    .where(eq(teams.company_id, companyId));
  const teamGoalMap = new Map(companyTeams.map((t) => [t.id, t.reply_goal_minutes]));

  const openEmails = await db
    .select()
    .from(inbound_emails)
    .where(
      and(
        eq(inbound_emails.company_id, companyId),
        ne(inbound_emails.reply_status, 'replied'),
        or(isNull(inbound_emails.inbox_state), ne(inbound_emails.inbox_state, 'resolved'))
      )
    )
    .limit(200);

  let escalated = 0;
  const now = Date.now();

  for (const mail of openEmails) {
    const goalMinutes = mail.team_id ? teamGoalMap.get(mail.team_id) : null;
    if (!goalMinutes || goalMinutes <= 0) continue;

    const elapsedMinutes = Math.floor((now - new Date(mail.created_at).getTime()) / 60000);
    const isBreached = elapsedMinutes >= goalMinutes;
    const isAtRisk = !isBreached && elapsedMinutes >= goalMinutes * (2 / 3);

    if (isBreached) {
      const { matchedRules } = await evaluateAndApplyRulesForEmail({
        db,
        companyId,
        ownerUserId,
        mail,
        triggerType: 'sla_breached',
      });
      if (matchedRules.length > 0) escalated++;
    } else if (isAtRisk) {
      const { matchedRules } = await evaluateAndApplyRulesForEmail({
        db,
        companyId,
        ownerUserId,
        mail,
        triggerType: 'sla_at_risk',
      });
      if (matchedRules.length > 0) escalated++;
    }
  }

  return { checked: openEmails.length, escalated };
};

let slaInterval = null;
let slaSweepRunning = false;

/**
 * Starts a lightweight background scheduler that evaluates SLA escalation rules every 5 minutes
 * for every company that has active `sla_at_risk` or `sla_breached` workflow rules.
 */
export const startSlaRuleScheduler = (db) => {
  if (slaInterval) return;
  const runSweep = async () => {
    if (slaSweepRunning) return;
    slaSweepRunning = true;
    try {
      await ensureWorkflowRulesTable(db);
      const activeCompanies = await db
        .select({ company_id: workflow_rules.company_id })
        .from(workflow_rules)
        .where(
          and(
            eq(workflow_rules.is_active, true),
            or(
              eq(workflow_rules.trigger_type, 'sla_at_risk'),
              eq(workflow_rules.trigger_type, 'sla_breached')
            )
          )
        );
      const uniqueCompanyIds = [...new Set(activeCompanies.map((r) => r.company_id))];
      for (const companyId of uniqueCompanyIds) {
        try {
          await runSlaRulesForCompany({ db, companyId, ownerUserId: null });
        } catch (err) {
          console.warn(`[SLA Scheduler] Error for company ${companyId}:`, err.message);
        }
      }
    } catch (err) {
      console.warn('[SLA Scheduler] Sweep error:', err.message);
    } finally {
      slaSweepRunning = false;
    }
  };
  slaInterval = setInterval(runSweep, 5 * 60 * 1000);
  console.log('⏱ [SLA Scheduler] Background SLA escalation sweep active (every 5 min).');
};
