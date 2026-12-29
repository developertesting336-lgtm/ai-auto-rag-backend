import { getDb } from '../db/drizzle.js';
import { workflow_rules } from '../models/workflowRule.js';
import {
  ensureWorkflowRulesTable,
  doesRuleMatchEmail,
  runSlaRulesForCompany,
} from '../services/workflowRuleEngine.js';
import { logActivityAudit } from '../services/auditLogService.js';
import { eq, and, asc } from 'drizzle-orm';

const VALID_TRIGGERS = ['email_received', 'sla_at_risk', 'sla_breached'];

/**
 * GET /api/companies/:companyId/rules
 */
export const getWorkflowRules = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureWorkflowRulesTable(db);

    const rules = await db
      .select()
      .from(workflow_rules)
      .where(eq(workflow_rules.company_id, company.id))
      .orderBy(asc(workflow_rules.priority), asc(workflow_rules.created_at));

    return res.status(200).json({
      success: true,
      rules,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/rules
 */
export const createWorkflowRule = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureWorkflowRulesTable(db);

    const {
      name,
      description,
      trigger_type = 'email_received',
      match_mode = 'all',
      conditions = [],
      actions = [],
      is_active = true,
      priority = 100,
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Rule name is required.' });
    }
    if (!VALID_TRIGGERS.includes(trigger_type)) {
      return res.status(400).json({ success: false, error: 'Invalid trigger_type.' });
    }
    if (!Array.isArray(actions) || actions.length === 0) {
      return res.status(400).json({ success: false, error: 'Add at least one THEN action.' });
    }

    const [created] = await db
      .insert(workflow_rules)
      .values({
        company_id: company.id,
        created_by: req.user.id,
        name: String(name).trim().slice(0, 160),
        description: description ? String(description).trim() : null,
        trigger_type,
        match_mode: match_mode === 'any' ? 'any' : 'all',
        conditions: Array.isArray(conditions) ? conditions : [],
        actions,
        is_active: Boolean(is_active),
        priority: Number.isFinite(Number(priority)) ? Number(priority) : 100,
      })
      .returning();

    await logActivityAudit({
      companyId: company.id,
      userId: company.user_id,
      category: 'team_action',
      action: 'workflow_rule_created',
      status: 'success',
      actorName: req.user.name || req.user.email,
      actorEmail: req.user.email,
      actorRole: req.companyRole,
      targetId: created.id,
      summary: `${req.user.name || req.user.email} created workflow rule "${created.name}"`,
    });

    return res.status(201).json({
      success: true,
      rule: created,
      message: `Rule "${created.name}" created.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/rules/:ruleId
 */
export const updateWorkflowRule = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { ruleId } = req.params;
    await ensureWorkflowRulesTable(db);

    const [existing] = await db
      .select()
      .from(workflow_rules)
      .where(and(eq(workflow_rules.id, ruleId), eq(workflow_rules.company_id, company.id)))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Workflow rule not found.' });
    }

    const {
      name,
      description,
      trigger_type,
      match_mode,
      conditions,
      actions,
      is_active,
      priority,
    } = req.body;

    const [updated] = await db
      .update(workflow_rules)
      .set({
        name: name !== undefined ? String(name).trim().slice(0, 160) : existing.name,
        description:
          description !== undefined
            ? description
              ? String(description).trim()
              : null
            : existing.description,
        trigger_type:
          trigger_type !== undefined && VALID_TRIGGERS.includes(trigger_type)
            ? trigger_type
            : existing.trigger_type,
        match_mode:
          match_mode !== undefined ? (match_mode === 'any' ? 'any' : 'all') : existing.match_mode,
        conditions: Array.isArray(conditions) ? conditions : existing.conditions,
        actions: Array.isArray(actions) ? actions : existing.actions,
        is_active: is_active !== undefined ? Boolean(is_active) : existing.is_active,
        priority: priority !== undefined ? Number(priority) : existing.priority,
        updated_at: new Date(),
      })
      .where(and(eq(workflow_rules.id, ruleId), eq(workflow_rules.company_id, company.id)))
      .returning();

    return res.status(200).json({
      success: true,
      rule: updated,
      message: `Rule "${updated.name}" updated.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/rules/:ruleId
 */
export const deleteWorkflowRule = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { ruleId } = req.params;
    await ensureWorkflowRulesTable(db);

    const [deleted] = await db
      .delete(workflow_rules)
      .where(and(eq(workflow_rules.id, ruleId), eq(workflow_rules.company_id, company.id)))
      .returning({ id: workflow_rules.id, name: workflow_rules.name });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Workflow rule not found.' });
    }

    return res.status(200).json({
      success: true,
      message: `Rule "${deleted.name}" deleted.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/rules/run-sla
 * On-demand SLA escalation check for owners.
 */
export const runSlaWorkflowRules = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const result = await runSlaRulesForCompany({
      db,
      companyId: company.id,
      ownerUserId: company.user_id,
    });
    return res.status(200).json({
      success: true,
      ...result,
      message: `Checked ${result.checked} open thread(s); escalated ${result.escalated}.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/rules/test
 * Dry-run simulator: test a sample email against all active rules without mutating DB.
 */
export const testWorkflowRules = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    await ensureWorkflowRulesTable(db);

    const { from_email = '', subject = '', body = '', assigned_to = null, trigger_type = 'email_received' } = req.body;
    const sampleMail = { from_email, subject, body, snippet: body, assigned_to };

    const rules = await db
      .select()
      .from(workflow_rules)
      .where(
        and(
          eq(workflow_rules.company_id, company.id),
          eq(workflow_rules.trigger_type, trigger_type),
          eq(workflow_rules.is_active, true)
        )
      )
      .orderBy(asc(workflow_rules.priority), asc(workflow_rules.created_at));

    const matched = rules
      .filter((r) => doesRuleMatchEmail(r, sampleMail))
      .map((r) => ({
        id: r.id,
        name: r.name,
        trigger_type: r.trigger_type,
        actions: r.actions,
      }));

    return res.status(200).json({
      success: true,
      matchedCount: matched.length,
      matchedRules: matched,
    });
  } catch (err) {
    next(err);
  }
};
