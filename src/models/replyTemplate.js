import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { companies } from './company.js';

export const reply_templates = pgTable(
  'reply_templates',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    created_by: uuid('created_by'),
    title: varchar('title', { length: 120 }).notNull(),
    shortcut: varchar('shortcut', { length: 60 }),
    body: text('body').notNull(),
    is_macro: boolean('is_macro').default(false).notNull(),
    macro_tag: varchar('macro_tag', { length: 100 }),
    macro_assign_to: uuid('macro_assign_to'),
    macro_resolve: boolean('macro_resolve').default(false).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_reply_templates_company_id').on(table.company_id),
    index('idx_reply_templates_is_macro').on(table.is_macro),
  ]
);

export default reply_templates;
