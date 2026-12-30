import { query, pool } from '../config/db.js';
import { fileURLToPath } from 'url';

/**
 * Initializes and synchronizes database schema directly in Aiven PostgreSQL
 */
export const initDb = async () => {
  if (!pool) {
    console.log('[Database] Skipping auto-migration: Database pool not initialized.');
    return;
  }

  try {
    console.log('🔄 [Database] Connecting and pushing schema to Aiven PostgreSQL...');

    // Extensions
    try {
      await query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);
      await query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`);
    } catch (extErr) {
      // extensions check
    }

    // 1. Users Table
    await query(`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255),
        role VARCHAR(50) NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'moderator')),
        avatar_url TEXT,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Ensure columns in case table was pre-existing
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role VARCHAR(50) NOT NULL DEFAULT 'user';`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;`);

    await query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_users_role_status ON users(role, is_active);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at DESC);`);

    // 2. API Keys Table
    await query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider VARCHAR(50) NOT NULL,
        name VARCHAR(255) NOT NULL,
        key_hint VARCHAR(50) NOT NULL,
        encrypted_key TEXT NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await query(`CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_api_keys_provider ON api_keys(provider);`);

    // 3. Companies Table
    await query(`
      CREATE TABLE IF NOT EXISTS companies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        industry VARCHAR(100),
        website VARCHAR(255),
        api_key VARCHAR(255) UNIQUE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await query(`ALTER TABLE companies ADD COLUMN IF NOT EXISTS api_key VARCHAR(255);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_companies_user_id ON companies(user_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_api_key ON companies(api_key);`);

    // 4. Company Policies / Knowledge Base Documents Table
    await query(`
      CREATE TABLE IF NOT EXISTS company_policies (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(255) NOT NULL,
        file_name VARCHAR(255) NOT NULL,
        file_size VARCHAR(50),
        r2_url TEXT,
        r2_key TEXT,
        chunk_count INTEGER DEFAULT 0,
        pinecone_file_id VARCHAR(255),
        status VARCHAR(50) NOT NULL DEFAULT 'uploaded',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await query(`ALTER TABLE company_policies ADD COLUMN IF NOT EXISTS r2_url TEXT;`);
    await query(`ALTER TABLE company_policies ADD COLUMN IF NOT EXISTS r2_key TEXT;`);
    await query(`ALTER TABLE company_policies ADD COLUMN IF NOT EXISTS chunk_count INTEGER DEFAULT 0;`);
    await query(`ALTER TABLE company_policies ADD COLUMN IF NOT EXISTS content TEXT;`);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_policies_company_id ON company_policies(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_policies_user_id ON company_policies(user_id);`);

    // 5. Email / Unipile Integrations Table
    await query(`
      CREATE TABLE IF NOT EXISTS email_integrations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider VARCHAR(50) NOT NULL DEFAULT 'unipile',
        api_key TEXT NOT NULL,
        webhook_url TEXT,
        account_id VARCHAR(255),
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await query(`ALTER TABLE email_integrations ADD COLUMN IF NOT EXISTS webhook_token VARCHAR(255);`);
    await query(`ALTER TABLE email_integrations ADD COLUMN IF NOT EXISTS ai_prompt TEXT;`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_integrations_user_id ON email_integrations(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_integrations_provider ON email_integrations(provider);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_integrations_webhook_token ON email_integrations(webhook_token);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_integrations_account_id ON email_integrations(account_id);`);

    // 5b. Inbound Received Emails Table (Unipile Webhook Events)
    await query(`
      CREATE TABLE IF NOT EXISTS inbound_emails (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id VARCHAR(255),
        message_id VARCHAR(255),
        from_email VARCHAR(255),
        from_name VARCHAR(255),
        to_email VARCHAR(255),
        subject TEXT,
        snippet TEXT,
        body TEXT,
        reply_status VARCHAR(50) DEFAULT 'received',
        reply_text TEXT,
        raw_payload JSONB,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_inbound_emails_user_id ON inbound_emails(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_inbound_emails_account_id ON inbound_emails(account_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_inbound_emails_created_at ON inbound_emails(created_at DESC);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_inbound_emails_message_id ON inbound_emails(message_id);`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS raw_payload JSONB;`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS body TEXT;`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS snippet TEXT;`);

    // 6. Chatbot Client API Keys Table (Used by users for websites and widgets)
    await query(`
      CREATE TABLE IF NOT EXISTS chatbot_api_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        api_key VARCHAR(255) UNIQUE NOT NULL,
        key_hint VARCHAR(50) NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        last_used_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await query(`CREATE INDEX IF NOT EXISTS idx_chatbot_api_keys_company_id ON chatbot_api_keys(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_chatbot_api_keys_user_id ON chatbot_api_keys(user_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_chatbot_api_keys_key ON chatbot_api_keys(api_key);`);

    // 7. Subscriptions Table (Stripe & Plan Gating)
    await query(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        stripe_customer_id VARCHAR(255),
        stripe_subscription_id VARCHAR(255),
        plan_id VARCHAR(100) NOT NULL DEFAULT 'starter',
        plan_name VARCHAR(100) NOT NULL DEFAULT 'Starter Plan',
        amount INTEGER NOT NULL DEFAULT 1900,
        currency VARCHAR(10) NOT NULL DEFAULT 'usd',
        interval VARCHAR(20) NOT NULL DEFAULT 'month',
        status VARCHAR(50) NOT NULL DEFAULT 'inactive',
        current_period_start TIMESTAMP WITH TIME ZONE,
        current_period_end TIMESTAMP WITH TIME ZONE,
        cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_subscriptions_user_id ON subscriptions(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe_sub_id ON subscriptions(stripe_subscription_id);`);
    await query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_id VARCHAR(100) DEFAULT 'starter';`);
    await query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'inactive';`);
    await query(`ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMP WITH TIME ZONE;`);

    // 8. Payments Table (Transaction History & Invoices)
    await query(`
      CREATE TABLE IF NOT EXISTS payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        stripe_payment_intent_id VARCHAR(255),
        stripe_invoice_id VARCHAR(255),
        amount INTEGER NOT NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'usd',
        status VARCHAR(50) NOT NULL DEFAULT 'paid',
        plan_id VARCHAR(100),
        plan_name VARCHAR(100),
        receipt_url TEXT,
        invoice_pdf TEXT,
        failure_reason TEXT,
        paid_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_payments_created_at ON payments(created_at DESC);`);
    await query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_id VARCHAR(100);`);
    await query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS plan_name VARCHAR(100);`);

    // 9. AI Models Table (Multi-Model Hub with Encrypted API Keys)
    await query(`
      CREATE TABLE IF NOT EXISTS ai_models (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        provider VARCHAR(50) NOT NULL,
        model_name VARCHAR(150) NOT NULL,
        api_key_encrypted TEXT NOT NULL,
        key_hint VARCHAR(50) NOT NULL,
        base_url VARCHAR(255),
        temperature NUMERIC DEFAULT 0.7,
        max_tokens INTEGER DEFAULT 2048,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_ai_models_user_id ON ai_models(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_ai_models_provider ON ai_models(provider);`);

    // 10. Email Campaigns Table (Unipile Webhook Driven Automation)
    await query(`
      CREATE TABLE IF NOT EXISTS email_campaigns (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        webhook_token VARCHAR(255) UNIQUE NOT NULL,
        unipile_api_key_encrypted TEXT,
        unipile_key_hint VARCHAR(50),
        unipile_account_id VARCHAR(255),
        unipile_dsn VARCHAR(255),
        ai_model_id UUID REFERENCES ai_models(id) ON DELETE SET NULL,
        ai_model_name VARCHAR(150),
        ai_provider VARCHAR(50),
        ai_prompt TEXT NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        total_received INTEGER NOT NULL DEFAULT 0,
        total_replied INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_campaigns_user_id ON email_campaigns(user_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_campaigns_webhook_token ON email_campaigns(webhook_token);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_campaigns_status ON email_campaigns(status);`);

    // 11. Campaign Email Logs Table
    await query(`
      CREATE TABLE IF NOT EXISTS campaign_email_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        campaign_id UUID NOT NULL REFERENCES email_campaigns(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message_id VARCHAR(255),
        account_id VARCHAR(255),
        from_email VARCHAR(255),
        from_name VARCHAR(255),
        to_email VARCHAR(255),
        subject TEXT,
        snippet TEXT,
        body TEXT,
        reply_status VARCHAR(50) DEFAULT 'received',
        ai_generated_reply TEXT,
        ai_model_used VARCHAR(150),
        error_message TEXT,
        raw_payload JSONB,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_campaign_email_logs_campaign_id ON campaign_email_logs(campaign_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_campaign_email_logs_user_id ON campaign_email_logs(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_campaign_email_logs_created_at ON campaign_email_logs(created_at DESC);`);

    // 9. AI Model Health Logs Table (Hourly Checker & Latency telemetry)
    await query(`
      CREATE TABLE IF NOT EXISTS ai_model_health_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        model_id UUID NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status VARCHAR(50) NOT NULL DEFAULT 'healthy',
        latency_ms INTEGER DEFAULT 0,
        error_message TEXT,
        check_type VARCHAR(50) DEFAULT 'hourly_cron',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_health_logs_model_id ON ai_model_health_logs(model_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_health_logs_user_id ON ai_model_health_logs(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_health_logs_created_at ON ai_model_health_logs(created_at DESC);`);

    // 10. User Notifications Table (Health alerts and Push Events)
    await query(`
      CREATE TABLE IF NOT EXISTS user_notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(255) NOT NULL,
        message TEXT NOT NULL,
        type VARCHAR(50) DEFAULT 'health_alert' NOT NULL,
        severity VARCHAR(50) DEFAULT 'warning' NOT NULL,
        data JSONB,
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON user_notifications(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON user_notifications(created_at DESC);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON user_notifications(is_read);`);

    // 11. Company Users Table (Company-scoped RBAC members: owner, admin, employee)
    await query(`
      CREATE TABLE IF NOT EXISTS company_users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        name VARCHAR(255),
        email VARCHAR(255) NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL DEFAULT 'employee' CHECK (role IN ('owner', 'admin', 'employee')),
        status VARCHAR(50) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'disabled')),
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_users_company_id ON company_users(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_users_user_id ON company_users(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_users_email ON company_users(email);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_company_users_role ON company_users(role);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_company_users_company_email_unique ON company_users(company_id, LOWER(email));`);

    // 12. Teams Table
    await query(`
      CREATE TABLE IF NOT EXISTS teams (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_teams_company_id ON teams(company_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_teams_company_name_unique ON teams(company_id, LOWER(name));`);
    await query(`ALTER TABLE teams ADD COLUMN IF NOT EXISTS reply_goal_minutes INTEGER;`);

    // 13. Team Members Assignment Table
    await query(`
      CREATE TABLE IF NOT EXISTS team_members (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        company_user_id UUID NOT NULL REFERENCES company_users(id) ON DELETE CASCADE,
        role_in_team VARCHAR(50) NOT NULL DEFAULT 'member',
        assigned_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_members_team_id ON team_members(team_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_members_company_user_id ON team_members(company_user_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_unique_pair ON team_members(team_id, company_user_id);`);

    // 14. Connected Emails Table (Per-company Unipile email accounts managed by owner)
    await query(`
      CREATE TABLE IF NOT EXISTS connected_emails (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        label VARCHAR(255),
        email_address VARCHAR(255) NOT NULL,
        provider VARCHAR(50) NOT NULL DEFAULT 'unipile',
        unipile_account_id VARCHAR(255) NOT NULL,
        unipile_api_key_encrypted TEXT NOT NULL,
        unipile_key_hint VARCHAR(50) NOT NULL,
        unipile_dsn VARCHAR(255),
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_connected_emails_company_id ON connected_emails(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_connected_emails_user_id ON connected_emails(user_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_connected_emails_company_email_unique ON connected_emails(company_id, LOWER(email_address));`);

    // Ensure email_campaigns has connected_email & team routing columns
    await query(`ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS connected_email_id UUID REFERENCES connected_emails(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE email_campaigns ADD COLUMN IF NOT EXISTS connected_email_address VARCHAR(255);`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id) ON DELETE CASCADE;`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS channel VARCHAR(30) NOT NULL DEFAULT 'email';`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS external_chat_id VARCHAR(255);`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS tag VARCHAR(100);`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS assigned_to UUID;`);
    await query(`ALTER TABLE inbound_emails ADD COLUMN IF NOT EXISTS inbox_state VARCHAR(30) DEFAULT 'open';`);
    await query(`DELETE FROM inbound_emails WHERE COALESCE(from_email, '') = '' AND COALESCE(subject, '') IN ('', 'No Subject') AND COALESCE(snippet, '') = '' AND COALESCE(body, '') = '';`);
    await query(`
      DELETE FROM inbound_emails a
      USING inbound_emails b
      WHERE a.id > b.id
        AND a.user_id = b.user_id
        AND a.message_id IS NOT NULL
        AND a.message_id = b.message_id;
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_inbound_emails_user_msg_unique ON inbound_emails(user_id, message_id) WHERE message_id IS NOT NULL;`);
    await query(`ALTER TABLE campaign_email_logs ADD COLUMN IF NOT EXISTS tag VARCHAR(100);`);
    await query(`ALTER TABLE campaign_email_logs ADD COLUMN IF NOT EXISTS assigned_to UUID;`);
    await query(`ALTER TABLE campaign_email_logs ADD COLUMN IF NOT EXISTS inbox_state VARCHAR(30) DEFAULT 'open';`);
    await query(`DELETE FROM campaign_email_logs WHERE COALESCE(from_email, '') = '' AND COALESCE(subject, '') IN ('', 'No Subject') AND COALESCE(snippet, '') = '' AND COALESCE(body, '') = '';`);

    // 14b. Email Internal Notes & Comments Table
    await query(`
      CREATE TABLE IF NOT EXISTS email_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        mail_id UUID NOT NULL,
        author_id UUID NOT NULL,
        author_name VARCHAR(255),
        author_email VARCHAR(255),
        author_role VARCHAR(50) NOT NULL DEFAULT 'employee',
        note_type VARCHAR(20) NOT NULL DEFAULT 'note',
        content TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_notes_company_mail ON email_notes(company_id, mail_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_notes_created_at ON email_notes(created_at);`);

    // 14c. Per-Team-Member Email Read State Table (Gmail-style Read/Unread)
    await query(`
      CREATE TABLE IF NOT EXISTS email_reads (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        mail_id UUID NOT NULL,
        user_id UUID NOT NULL,
        read_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_email_reads_unique ON email_reads(company_id, mail_id, user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_email_reads_user_company ON email_reads(company_id, user_id);`);

    // 15. Unipile Accounts Table (Per-company Unipile credentials with KEYS_HASH encryption + SHA-256 hash)
    await query(`
      CREATE TABLE IF NOT EXISTS unipile_accounts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID REFERENCES users(id) ON DELETE SET NULL,
        account_name VARCHAR(255) NOT NULL,
        unipile_account_id VARCHAR(255) NOT NULL,
        unipile_dsn VARCHAR(255) NOT NULL,
        api_key_encrypted TEXT NOT NULL,
        api_key_hash VARCHAR(128) NOT NULL,
        api_key_hint VARCHAR(50) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_unipile_accounts_company_id ON unipile_accounts(company_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_unipile_accounts_company_account_unique ON unipile_accounts(company_id, unipile_account_id);`);
    await query(`ALTER TABLE unipile_accounts ALTER COLUMN unipile_account_id DROP NOT NULL;`);
    await query(`ALTER TABLE connected_emails ADD COLUMN IF NOT EXISTS unipile_account_ref_id UUID REFERENCES unipile_accounts(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE connected_emails ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES teams(id) ON DELETE SET NULL;`);
    await query(`ALTER TABLE connected_emails ADD COLUMN IF NOT EXISTS team_ids JSONB NOT NULL DEFAULT '[]'::jsonb;`);

    // 16. Refresh Tokens Table (3-Day Revocable Refresh Tokens with Rotation & Family Tracking)
    await query(`
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL,
        account_type VARCHAR(30) NOT NULL DEFAULT 'user',
        company_id UUID,
        token_hash VARCHAR(128) UNIQUE NOT NULL,
        family_id UUID NOT NULL,
        family_created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
        revoked_at TIMESTAMP WITH TIME ZONE,
        replaced_by_hash VARCHAR(128),
        ip_address VARCHAR(100),
        user_agent TEXT,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_refresh_tokens_token_hash ON refresh_tokens(token_hash);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family_id ON refresh_tokens(family_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at ON refresh_tokens(expires_at);`);
    await query(`ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS family_created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP;`);

    // 11. Trigger function for updated_at
    await query(`
      CREATE OR REPLACE FUNCTION update_updated_at_column()
      RETURNS TRIGGER AS $$
      BEGIN
          NEW.updated_at = CURRENT_TIMESTAMP;
          RETURN NEW;
      END;
      $$ LANGUAGE 'plpgsql';
    `);

    await query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_trigger WHERE tgname = 'trigger_users_updated_at'
        ) THEN
          CREATE TRIGGER trigger_users_updated_at
            BEFORE UPDATE ON users
            FOR EACH ROW
            EXECUTE FUNCTION update_updated_at_column();
        END IF;
      END
      $$;
    `);

    // 18. Owner Cron Jobs & Execution Logs
    await query(`
      CREATE TABLE IF NOT EXISTS cron_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        schedule_type VARCHAR(30) NOT NULL DEFAULT 'cron',
        cron_expression VARCHAR(100),
        interval_minutes INTEGER,
        run_at TIMESTAMP WITH TIME ZONE,
        timezone VARCHAR(100) NOT NULL DEFAULT 'UTC',
        action_type VARCHAR(50) NOT NULL DEFAULT 'email_report',
        target_type VARCHAR(30) NOT NULL DEFAULT 'owner',
        target_user_id UUID,
        target_email VARCHAR(255),
        target_name VARCHAR(255),
        connected_email_id UUID REFERENCES connected_emails(id) ON DELETE SET NULL,
        subject VARCHAR(500),
        message_template TEXT,
        data_scope VARCHAR(50) NOT NULL DEFAULT 'all',
        ai_enabled BOOLEAN NOT NULL DEFAULT true,
        ai_model_id UUID REFERENCES ai_models(id) ON DELETE SET NULL,
        ai_prompt TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'active',
        last_run_at TIMESTAMP WITH TIME ZONE,
        next_run_at TIMESTAMP WITH TIME ZONE,
        last_status VARCHAR(30),
        last_error TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_jobs_company_id ON cron_jobs(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_jobs_user_id ON cron_jobs(user_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_jobs_status_next_run ON cron_jobs(status, next_run_at);`);

    await query(`
      CREATE TABLE IF NOT EXISTS cron_job_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        cron_job_id UUID NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        status VARCHAR(30) NOT NULL,
        action_type VARCHAR(50) NOT NULL,
        ai_used BOOLEAN NOT NULL DEFAULT false,
        ai_model_used VARCHAR(120),
        recipient VARCHAR(255),
        output_preview TEXT,
        error_message TEXT,
        duration_ms INTEGER,
        executed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_job_logs_job_id ON cron_job_logs(cron_job_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_job_logs_company_id ON cron_job_logs(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_cron_job_logs_executed_at ON cron_job_logs(executed_at);`);

    // 19. Owner Webhook & Activity Audit Logs
    await query(`
      CREATE TABLE IF NOT EXISTS activity_audit_logs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
        user_id UUID,
        category VARCHAR(50) NOT NULL,
        action VARCHAR(100) NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'success',
        actor_name VARCHAR(255),
        actor_email VARCHAR(255),
        actor_role VARCHAR(50),
        target_id VARCHAR(255),
        summary TEXT NOT NULL,
        payload JSONB,
        error_message TEXT,
        retryable BOOLEAN NOT NULL DEFAULT false,
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_retried_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_company_id ON activity_audit_logs(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON activity_audit_logs(category);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_status ON activity_audit_logs(status);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON activity_audit_logs(created_at);`);

    // 20. Quick-Reply Templates & One-Click Macros
    await query(`
      CREATE TABLE IF NOT EXISTS reply_templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        created_by UUID,
        title VARCHAR(120) NOT NULL,
        shortcut VARCHAR(60),
        body TEXT NOT NULL,
        is_macro BOOLEAN NOT NULL DEFAULT FALSE,
        macro_tag VARCHAR(100),
        macro_assign_to UUID,
        macro_resolve BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_reply_templates_company_id ON reply_templates(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_reply_templates_is_macro ON reply_templates(is_macro);`);

    // 21. Visual If-Then Workflow Automation Rules
    await query(`
      CREATE TABLE IF NOT EXISTS workflow_rules (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        created_by UUID,
        name VARCHAR(160) NOT NULL,
        description TEXT,
        trigger_type VARCHAR(40) NOT NULL DEFAULT 'email_received',
        match_mode VARCHAR(10) NOT NULL DEFAULT 'all',
        conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
        actions JSONB NOT NULL DEFAULT '[]'::jsonb,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        priority INTEGER NOT NULL DEFAULT 100,
        executions_count INTEGER NOT NULL DEFAULT 0,
        last_triggered_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_workflow_rules_company_id ON workflow_rules(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_workflow_rules_trigger ON workflow_rules(trigger_type, is_active);`);

    // 22. Custom Roles & Granular Permissions
    await query(`
      CREATE TABLE IF NOT EXISTS custom_roles (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name VARCHAR(80) NOT NULL,
        slug VARCHAR(80) NOT NULL,
        description TEXT,
        color VARCHAR(30) NOT NULL DEFAULT 'indigo',
        permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_by UUID,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_custom_roles_company_id ON custom_roles(company_id);`);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_roles_company_slug_unique ON custom_roles(company_id, LOWER(slug));`);
    await query(`ALTER TABLE company_users ADD COLUMN IF NOT EXISTS custom_role_id UUID;`);

    // 23. Real-Time Team Chat Channels & Messages
    await query(`
      CREATE TABLE IF NOT EXISTS team_chat_channels (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name VARCHAR(120) NOT NULL,
        slug VARCHAR(120) NOT NULL,
        type VARCHAR(20) NOT NULL DEFAULT 'custom',
        team_id UUID REFERENCES teams(id) ON DELETE CASCADE,
        dm_user_a UUID,
        dm_user_b UUID,
        created_by UUID,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_chat_channels_company_id ON team_chat_channels(company_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_chat_channels_type ON team_chat_channels(company_id, type);`);

    await query(`
      CREATE TABLE IF NOT EXISTS team_chat_messages (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        channel_id UUID NOT NULL REFERENCES team_chat_channels(id) ON DELETE CASCADE,
        sender_id UUID NOT NULL,
        sender_name VARCHAR(255),
        sender_email VARCHAR(255),
        sender_role VARCHAR(50) NOT NULL DEFAULT 'employee',
        content TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_chat_messages_channel_id ON team_chat_messages(channel_id);`);
    await query(`CREATE INDEX IF NOT EXISTS idx_team_chat_messages_company_created ON team_chat_messages(company_id, created_at);`);

    // Fetch and print existing tables in database
    const tablesRes = await query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `);
    const tableNames = tablesRes.rows.map(r => r.table_name).join(', ');

    console.log(`\x1b[32m✔ Schema push complete! Verified tables in Aiven:\x1b[0m [ ${tableNames} ]`);
  } catch (err) {
    console.error('\x1b[31m✖ Schema push failed:\x1b[0m', err.message);
    throw err;
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  initDb()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

export default initDb;
