import {
  pgTable,
  uuid,
  varchar,
  text,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies } from './company.js';

export const custom_roles = pgTable(
  'custom_roles',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 80 }).notNull(),
    slug: varchar('slug', { length: 80 }).notNull(),
    description: text('description'),
    color: varchar('color', { length: 30 }).default('indigo').notNull(),
    permissions: jsonb('permissions').default({}).notNull(),
    created_by: uuid('created_by'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_custom_roles_company_id').on(table.company_id),
    uniqueIndex('idx_custom_roles_company_slug_unique').on(
      table.company_id,
      sql`LOWER(${table.slug})`
    ),
  ]
);

export default custom_roles;
