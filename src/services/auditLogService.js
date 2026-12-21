import { getDb } from '../db/drizzle.js';
import { activity_audit_logs } from '../models/auditLog.js';
import { sql } from 'drizzle-orm';

let auditTableReady = false;

export async function ensureAuditLogTable(dbInstance = null) {
  if (auditTableReady) return;
  try {
    const db = dbInstance || getDb();
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS activity_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID,
        category VARCHAR(50) NOT NULL,
        action VARCHAR(100) NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'success',
        actor_name VARCHAR(255),
        actor_email VARCHAR(255),
        actor_role VARCHAR(50),
        target_id VARCHAR(255),
        summary TEXT NOT NULL,
        payload JSONB,
        error_message TEXT,
        retryable BOOLEAN NOT NULL DEFAULT false,
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_retried_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_audit_logs_company_id ON activity_audit_logs(company_id);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON activity_audit_logs(category);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_audit_logs_status ON activity_audit_logs(status);`);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON activity_audit_logs(created_at);`);
    auditTableReady = true;
  } catch (err) {
    console.warn('[AuditLogService] Table check warning:', err.message);
  }
}

export async function logActivityAudit({
  companyId = null,
  userId = null,
  category,
  action,
  status = 'success',
  actorName = null,
  actorEmail = null,
  actorRole = null,
  targetId = null,
  summary,
  payload = null,
  errorMessage = null,
  retryable = false,
}) {
  try {
    const db = getDb();
    await ensureAuditLogTable(db);
    await db.insert(activity_audit_logs).values({
      company_id: companyId || null,
      user_id: userId || null,
      category: String(category || 'team_action').slice(0, 50),
      action: String(action || 'event').slice(0, 100),
      status: String(status || 'success').slice(0, 30),
      actor_name: actorName ? String(actorName).slice(0, 255) : null,
      actor_email: actorEmail ? String(actorEmail).slice(0, 255) : null,
      actor_role: actorRole ? String(actorRole).slice(0, 50) : null,
      target_id: targetId ? String(targetId).slice(0, 255) : null,
      summary: String(summary || action || 'Activity logged'),
      payload: payload ?? null,
      error_message: errorMessage ? String(errorMessage) : null,
      retryable: Boolean(retryable),
    });
  } catch (err) {
    console.warn('[AuditLogService] Failed to write audit log:', err.message);
  }
}
