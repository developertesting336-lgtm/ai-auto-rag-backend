import express from 'express';
import {
  register,
  login,
  refreshAccessToken,
  logoutUser,
  getMe,
  updateProfile,
  changePassword,
} from '../controllers/authController.js';
import { verifyToken } from '../middleware/authMiddleware.js';
import {
  loginRateLimiter,
  signupRateLimiter,
  passwordChangeRateLimiter,
  refreshRateLimiter,
} from '../middleware/rateLimitMiddleware.js';

const router = express.Router();

// Public authentication routes (rate limited)
router.post('/register', signupRateLimiter, register);
router.post('/login', loginRateLimiter, login);
router.post('/refresh', refreshRateLimiter, refreshAccessToken);
router.post('/logout', logoutUser);

// Protected routes (requires Bearer token)
router.get('/me', verifyToken, getMe);
router.put('/profile', verifyToken, updateProfile);
router.put('/change-password', verifyToken, passwordChangeRateLimiter, changePassword);

export default router;
