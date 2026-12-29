/**
 * Single source of truth for granular platform module permissions.
 */
export const PERMISSION_MODULES = [
  {
    key: 'overview',
    label: 'Overview',
    group: 'Workspace',
    description: 'View dashboard overview and summary metrics',
  },
  {
    key: 'inbox',
    label: 'Team Inbox (View & Reply)',
    group: 'Inbox & Support',
    description: 'Read incoming emails, add internal notes, and send replies',
  },
  {
    key: 'inbox_manage',
    label: 'Team Inbox Management',
    group: 'Inbox & Support',
    description: 'Assign conversations, update status, apply tags, and manage templates/macros',
  },
  {
    key: 'analytics',
    label: 'Team & SLA Analytics',
    group: 'Inbox & Support',
    description: 'View SLA compliance, response times, resolution volume, and busiest hours',
  },
  {
    key: 'company',
    label: 'Company Profile & Policies',
    group: 'Organization',
    description: 'Edit company details and manage Pinecone policy knowledge base documents',
  },
  {
    key: 'members',
    label: 'Members & Teams',
    group: 'Organization',
    description: 'Add/edit team members, create teams, and manage team assignments',
  },
  {
    key: 'roles',
    label: 'Roles & Permissions',
    group: 'Organization',
    description: 'View custom role definitions and granular access controls',
  },
  {
    key: 'connected_emails',
    label: 'Connected Emails & Unipile',
    group: 'Integrations',
    description: 'Manage Unipile credentials, email mailboxes, and multi-team routing',
  },
  {
    key: 'campaigns',
    label: 'Email Campaigns',
    group: 'Automation',
    description: 'Create and manage AI email campaigns and webhook prompts',
  },
  {
    key: 'chatbot',
    label: 'Website Chatbot',
    group: 'Automation',
    description: 'Configure embed scripts, chatbot API keys, and test RAG responses',
  },
  {
    key: 'ai_models',
    label: 'AI Models',
    group: 'Developer',
    description: 'Add, edit, test, and delete LLM provider API keys',
  },
  {
    key: 'cron_jobs',
    label: 'Cron Jobs & AI Scheduler',
    group: 'Automation',
    description: 'Schedule automated reports, reminders, and AI tasks',
  },
  {
    key: 'automation_rules',
    label: 'Automation Rules (If-Then)',
    group: 'Automation',
    description: 'Build and run keyword routing, SLA escalation, and VIP tagging rules',
  },
  {
    key: 'audit_logs',
    label: 'Webhook & Audit Logs',
    group: 'Developer',
    description: 'Inspect incoming webhooks, AI executions, and team activity logs',
  },
  {
    key: 'billing',
    label: 'Billing & Plans',
    group: 'Administration',
    description: 'View subscription plans, invoices, and payment history',
  },
];

export const ALL_PERMISSION_KEYS = PERMISSION_MODULES.map((m) => m.key);

export const buildAllPermissionsMap = (value = true) =>
  Object.fromEntries(ALL_PERMISSION_KEYS.map((k) => [k, value]));

export const DEFAULT_ROLE_PERMISSIONS = {
  owner: buildAllPermissionsMap(true),
  admin: {
    ...buildAllPermissionsMap(true),
    roles: false,
    billing: false,
    audit_logs: false,
  },
  employee: {
    ...buildAllPermissionsMap(false),
    overview: true,
    inbox: true,
  },
};

export const ROLE_STARTER_PRESETS = [
  {
    name: 'Billing Manager',
    color: 'emerald',
    description: 'Full access to subscription plans, invoices, and analytics with no access to developer keys.',
    permissions: {
      ...buildAllPermissionsMap(false),
      overview: true,
      billing: true,
      analytics: true,
    },
  },
  {
    name: 'Support Lead',
    color: 'indigo',
    description: 'Leads Team Inbox operations, SLA analytics, chatbot, and team assignments.',
    permissions: {
      ...buildAllPermissionsMap(false),
      overview: true,
      inbox: true,
      inbox_manage: true,
      analytics: true,
      chatbot: true,
      members: true,
    },
  },
  {
    name: 'Read-Only Auditor',
    color: 'amber',
    description: 'Visibility into overview, SLA analytics, inbox threads, and webhook/activity audit logs.',
    permissions: {
      ...buildAllPermissionsMap(false),
      overview: true,
      analytics: true,
      audit_logs: true,
      inbox: true,
    },
  },
];

export function sanitizePermissionsMap(raw) {
  const out = buildAllPermissionsMap(false);
  if (!raw || typeof raw !== 'object') return out;
  for (const key of ALL_PERMISSION_KEYS) {
    out[key] = Boolean(raw[key]);
  }
  return out;
}
