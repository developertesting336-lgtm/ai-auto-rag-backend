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

export const workflow_rules = pgTable(
  'workflow_rules',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    created_by: uuid('created_by'),
    name: varchar('name', { length: 160 }).notNull(),
    description: text('description'),
    trigger_type: varchar('trigger_type', { length: 40 }).default('email_received').notNull(), // 'email_received' | 'sla_at_risk' | 'sla_breached'
    match_mode: varchar('match_mode', { length: 10 }).default('all').notNull(), // 'all' | 'any'
    conditions: jsonb('conditions').default([]).notNull(),
    actions: jsonb('actions').default([]).notNull(),
    is_active: boolean('is_active').default(true).notNull(),
    priority: integer('priority').default(100).notNull(),
    executions_count: integer('executions_count').default(0).notNull(),
    last_triggered_at: timestamp('last_triggered_at', { withTimezone: true }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_workflow_rules_company_id').on(table.company_id),
    index('idx_workflow_rules_trigger').on(table.trigger_type, table.is_active),
  ]
);

export default workflow_rules;
