import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  integer,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { companies } from './company.js';
import { users } from './user.js';
import { connected_emails } from './connectedEmail.js';
import { ai_models } from './aiModel.js';

export const cron_jobs = pgTable(
  'cron_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    schedule_type: varchar('schedule_type', { length: 30 }).default('cron').notNull(), // 'cron' | 'interval' | 'once'
    cron_expression: varchar('cron_expression', { length: 100 }),
    interval_minutes: integer('interval_minutes'),
    run_at: timestamp('run_at', { withTimezone: true }),
    timezone: varchar('timezone', { length: 100 }).default('UTC').notNull(),
    action_type: varchar('action_type', { length: 50 }).default('email_report').notNull(), // 'email_report' | 'email_message' | 'user_notification'
    target_type: varchar('target_type', { length: 30 }).default('owner').notNull(), // 'owner' | 'member' | 'custom_email'
    target_user_id: uuid('target_user_id'),
    target_email: varchar('target_email', { length: 255 }),
    target_name: varchar('target_name', { length: 255 }),
    connected_email_id: uuid('connected_email_id').references(() => connected_emails.id, {
      onDelete: 'set null',
    }),
    subject: varchar('subject', { length: 500 }),
    message_template: text('message_template'),
    data_scope: varchar('data_scope', { length: 50 }).default('all').notNull(), // 'all' | 'inbox' | 'campaigns' | 'teams' | 'none'
    ai_enabled: boolean('ai_enabled').default(true).notNull(),
    ai_model_id: uuid('ai_model_id').references(() => ai_models.id, { onDelete: 'set null' }),
    ai_prompt: text('ai_prompt'),
    status: varchar('status', { length: 30 }).default('active').notNull(), // 'active' | 'paused' | 'completed' | 'error'
    last_run_at: timestamp('last_run_at', { withTimezone: true }),
    next_run_at: timestamp('next_run_at', { withTimezone: true }),
    last_status: varchar('last_status', { length: 30 }),
    last_error: text('last_error'),
    run_count: integer('run_count').default(0).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_cron_jobs_company_id').on(table.company_id),
    index('idx_cron_jobs_user_id').on(table.user_id),
    index('idx_cron_jobs_status_next_run').on(table.status, table.next_run_at),
  ]
);

export const cron_job_logs = pgTable(
  'cron_job_logs',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    cron_job_id: uuid('cron_job_id')
      .notNull()
      .references(() => cron_jobs.id, { onDelete: 'cascade' }),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    status: varchar('status', { length: 30 }).notNull(), // 'success' | 'failed'
    action_type: varchar('action_type', { length: 50 }).notNull(),
    ai_used: boolean('ai_used').default(false).notNull(),
    ai_model_used: varchar('ai_model_used', { length: 120 }),
    recipient: varchar('recipient', { length: 255 }),
    output_preview: text('output_preview'),
    error_message: text('error_message'),
    duration_ms: integer('duration_ms'),
    executed_at: timestamp('executed_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_cron_job_logs_job_id').on(table.cron_job_id),
    index('idx_cron_job_logs_company_id').on(table.company_id),
    index('idx_cron_job_logs_executed_at').on(table.executed_at),
  ]
);

export default cron_jobs;
