import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const refresh_tokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    user_id: uuid('user_id').notNull(),
    account_type: varchar('account_type', { length: 30 }).default('user').notNull(),
    company_id: uuid('company_id'),
    token_hash: varchar('token_hash', { length: 128 }).notNull(),
    family_id: uuid('family_id').notNull(),
    family_created_at: timestamp('family_created_at', { withTimezone: true }).defaultNow().notNull(),
    expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
    revoked_at: timestamp('revoked_at', { withTimezone: true }),
    replaced_by_hash: varchar('replaced_by_hash', { length: 128 }),
    ip_address: varchar('ip_address', { length: 100 }),
    user_agent: text('user_agent'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('idx_refresh_tokens_token_hash').on(table.token_hash),
    index('idx_refresh_tokens_user_id').on(table.user_id),
    index('idx_refresh_tokens_family_id').on(table.family_id),
    index('idx_refresh_tokens_expires_at').on(table.expires_at),
  ]
);

export default refresh_tokens;
