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
  deleteCompanyTeam,
  assignTeamMembers,
  removeTeamMember,
} from '../controllers/memberTeamController.js';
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
router.delete('/:companyId/teams/:teamId', requireCompanyRole('owner', 'admin'), deleteCompanyTeam);
router.post('/:companyId/teams/:teamId/members', requireCompanyRole('owner', 'admin'), assignTeamMembers);
router.delete('/:companyId/teams/:teamId/members/:companyUserId', requireCompanyRole('owner', 'admin'), removeTeamMember);

export default router;
