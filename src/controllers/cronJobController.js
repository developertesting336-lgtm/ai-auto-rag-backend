import { getDb } from '../db/drizzle.js';
import { cron_jobs, cron_job_logs } from '../models/cronJob.js';
import { ai_models } from '../models/aiModel.js';
import { eq, and, desc } from 'drizzle-orm';
import {
  isValidCronExpression,
  computeNextRunAt,
  executeCronJob,
} from '../services/cronSchedulerService.js';

const VALID_SCHEDULE_TYPES = ['cron', 'interval', 'once'];
const VALID_ACTION_TYPES = ['email_report', 'email_message', 'user_notification'];
const VALID_TARGET_TYPES = ['owner', 'member', 'custom_email'];
const VALID_DATA_SCOPES = ['all', 'inbox', 'campaigns', 'teams', 'none'];

/**
 * GET /api/companies/:companyId/cron-jobs
 */
export const getCronJobs = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;

    const jobs = await db
      .select({
        id: cron_jobs.id,
        company_id: cron_jobs.company_id,
        user_id: cron_jobs.user_id,
        name: cron_jobs.name,
        description: cron_jobs.description,
        schedule_type: cron_jobs.schedule_type,
        cron_expression: cron_jobs.cron_expression,
        interval_minutes: cron_jobs.interval_minutes,
        run_at: cron_jobs.run_at,
        timezone: cron_jobs.timezone,
        action_type: cron_jobs.action_type,
        target_type: cron_jobs.target_type,
        target_user_id: cron_jobs.target_user_id,
        target_email: cron_jobs.target_email,
        target_name: cron_jobs.target_name,
        connected_email_id: cron_jobs.connected_email_id,
        subject: cron_jobs.subject,
        message_template: cron_jobs.message_template,
        data_scope: cron_jobs.data_scope,
        ai_enabled: cron_jobs.ai_enabled,
        ai_model_id: cron_jobs.ai_model_id,
        ai_model_name: ai_models.name,
        ai_provider: ai_models.provider,
        ai_prompt: cron_jobs.ai_prompt,
        status: cron_jobs.status,
        last_run_at: cron_jobs.last_run_at,
        next_run_at: cron_jobs.next_run_at,
        last_status: cron_jobs.last_status,
        last_error: cron_jobs.last_error,
        run_count: cron_jobs.run_count,
        created_at: cron_jobs.created_at,
        updated_at: cron_jobs.updated_at,
      })
      .from(cron_jobs)
      .leftJoin(ai_models, eq(cron_jobs.ai_model_id, ai_models.id))
      .where(eq(cron_jobs.company_id, company.id))
      .orderBy(desc(cron_jobs.created_at));

    return res.status(200).json({
      success: true,
      jobs,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/cron-jobs
 */
export const createCronJob = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const {
      name,
      description,
      schedule_type = 'cron',
      cron_expression = '0 9 * * *',
      interval_minutes,
      run_at,
      timezone = 'UTC',
      action_type = 'email_report',
      target_type = 'owner',
      target_user_id,
      target_email,
      target_name,
      connected_email_id,
      subject,
      message_template,
      data_scope = 'all',
      ai_enabled = true,
      ai_model_id,
      ai_prompt,
      status = 'active',
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Cron job name is required.' });
    }

    if (!VALID_SCHEDULE_TYPES.includes(schedule_type)) {
      return res.status(400).json({ success: false, error: 'Invalid schedule_type.' });
    }
    if (!VALID_ACTION_TYPES.includes(action_type)) {
      return res.status(400).json({ success: false, error: 'Invalid action_type.' });
    }
    if (!VALID_TARGET_TYPES.includes(target_type)) {
      return res.status(400).json({ success: false, error: 'Invalid target_type.' });
    }
    if (!VALID_DATA_SCOPES.includes(data_scope)) {
      return res.status(400).json({ success: false, error: 'Invalid data_scope.' });
    }

    if (schedule_type === 'cron' && !isValidCronExpression(cron_expression)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid 5-field cron expression (e.g. "0 9 * * *" for daily at 09:00 UTC).',
      });
    }

    if (schedule_type === 'interval' && (!interval_minutes || Number(interval_minutes) < 1)) {
      return res.status(400).json({
        success: false,
        error: 'Interval minutes must be at least 1.',
      });
    }

    if (schedule_type === 'once' && (!run_at || Number.isNaN(new Date(run_at).getTime()))) {
      return res.status(400).json({
        success: false,
        error: 'A valid future date/time (run_at) is required for one-time schedules.',
      });
    }

    if (target_type === 'custom_email' && (!target_email || !String(target_email).trim())) {
      return res.status(400).json({
        success: false,
        error: 'Target email is required when recipient type is Custom Email.',
      });
    }

    const nextRunAt =
      status === 'active'
        ? computeNextRunAt({
            status,
            schedule_type,
            cron_expression: cron_expression?.trim(),
            interval_minutes: interval_minutes ? Number(interval_minutes) : null,
            run_at: run_at ? new Date(run_at) : null,
          })
        : null;

    const [created] = await db
      .insert(cron_jobs)
      .values({
        company_id: company.id,
        user_id: req.user.id,
        name: String(name).trim(),
        description: description ? String(description).trim() : null,
        schedule_type,
        cron_expression: schedule_type === 'cron' ? String(cron_expression).trim() : null,
        interval_minutes: schedule_type === 'interval' ? Number(interval_minutes) : null,
        run_at: schedule_type === 'once' && run_at ? new Date(run_at) : null,
        timezone: timezone || 'UTC',
        action_type,
        target_type,
        target_user_id: target_user_id || null,
        target_email: target_email ? String(target_email).trim() : null,
        target_name: target_name ? String(target_name).trim() : null,
        connected_email_id: connected_email_id || null,
        subject: subject ? String(subject).trim() : `Scheduled Update: ${String(name).trim()}`,
        message_template: message_template ? String(message_template).trim() : null,
        data_scope,
        ai_enabled: Boolean(ai_enabled),
        ai_model_id: ai_model_id || null,
        ai_prompt: ai_prompt ? String(ai_prompt).trim() : null,
        status: status === 'paused' ? 'paused' : 'active',
        next_run_at: nextRunAt,
      })
      .returning();

    return res.status(201).json({
      success: true,
      message: `Cron job "${created.name}" scheduled successfully.`,
      job: created,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/companies/:companyId/cron-jobs/:jobId
 */
export const updateCronJob = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { jobId } = req.params;

    const [existing] = await db
      .select()
      .from(cron_jobs)
      .where(and(eq(cron_jobs.id, jobId), eq(cron_jobs.company_id, company.id)))
      .limit(1);

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Cron job not found.' });
    }

    const body = req.body || {};
    const scheduleType = body.schedule_type ?? existing.schedule_type;
    const cronExpr = body.cron_expression !== undefined ? body.cron_expression : existing.cron_expression;
    const intervalMins = body.interval_minutes !== undefined ? Number(body.interval_minutes) : existing.interval_minutes;
    const runAtVal = body.run_at !== undefined ? (body.run_at ? new Date(body.run_at) : null) : existing.run_at;
    const nextStatus = body.status ?? existing.status;

    if (scheduleType === 'cron' && !isValidCronExpression(cronExpr)) {
      return res.status(400).json({ success: false, error: 'Invalid 5-field cron expression.' });
    }

    const nextRunAt =
      nextStatus === 'active'
        ? computeNextRunAt({
            status: nextStatus,
            schedule_type: scheduleType,
            cron_expression: cronExpr,
            interval_minutes: intervalMins,
            run_at: runAtVal,
          })
        : null;

    const updates = {
      updated_at: new Date(),
      next_run_at: nextRunAt,
    };

    if (body.name !== undefined) updates.name = String(body.name).trim();
    if (body.description !== undefined) updates.description = body.description ? String(body.description).trim() : null;
    if (body.schedule_type !== undefined) updates.schedule_type = scheduleType;
    if (body.cron_expression !== undefined) updates.cron_expression = scheduleType === 'cron' ? String(cronExpr).trim() : null;
    if (body.interval_minutes !== undefined) updates.interval_minutes = scheduleType === 'interval' ? intervalMins : null;
    if (body.run_at !== undefined) updates.run_at = scheduleType === 'once' ? runAtVal : null;
    if (body.timezone !== undefined) updates.timezone = body.timezone || 'UTC';
    if (body.action_type !== undefined) updates.action_type = body.action_type;
    if (body.target_type !== undefined) updates.target_type = body.target_type;
    if (body.target_user_id !== undefined) updates.target_user_id = body.target_user_id || null;
    if (body.target_email !== undefined) updates.target_email = body.target_email ? String(body.target_email).trim() : null;
    if (body.target_name !== undefined) updates.target_name = body.target_name ? String(body.target_name).trim() : null;
    if (body.connected_email_id !== undefined) updates.connected_email_id = body.connected_email_id || null;
    if (body.subject !== undefined) updates.subject = body.subject ? String(body.subject).trim() : null;
    if (body.message_template !== undefined) updates.message_template = body.message_template ? String(body.message_template).trim() : null;
    if (body.data_scope !== undefined) updates.data_scope = body.data_scope;
    if (body.ai_enabled !== undefined) updates.ai_enabled = Boolean(body.ai_enabled);
    if (body.ai_model_id !== undefined) updates.ai_model_id = body.ai_model_id || null;
    if (body.ai_prompt !== undefined) updates.ai_prompt = body.ai_prompt ? String(body.ai_prompt).trim() : null;
    if (body.status !== undefined) updates.status = nextStatus;

    const [updated] = await db
      .update(cron_jobs)
      .set(updates)
      .where(and(eq(cron_jobs.id, jobId), eq(cron_jobs.company_id, company.id)))
      .returning();

    return res.status(200).json({
      success: true,
      message: `Cron job "${updated.name}" updated.`,
      job: updated,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/companies/:companyId/cron-jobs/:jobId
 */
export const deleteCronJob = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { jobId } = req.params;

    const [deleted] = await db
      .delete(cron_jobs)
      .where(and(eq(cron_jobs.id, jobId), eq(cron_jobs.company_id, company.id)))
      .returning({ id: cron_jobs.id, name: cron_jobs.name });

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Cron job not found.' });
    }

    return res.status(200).json({
      success: true,
      message: `Cron job "${deleted.name}" deleted.`,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/companies/:companyId/cron-jobs/:jobId/run
 * Manual "Run Now" trigger for testing/immediate execution
 */
export const runCronJobNow = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { jobId } = req.params;

    const [job] = await db
      .select()
      .from(cron_jobs)
      .where(and(eq(cron_jobs.id, jobId), eq(cron_jobs.company_id, company.id)))
      .limit(1);

    if (!job) {
      return res.status(404).json({ success: false, error: 'Cron job not found.' });
    }

    const result = await executeCronJob(job, { triggerType: 'manual' });
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/companies/:companyId/cron-jobs/:jobId/logs
 */
export const getCronJobLogs = async (req, res, next) => {
  try {
    const db = getDb();
    const company = req.company;
    const { jobId } = req.params;

    const logs = await db
      .select()
      .from(cron_job_logs)
      .where(and(eq(cron_job_logs.cron_job_id, jobId), eq(cron_job_logs.company_id, company.id)))
      .orderBy(desc(cron_job_logs.executed_at))
      .limit(30);

    return res.status(200).json({
      success: true,
      logs,
    });
  } catch (err) {
    next(err);
  }
};
