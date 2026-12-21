import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  integer,
  jsonb,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { companies } from './company.js';

export const activity_audit_logs = pgTable(
  'activity_audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id'),
    category: varchar('category', { length: 50 }).notNull(), // 'webhook' | 'ai_execution' | 'team_action'
    action: varchar('action', { length: 100 }).notNull(),
    status: varchar('status', { length: 30 }).default('success').notNull(), // 'success' | 'failed' | 'ignored'
    actor_name: varchar('actor_name', { length: 255 }),
    actor_email: varchar('actor_email', { length: 255 }),
    actor_role: varchar('actor_role', { length: 50 }),
    target_id: varchar('target_id', { length: 255 }),
    summary: text('summary').notNull(),
    payload: jsonb('payload'),
    error_message: text('error_message'),
    retryable: boolean('retryable').default(false).notNull(),
    retry_count: integer('retry_count').default(0).notNull(),
    last_retried_at: timestamp('last_retried_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_audit_logs_company_id').on(table.company_id),
    index('idx_audit_logs_category').on(table.category),
    index('idx_audit_logs_status').on(table.status),
    index('idx_audit_logs_created_at').on(table.created_at),
  ]
);

export default activity_audit_logs;
