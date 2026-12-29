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
import { users } from './user.js';
import { unipile_accounts } from './unipileAccount.js';
import { teams } from './team.js';

export const connected_emails = pgTable(
  'connected_emails',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    unipile_account_ref_id: uuid('unipile_account_ref_id').references(() => unipile_accounts.id, {
      onDelete: 'set null',
    }),
    team_id: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    team_ids: jsonb('team_ids').default([]).notNull(),
    label: varchar('label', { length: 255 }),
    email_address: varchar('email_address', { length: 255 }).notNull(),
    provider: varchar('provider', { length: 50 }).default('unipile').notNull(),
    unipile_account_id: varchar('unipile_account_id', { length: 255 }).notNull(),
    unipile_api_key_encrypted: text('unipile_api_key_encrypted').notNull(),
    unipile_key_hint: varchar('unipile_key_hint', { length: 50 }).notNull(),
    unipile_dsn: varchar('unipile_dsn', { length: 255 }),
    status: varchar('status', { length: 50 }).default('active').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_connected_emails_company_id').on(table.company_id),
    index('idx_connected_emails_user_id').on(table.user_id),
    uniqueIndex('idx_connected_emails_company_email_unique').on(
      table.company_id,
      sql`LOWER(${table.email_address})`
    ),
  ]
);

export default connected_emails;
