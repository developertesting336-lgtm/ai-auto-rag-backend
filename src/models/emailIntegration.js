import {
  pgTable,
  uuid,
  varchar,
  text,
  boolean,
  timestamp,
  index,
  uniqueIndex,
  jsonb,
} from 'drizzle-orm/pg-core';
import { users } from './user.js';
import { companies } from './company.js';
import { teams } from './team.js';

export const email_integrations = pgTable(
  'email_integrations',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: varchar('provider', { length: 50 }).default('unipile').notNull(),
    api_key: text('api_key').notNull(),
    webhook_url: text('webhook_url'),
    webhook_token: varchar('webhook_token', { length: 255 }).unique(),
    account_id: varchar('account_id', { length: 255 }),
    ai_prompt: text('ai_prompt'),
    is_active: boolean('is_active').default(true).notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_email_integrations_user_id').on(table.user_id),
    index('idx_email_integrations_provider').on(table.provider),
    index('idx_email_integrations_webhook_token').on(table.webhook_token),
    index('idx_email_integrations_account_id').on(table.account_id),
  ]
);

export const inbound_emails = pgTable(
  'inbound_emails',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    company_id: uuid('company_id').references(() => companies.id, { onDelete: 'cascade' }),
    team_id: uuid('team_id').references(() => teams.id, { onDelete: 'set null' }),
    account_id: varchar('account_id', { length: 255 }),
    message_id: varchar('message_id', { length: 255 }),
    channel: varchar('channel', { length: 30 }).default('email').notNull(), // 'email' | 'whatsapp' | 'linkedin'
    external_chat_id: varchar('external_chat_id', { length: 255 }),
    from_email: varchar('from_email', { length: 255 }),
    from_name: varchar('from_name', { length: 255 }),
    to_email: varchar('to_email', { length: 255 }),
    subject: text('subject'),
    snippet: text('snippet'),
    body: text('body'),
    tag: varchar('tag', { length: 100 }),
    assigned_to: uuid('assigned_to'),
    inbox_state: varchar('inbox_state', { length: 30 }).default('open'),
    reply_status: varchar('reply_status', { length: 50 }).default('received'),
    reply_text: text('reply_text'),
    raw_payload: jsonb('raw_payload'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_inbound_emails_user_id').on(table.user_id),
    index('idx_inbound_emails_account_id').on(table.account_id),
    index('idx_inbound_emails_message_id').on(table.message_id),
    index('idx_inbound_emails_created_at').on(table.created_at),
  ]
);

export const email_notes = pgTable(
  'email_notes',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    mail_id: uuid('mail_id').notNull(),
    author_id: uuid('author_id').notNull(),
    author_name: varchar('author_name', { length: 255 }),
    author_email: varchar('author_email', { length: 255 }),
    author_role: varchar('author_role', { length: 50 }).default('employee').notNull(),
    note_type: varchar('note_type', { length: 20 }).default('note').notNull(),
    content: text('content').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_email_notes_company_mail').on(table.company_id, table.mail_id),
    index('idx_email_notes_created_at').on(table.created_at),
  ]
);

export const email_reads = pgTable(
  'email_reads',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    mail_id: uuid('mail_id').notNull(),
    user_id: uuid('user_id').notNull(),
    read_at: timestamp('read_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('idx_email_reads_unique').on(table.company_id, table.mail_id, table.user_id),
    index('idx_email_reads_user_company').on(table.company_id, table.user_id),
  ]
);

export default email_integrations;