import { getDb } from '../db/drizzle.js';
import { cron_jobs, cron_job_logs } from '../models/cronJob.js';
import { companies } from '../models/company.js';
import { users } from '../models/user.js';
import { company_users, teams } from '../models/team.js';
import { connected_emails } from '../models/connectedEmail.js';
import { ai_models } from '../models/aiModel.js';
import { inbound_emails } from '../models/emailIntegration.js';
import { email_campaigns, campaign_email_logs } from '../models/campaign.js';
import { user_notifications } from '../models/notification.js';
import { decryptKey } from '../utils/crypto.js';
import { executeAiModelInference } from './aiInferenceService.js';
import { sendUnipileEmail } from './unipileService.js';
import { eq, and, lte, desc, or, isNull, sql } from 'drizzle-orm';

let isTickerRunning = false;
let schedulerInterval = null;

function parseCronField(field, min, max) {
  const values = new Set();
  const parts = String(field || '').trim().split(',');

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;

    const [rangePart, stepPart] = part.split('/');
    const step = stepPart !== undefined ? parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    let start = min;
    let end = max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map((n) => parseInt(n, 10));
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) return null;
        start = a;
        end = b;
      } else {
        const single = parseInt(rangePart, 10);
        if (!Number.isInteger(single) || single < min || single > max) return null;
        start = single;
        end = stepPart !== undefined ? max : single;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values.size > 0 ? values : null;
}

export function parseCronExpression(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return null;

  const minutes = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const daysOfMonth = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const daysOfWeekRaw = parseCronField(parts[4], 0, 7);

  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeekRaw) return null;

  const daysOfWeek = new Set(Array.from(daysOfWeekRaw).map((d) => (d === 7 ? 0 : d)));
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted: parts[2] !== '*',
    dowRestricted: parts[4] !== '*',
  };
}

export function isValidCronExpression(expr) {
  return Boolean(parseCronExpression(expr));
}

export function computeNextCronDate(expr, fromDate = new Date()) {
  const parsed = parseCronExpression(expr);
  if (!parsed) return null;

  const candidate = new Date(fromDate.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  const maxIterations = 60 * 24 * 366;
  for (let i = 0; i < maxIterations; i++) {
    const month = candidate.getUTCMonth() + 1;
    if (!parsed.months.has(month)) {
      candidate.setUTCMonth(candidate.getUTCMonth() + 1, 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const dom = candidate.getUTCDate();
    const dow = candidate.getUTCDay();
    const dayMatches =
      parsed.domRestricted && parsed.dowRestricted
        ? parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow)
        : parsed.daysOfMonth.has(dom) && parsed.daysOfWeek.has(dow);

    if (!dayMatches) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const hour = candidate.getUTCHours();
    if (!parsed.hours.has(hour)) {
      candidate.setUTCHours(candidate.getUTCHours() + 1, 0, 0, 0);
      continue;
    }

    const minute = candidate.getUTCMinutes();
    if (!parsed.minutes.has(minute)) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1, 0, 0);
      continue;
    }

    return candidate;
  }

  return null;
}

export function computeNextRunAt(job, fromDate = new Date()) {
  if (!job || job.status === 'paused' || job.status === 'completed') return null;

  if (job.schedule_type === 'once') {
    if (!job.run_at) return null;
    const runAtDate = new Date(job.run_at);
    return Number.isNaN(runAtDate.getTime()) ? null : runAtDate;
  }

  if (job.schedule_type === 'interval') {
    const mins = Math.max(1, Number(job.interval_minutes) || 60);
    return new Date(fromDate.getTime() + mins * 60 * 1000);
  }

  return computeNextCronDate(job.cron_expression || '0 9 * * *', fromDate);
}

async function buildCompanyDataSnapshot(db, company, dataScope = 'all') {
  if (dataScope === 'none') return '';

  const lines = [`Company: ${company.name} (${company.industry || 'General'})`, `Generated At: ${new Date().toISOString()}`];

  if (dataScope === 'all' || dataScope === 'inbox') {
    const recentInbound = await db
      .select({
        from_email: inbound_emails.from_email,
        from_name: inbound_emails.from_name,
        subject: inbound_emails.subject,
        inbox_state: inbound_emails.inbox_state,
        reply_status: inbound_emails.reply_status,
        tag: inbound_emails.tag,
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
      .limit(25);

    const openCount = recentInbound.filter((e) => (e.inbox_state || 'open') === 'open').length;
    const resolvedCount = recentInbound.filter((e) => e.inbox_state === 'resolved' || e.reply_status === 'replied').length;
    const hourBuckets = new Array(24).fill(0);
    recentInbound.forEach((e) => {
      if (e.created_at) hourBuckets[new Date(e.created_at).getHours()]++;
    });
    const peakHour = hourBuckets.indexOf(Math.max(...hourBuckets));
    lines.push(
      `\n[Team Inbox & SLA KPI Snapshot - Last ${recentInbound.length} Inbound Emails]`,
      `- Open/Needs Attention: ${openCount}`,
      `- Resolved/Replied: ${resolvedCount}`,
      `- Resolution Rate: ${recentInbound.length > 0 ? Math.round((resolvedCount / recentInbound.length) * 100) : 100}%`,
      `- Peak Hour (UTC): ${String(peakHour).padStart(2, '0')}:00 (${hourBuckets[peakHour]} emails)`
    );
    if (recentInbound.length > 0) {
      lines.push('Recent Subjects:');
      recentInbound.slice(0, 8).forEach((e, idx) => {
        lines.push(`  ${idx + 1}. "${e.subject || 'No Subject'}" from ${e.from_name || e.from_email || 'Unknown'} [${e.tag || e.inbox_state || 'open'}]`);
      });
    }
  }

  if (dataScope === 'all' || dataScope === 'campaigns') {
    const companyCampaigns = await db
      .select({
        name: email_campaigns.name,
        status: email_campaigns.status,
        total_received: email_campaigns.total_received,
        total_replied: email_campaigns.total_replied,
      })
      .from(email_campaigns)
      .where(or(eq(email_campaigns.company_id, company.id), eq(email_campaigns.user_id, company.user_id)))
      .limit(20);

    const totalReceived = companyCampaigns.reduce((sum, c) => sum + (Number(c.total_received) || 0), 0);
    const totalReplied = companyCampaigns.reduce((sum, c) => sum + (Number(c.total_replied) || 0), 0);
    lines.push(
      `\n[Email Campaigns Snapshot]`,
      `- Total Campaigns: ${companyCampaigns.length} (Active: ${companyCampaigns.filter((c) => c.status === 'active').length})`,
      `- Total Received: ${totalReceived}, Total Replied: ${totalReplied}`
    );
  }

  if (dataScope === 'all' || dataScope === 'teams') {
    const [teamList, memberList] = await Promise.all([
      db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.company_id, company.id)),
      db.select({ id: company_users.id, name: company_users.name, role: company_users.role, status: company_users.status }).from(company_users).where(eq(company_users.company_id, company.id)),
    ]);
    lines.push(
      `\n[Teams & Members Snapshot]`,
      `- Teams (${teamList.length}): ${teamList.map((t) => t.name).join(', ') || 'None'}`,
      `- Members (${memberList.length}): Active ${memberList.filter((m) => m.status === 'active').length}`
    );
  }

  return lines.join('\n');
}

export async function executeCronJob(job, { triggerType = 'scheduled' } = {}) {
  const startedAt = Date.now();
  const db = getDb();

  let aiUsed = false;
  let aiModelUsed = null;
  let recipientLabel = '';
  let finalSubject = job.subject || `Scheduled Update: ${job.name}`;
  let finalBody = job.message_template || '';

  try {
    const [company] = await db.select().from(companies).where(eq(companies.id, job.company_id)).limit(1);
    if (!company) throw new Error('Company not found for cron job.');

    const [owner] = await db.select().from(users).where(eq(users.id, job.user_id)).limit(1);
    if (!owner) throw new Error('Owner account not found.');

    // Resolve recipient
    let targetEmail = '';
    let targetName = '';
    let targetPlatformUserId = owner.id;

    if (job.target_type === 'owner') {
      targetEmail = job.target_email || owner.email;
      targetName = job.target_name || owner.name || 'Owner';
      targetPlatformUserId = owner.id;
    } else if (job.target_type === 'member') {
      let member = null;
      if (job.target_user_id) {
        const [foundMember] = await db
          .select()
          .from(company_users)
          .where(and(eq(company_users.id, job.target_user_id), eq(company_users.company_id, company.id)))
          .limit(1);
        member = foundMember;
      }
      targetEmail = member?.email || job.target_email || '';
      targetName = member?.name || job.target_name || targetEmail || 'Team Member';
      if (member?.user_id) {
        targetPlatformUserId = member.user_id;
      } else if (targetEmail) {
        const [matchedUser] = await db
          .select({ id: users.id })
          .from(users)
          .where(sql`LOWER(${users.email}) = LOWER(${targetEmail})`)
          .limit(1);
        if (matchedUser) targetPlatformUserId = matchedUser.id;
      }
    } else {
      targetEmail = job.target_email || '';
      targetName = job.target_name || targetEmail || 'Recipient';
    }

    recipientLabel = targetEmail || targetName || owner.email;

    // Build workspace data snapshot if requested or report
    const effectiveScope = job.data_scope === 'none' && job.action_type === 'email_report' ? 'all' : job.data_scope;
    const dataSnapshot = await buildCompanyDataSnapshot(db, company, effectiveScope);

    // AI generation if enabled
    if (job.ai_enabled) {
      let selectedModel = null;
      if (job.ai_model_id) {
        const [m] = await db
          .select()
          .from(ai_models)
          .where(and(eq(ai_models.id, job.ai_model_id), eq(ai_models.user_id, owner.id)))
          .limit(1);
        selectedModel = m;
      }
      if (!selectedModel) {
        const [fallbackModel] = await db
          .select()
          .from(ai_models)
          .where(and(eq(ai_models.user_id, owner.id), eq(ai_models.is_active, true)))
          .orderBy(desc(ai_models.created_at))
          .limit(1);
        selectedModel = fallbackModel;
      }

      const apiKey = selectedModel ? decryptKey(selectedModel.api_key_encrypted) : process.env.GEMINI_API_KEY;
      const provider = selectedModel?.provider || 'gemini';
      const modelName = selectedModel?.model_name || 'gemini-2.5-flash';
      const baseUrl = selectedModel?.base_url || null;

      if (!apiKey) {
        throw new Error('AI is enabled for this cron job, but no active AI model API key was found.');
      }

      const systemPrompt =
        job.action_type === 'email_report'
          ? `You are an executive AI operations assistant for "${company.name}". Write a concise, well-structured report based on the provided live workspace metrics and instructions.`
          : `You are an AI automation assistant for "${company.name}". Write a clear, helpful message for ${targetName} following the owner's instructions.`;

      const userPrompt = [
        `Job Name: ${job.name}`,
        `Action Type: ${job.action_type}`,
        `Recipient: ${targetName}${targetEmail ? ` <${targetEmail}>` : ''}`,
        job.ai_prompt ? `\nOwner AI Instructions:\n${job.ai_prompt}` : '',
        job.message_template ? `\nBase Message / Notes:\n${job.message_template}` : '',
        dataSnapshot ? `\nLive Company Data:\n${dataSnapshot}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      const aiResult = await executeAiModelInference({
        provider,
        model: modelName,
        apiKey,
        baseUrl,
        temperature: 0.5,
        systemPrompt,
        prompt: userPrompt,
      });

      finalBody = aiResult.text?.trim() || finalBody || dataSnapshot;
      aiUsed = true;
      aiModelUsed = `${provider}/${modelName}`;
    } else {
      finalBody = [job.message_template, dataSnapshot].filter(Boolean).join('\n\n') || `Scheduled notification for ${job.name}`;
    }

    // Dispatch action
    if (job.action_type === 'email_report' || job.action_type === 'email_message') {
      if (!targetEmail) {
        throw new Error('No recipient email address specified for email cron job.');
      }

      let senderEmail = null;
      if (job.connected_email_id) {
        const [ce] = await db
          .select()
          .from(connected_emails)
          .where(and(eq(connected_emails.id, job.connected_email_id), eq(connected_emails.company_id, company.id)))
          .limit(1);
        senderEmail = ce;
      }
      if (!senderEmail) {
        const [fallbackSender] = await db
          .select()
          .from(connected_emails)
          .where(and(eq(connected_emails.company_id, company.id), eq(connected_emails.status, 'active')))
          .orderBy(desc(connected_emails.created_at))
          .limit(1);
        senderEmail = fallbackSender;
      }

      if (!senderEmail) {
        throw new Error('No active Connected Email found in this company to send the scheduled email.');
      }

      const plainUnipileKey = decryptKey(senderEmail.unipile_api_key_encrypted);
      if (!plainUnipileKey) {
        throw new Error('Failed to decrypt Unipile API key for the selected Connected Email.');
      }

      const sendResult = await sendUnipileEmail({
        dsn: senderEmail.unipile_dsn || 'https://api.unipile.com',
        apiKey: plainUnipileKey,
        accountId: senderEmail.unipile_account_id,
        toEmail: targetEmail,
        toName: targetName || targetEmail,
        subject: finalSubject,
        text: finalBody,
      });

      if (!sendResult.ok) {
        throw new Error(`Unipile send failed (HTTP ${sendResult.status}): ${JSON.stringify(sendResult.errorData || {})}`);
      }
    } else if (job.action_type === 'user_notification') {
      await db.insert(user_notifications).values({
        user_id: targetPlatformUserId,
        title: finalSubject,
        message: finalBody.slice(0, 1500),
        type: 'cron_job',
        severity: 'info',
        data: {
          cron_job_id: job.id,
          company_id: company.id,
          target_email: targetEmail || null,
          target_name: targetName || null,
          trigger_type: triggerType,
        },
        is_read: false,
      });
    } else {
      throw new Error(`Unsupported cron action_type: ${job.action_type}`);
    }

    const durationMs = Date.now() - startedAt;
    const now = new Date();
    const isOnce = job.schedule_type === 'once';
    const nextRun = triggerType === 'scheduled' ? (isOnce ? null : computeNextRunAt(job, now)) : job.next_run_at;
    const nextStatus = triggerType === 'scheduled' && isOnce ? 'completed' : job.status;

    await db
      .update(cron_jobs)
      .set({
        last_run_at: now,
        next_run_at: nextRun,
        last_status: 'success',
        last_error: null,
        status: nextStatus,
        run_count: (job.run_count || 0) + 1,
        updated_at: now,
      })
      .where(eq(cron_jobs.id, job.id));

    await db.insert(cron_job_logs).values({
      cron_job_id: job.id,
      company_id: job.company_id,
      status: 'success',
      action_type: job.action_type,
      ai_used: aiUsed,
      ai_model_used: aiModelUsed,
      recipient: recipientLabel,
      output_preview: finalBody.slice(0, 4000),
      duration_ms: durationMs,
    });

    return {
      success: true,
      recipient: recipientLabel,
      aiUsed,
      aiModelUsed,
      outputPreview: finalBody,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const now = new Date();
    const nextRun = triggerType === 'scheduled' && job.schedule_type !== 'once' ? computeNextRunAt(job, now) : job.next_run_at;

    await db
      .update(cron_jobs)
      .set({
        last_run_at: now,
        next_run_at: nextRun,
        last_status: 'failed',
        last_error: err.message,
        updated_at: now,
      })
      .where(eq(cron_jobs.id, job.id));

    await db.insert(cron_job_logs).values({
      cron_job_id: job.id,
      company_id: job.company_id,
      status: 'failed',
      action_type: job.action_type,
      ai_used: aiUsed,
      ai_model_used: aiModelUsed,
      recipient: recipientLabel || job.target_email || 'owner',
      output_preview: finalBody ? finalBody.slice(0, 2000) : null,
      error_message: err.message,
      duration_ms: durationMs,
    });

    return {
      success: false,
      error: err.message,
      durationMs,
    };
  }
}

export async function runDueCronJobs() {
  if (isTickerRunning) return;
  isTickerRunning = true;
  try {
    const db = getDb();
    const now = new Date();
    const dueJobs = await db
      .select()
      .from(cron_jobs)
      .where(and(eq(cron_jobs.status, 'active'), lte(cron_jobs.next_run_at, now)))
      .limit(20);

    for (const job of dueJobs) {
      await executeCronJob(job, { triggerType: 'scheduled' });
    }
  } catch (err) {
    console.error('[CronScheduler] Ticker error:', err.message);
  } finally {
    isTickerRunning = false;
  }
}

export function startCronScheduler() {
  if (schedulerInterval) return;
  console.log('⏱️  [CronScheduler] Owner AI Cron Scheduler active (checking every 30s).');
  setTimeout(() => {
    runDueCronJobs().catch(() => {});
  }, 8000);
  schedulerInterval = setInterval(() => {
    runDueCronJobs().catch(() => {});
  }, 30 * 1000);
}
