import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  index,
} from 'drizzle-orm/pg-core';
import { companies } from './company.js';

export const team_chat_channels = pgTable(
  'team_chat_channels',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 120 }).notNull(),
    slug: varchar('slug', { length: 120 }).notNull(),
    type: varchar('type', { length: 20 }).default('custom').notNull(), // 'general' | 'team' | 'custom' | 'dm'
    team_id: uuid('team_id'),
    dm_user_a: uuid('dm_user_a'),
    dm_user_b: uuid('dm_user_b'),
    created_by: uuid('created_by'),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_team_chat_channels_company_id').on(table.company_id),
    index('idx_team_chat_channels_type').on(table.company_id, table.type),
  ]
);

export const team_chat_messages = pgTable(
  'team_chat_messages',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    channel_id: uuid('channel_id')
      .notNull()
      .references(() => team_chat_channels.id, { onDelete: 'cascade' }),
    sender_id: uuid('sender_id').notNull(),
    sender_name: varchar('sender_name', { length: 255 }),
    sender_email: varchar('sender_email', { length: 255 }),
    sender_role: varchar('sender_role', { length: 50 }).default('employee').notNull(),
    content: text('content').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_team_chat_messages_channel_id').on(table.channel_id),
    index('idx_team_chat_messages_company_created').on(table.company_id, table.created_at),
  ]
);

export default { team_chat_channels, team_chat_messages };
