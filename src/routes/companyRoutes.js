import express from 'express';
import {
  getMyCompany,
  createCompany,
  updateCompany,
  deleteCompany,
  uploadPolicy,
  getPolicies,
  getPolicyContent,
  deletePolicy,
} from '../controllers/companyController.js';
import { regenerateCompanyKey } from '../controllers/chatbotController.js';
import {
  getCompanyMembers,
  addCompanyMember,
  updateCompanyMember,
  deleteCompanyMember,
  getCompanyTeams,
  createCompanyTeam,
  updateCompanyTeam,
  deleteCompanyTeam,
  assignTeamMembers,
  removeTeamMember,
  assignTeamEmails,
  removeTeamEmail,
  getCompanyEmails,
  getCompanyEmailById,
  syncCompanyEmailsFromUnipile,
  getCompanyEmailNotes,
  addCompanyEmailNote,
  assignCompanyEmail,
  replyCompanyEmail,
  toggleCompanyEmailReadStatus,
  summarizeCompanyEmail,
  draftCompanyEmailReply,
  streamCompanyInboxEvents,
  updateCompanyEmailPresence,
  downloadCompanyEmailAttachment,
  getCompanyAnalytics,
} from '../controllers/memberTeamController.js';
import {
  getConnectedEmails,
  addConnectedEmail,
  updateConnectedEmail,
  deleteConnectedEmail,
} from '../controllers/connectedEmailController.js';
import {
  getUnipileAccounts,
  addUnipileAccount,
  updateUnipileAccount,
  testUnipileAccount,
  deleteUnipileAccount,
  fetchRemoteUnipileAccounts,
} from '../controllers/unipileAccountController.js';
import {
  getCronJobs,
  createCronJob,
  updateCronJob,
  deleteCronJob,
  runCronJobNow,
  getCronJobLogs,
} from '../controllers/cronJobController.js';
import {
  getCompanyAuditLogs,
  retryCompanyAuditLog,
} from '../controllers/auditLogController.js';
import {
  getReplyTemplates,
  createReplyTemplate,
  updateReplyTemplate,
  deleteReplyTemplate,
  applyEmailMacro,
} from '../controllers/replyTemplateController.js';
import {
  getWorkflowRules,
  createWorkflowRule,
  updateWorkflowRule,
  deleteWorkflowRule,
  runSlaWorkflowRules,
  testWorkflowRules,
} from '../controllers/workflowRuleController.js';
import {
  getCustomRoles,
  createCustomRole,
  updateCustomRole,
  deleteCustomRole,
} from '../controllers/customRoleController.js';
import { getCustomerCrmProfile } from '../controllers/customerCrmController.js';
import {
  getChatChannels,
  createChatChannel,
  getChatMessages,
  sendChatMessage,
  sendChatTyping,
  deleteChatChannel,
} from '../controllers/teamChatController.js';
import { verifyToken } from '../middleware/authMiddleware.js';
import { requireSubscription } from '../middleware/subscriptionMiddleware.js';
import { requireCompanyRole } from '../middleware/rbacMiddleware.js';
import { pdfUploadRateLimiter } from '../middleware/rateLimitMiddleware.js';

let upload = { single: () => (req, res, next) => next() };

try {
  const multerMod = await import('multer');
  const multer = multerMod.default || multerMod;
  const storage = multer.memoryStorage();
  upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });
} catch (err) {
  console.warn('[Multer] Multer not initialized yet. Run npm install in backend.');
}

const router = express.Router();

router.use(verifyToken);

router.get('/my', getMyCompany);
router.post('/', createCompany);
router.put('/:id', requireCompanyRole('owner', 'admin'), updateCompany);
router.delete('/:id', requireCompanyRole('owner'), deleteCompany);
router.post('/regenerate-key', requireSubscription, regenerateCompanyKey);

// Policies (Handles both multipart file upload and JSON) - requires paid plan to index into Pinecone
router.post('/policies', requireSubscription, pdfUploadRateLimiter, upload.single('file'), uploadPolicy);
router.get('/:company_id/policies', getPolicies);
router.get('/policies/:id/content', getPolicyContent);
router.delete('/policies/:id', deletePolicy);

// Company Members & RBAC Management
router.get('/:companyId/members', requireCompanyRole('owner', 'admin', 'employee'), getCompanyMembers);
router.post('/:companyId/members', requireCompanyRole('owner', 'admin'), addCompanyMember);
router.put('/:companyId/members/:memberId', requireCompanyRole('owner', 'admin'), updateCompanyMember);
router.delete('/:companyId/members/:memberId', requireCompanyRole('owner', 'admin'), deleteCompanyMember);

// Teams & Team Member Assignment
router.get('/:companyId/teams', requireCompanyRole('owner', 'admin', 'employee'), getCompanyTeams);
router.post('/:companyId/teams', requireCompanyRole('owner', 'admin'), createCompanyTeam);
router.put('/:companyId/teams/:teamId', requireCompanyRole('owner', 'admin'), updateCompanyTeam);
router.delete('/:companyId/teams/:teamId', requireCompanyRole('owner', 'admin'), deleteCompanyTeam);
router.post('/:companyId/teams/:teamId/members', requireCompanyRole('owner', 'admin'), assignTeamMembers);
router.delete('/:companyId/teams/:teamId/members/:companyUserId', requireCompanyRole('owner', 'admin'), removeTeamMember);
router.post('/:companyId/teams/:teamId/emails', requireCompanyRole('owner', 'admin'), assignTeamEmails);
router.delete('/:companyId/teams/:teamId/emails/:connectedEmailId', requireCompanyRole('owner', 'admin'), removeTeamEmail);

// Company & Team Incoming Mails (Accessible to owner, admin, and employee)
router.get('/:companyId/analytics', requireCompanyRole('owner', 'admin'), getCompanyAnalytics);
router.get('/:companyId/events', requireCompanyRole('owner', 'admin', 'employee'), streamCompanyInboxEvents);
router.post('/:companyId/emails/:mailId/presence', requireCompanyRole('owner', 'admin', 'employee'), updateCompanyEmailPresence);
router.get('/:companyId/emails/:mailId/attachments/:attachmentId', requireCompanyRole('owner', 'admin', 'employee'), downloadCompanyEmailAttachment);
router.get('/:companyId/emails', requireCompanyRole('owner', 'admin', 'employee'), getCompanyEmails);
router.post('/:companyId/emails/sync', requireCompanyRole('owner', 'admin', 'employee'), syncCompanyEmailsFromUnipile);
router.get('/:companyId/emails/:mailId', requireCompanyRole('owner', 'admin', 'employee'), getCompanyEmailById);
router.get('/:companyId/emails/:mailId/notes', requireCompanyRole('owner', 'admin', 'employee'), getCompanyEmailNotes);
router.post('/:companyId/emails/:mailId/notes', requireCompanyRole('owner', 'admin', 'employee'), addCompanyEmailNote);
router.patch('/:companyId/emails/:mailId/assign', requireCompanyRole('owner', 'admin', 'employee'), assignCompanyEmail);
router.patch('/:companyId/emails/:mailId/read', requireCompanyRole('owner', 'admin', 'employee'), toggleCompanyEmailReadStatus);
router.post('/:companyId/emails/:mailId/summarize', requireCompanyRole('owner', 'admin', 'employee'), summarizeCompanyEmail);
router.post('/:companyId/emails/:mailId/draft-reply', requireCompanyRole('owner', 'admin', 'employee'), draftCompanyEmailReply);
router.post('/:companyId/emails/:mailId/reply', requireCompanyRole('owner', 'admin', 'employee'), upload.array('attachments', 10), replyCompanyEmail);

// Connected Emails (Strictly Owner-only per company)
router.get('/:companyId/connected-emails', requireCompanyRole('owner'), getConnectedEmails);
router.post('/:companyId/connected-emails', requireCompanyRole('owner'), addConnectedEmail);
router.put('/:companyId/connected-emails/:emailId', requireCompanyRole('owner'), updateConnectedEmail);
router.delete('/:companyId/connected-emails/:emailId', requireCompanyRole('owner'), deleteConnectedEmail);

// Unipile Accounts (Strictly Owner-only per company)
router.get('/:companyId/unipile-accounts', requireCompanyRole('owner'), getUnipileAccounts);
router.post('/:companyId/unipile-accounts', requireCompanyRole('owner'), addUnipileAccount);
router.put('/:companyId/unipile-accounts/:accountId', requireCompanyRole('owner'), updateUnipileAccount);
router.post('/:companyId/unipile-accounts/:accountId/test', requireCompanyRole('owner'), testUnipileAccount);
router.get('/:companyId/unipile-accounts/:accountId/remote-accounts', requireCompanyRole('owner'), fetchRemoteUnipileAccounts);
router.delete('/:companyId/unipile-accounts/:accountId', requireCompanyRole('owner'), deleteUnipileAccount);

// Owner AI Cron Jobs & Scheduler (Strictly Owner-only per company)
router.get('/:companyId/cron-jobs', requireCompanyRole('owner'), getCronJobs);
router.post('/:companyId/cron-jobs', requireCompanyRole('owner'), createCronJob);
router.put('/:companyId/cron-jobs/:jobId', requireCompanyRole('owner'), updateCronJob);
router.delete('/:companyId/cron-jobs/:jobId', requireCompanyRole('owner'), deleteCronJob);
router.post('/:companyId/cron-jobs/:jobId/run', requireCompanyRole('owner'), runCronJobNow);
router.get('/:companyId/cron-jobs/:jobId/logs', requireCompanyRole('owner'), getCronJobLogs);

// Owner-only Webhook Delivery Monitor & Activity Audit Logs
router.get('/:companyId/audit-logs', requireCompanyRole('owner'), getCompanyAuditLogs);
router.post('/:companyId/audit-logs/:logId/retry', requireCompanyRole('owner'), retryCompanyAuditLog);

// Quick-Reply Templates & One-Click Macros
router.get('/:companyId/templates', requireCompanyRole('owner', 'admin', 'employee'), getReplyTemplates);
router.post('/:companyId/templates', requireCompanyRole('owner', 'admin'), createReplyTemplate);
router.put('/:companyId/templates/:templateId', requireCompanyRole('owner', 'admin'), updateReplyTemplate);
router.delete('/:companyId/templates/:templateId', requireCompanyRole('owner', 'admin'), deleteReplyTemplate);
router.post('/:companyId/emails/:mailId/apply-macro', requireCompanyRole('owner', 'admin', 'employee'), applyEmailMacro);

// Owner Visual If-Then Workflow Automation Rules
router.get('/:companyId/rules', requireCompanyRole('owner'), getWorkflowRules);
router.post('/:companyId/rules', requireCompanyRole('owner'), createWorkflowRule);
router.put('/:companyId/rules/:ruleId', requireCompanyRole('owner'), updateWorkflowRule);
router.delete('/:companyId/rules/:ruleId', requireCompanyRole('owner'), deleteWorkflowRule);
router.post('/:companyId/rules/run-sla', requireCompanyRole('owner'), runSlaWorkflowRules);
router.post('/:companyId/rules/test', requireCompanyRole('owner'), testWorkflowRules);

// Custom Roles & Granular Permissions (Owner manages; all members can read effective permissions)
router.get('/:companyId/roles', requireCompanyRole('owner', 'admin', 'employee'), getCustomRoles);
router.post('/:companyId/roles', requireCompanyRole('owner'), createCustomRole);
router.put('/:companyId/roles/:roleId', requireCompanyRole('owner'), updateCustomRole);
router.delete('/:companyId/roles/:roleId', requireCompanyRole('owner'), deleteCustomRole);

// Customer CRM Profile & Interaction Timeline
router.get('/:companyId/customers/profile', requireCompanyRole('owner', 'admin', 'employee'), getCustomerCrmProfile);

// Real-Time Team Chat (Channels, DMs, Messages, Typing)
router.get('/:companyId/chat/channels', requireCompanyRole('owner', 'admin', 'employee'), getChatChannels);
router.post('/:companyId/chat/channels', requireCompanyRole('owner', 'admin', 'employee'), createChatChannel);
router.get('/:companyId/chat/channels/:channelId/messages', requireCompanyRole('owner', 'admin', 'employee'), getChatMessages);
router.post('/:companyId/chat/channels/:channelId/messages', requireCompanyRole('owner', 'admin', 'employee'), sendChatMessage);
router.post('/:companyId/chat/channels/:channelId/typing', requireCompanyRole('owner', 'admin', 'employee'), sendChatTyping);
router.delete('/:companyId/chat/channels/:channelId', requireCompanyRole('owner', 'admin'), deleteChatChannel);

export default router;
