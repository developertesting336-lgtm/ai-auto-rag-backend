import {
  pgTable,
  uuid,
  varchar,
  text,
  integer,
  timestamp,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies } from './company.js';
import { users } from './user.js';

export const company_users = pgTable(
  'company_users',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    user_id: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 255 }),
    email: varchar('email', { length: 255 }).notNull(),
    password_hash: varchar('password_hash', { length: 255 }).notNull(),
    role: varchar('role', { length: 50 }).default('employee').notNull(),
    custom_role_id: uuid('custom_role_id'),
    status: varchar('status', { length: 50 }).default('active').notNull(),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_company_users_company_id').on(table.company_id),
    index('idx_company_users_user_id').on(table.user_id),
    index('idx_company_users_email').on(table.email),
    index('idx_company_users_role').on(table.role),
    uniqueIndex('idx_company_users_company_email_unique').on(
      table.company_id,
      sql`LOWER(${table.email})`
    ),
  ]
);

export const teams = pgTable(
  'teams',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    company_id: uuid('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    reply_goal_minutes: integer('reply_goal_minutes'),
    created_by: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updated_at: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_teams_company_id').on(table.company_id),
    uniqueIndex('idx_teams_company_name_unique').on(
      table.company_id,
      sql`LOWER(${table.name})`
    ),
  ]
);

export const team_members = pgTable(
  'team_members',
  {
    id: uuid('id').defaultRandom().primaryKey().notNull(),
    team_id: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    company_user_id: uuid('company_user_id')
      .notNull()
      .references(() => company_users.id, { onDelete: 'cascade' }),
    role_in_team: varchar('role_in_team', { length: 50 }).default('member').notNull(),
    assigned_at: timestamp('assigned_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('idx_team_members_team_id').on(table.team_id),
    index('idx_team_members_company_user_id').on(table.company_user_id),
    uniqueIndex('idx_team_members_unique_pair').on(table.team_id, table.company_user_id),
  ]
);

export default { company_users, teams, team_members };
