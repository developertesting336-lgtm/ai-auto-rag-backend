import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { companies } from './company.js';
import { users } from './user.js';

export const unipile_accounts = pgTable(
  'unipile_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    account_name: varchar('account_name', { length: 255 }).notNull(),
    unipile_account_id: varchar('unipile_account_id', { length: 255 }).notNull(),
    unipile_dsn: varchar('unipile_dsn', { length: 255 }).notNull(),
    api_key_encrypted: text('api_key_encrypted').notNull(),
    api_key_hash: varchar('api_key_hash', { length: 128 }).notNull(),
    api_key_hint: varchar('api_key_hint', { length: 50 }).notNull(),
    status: varchar('status', { length: 50 }).default('active').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_unipile_accounts_company_id').on(table.company_id),
    uniqueIndex('idx_unipile_accounts_company_account_unique').on(
      table.company_id,
      table.unipile_account_id
    ),
  ]
);

export default unipile_accounts;
