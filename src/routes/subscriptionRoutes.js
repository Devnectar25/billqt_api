import express from 'express';
import { createSubscription, createPaymentOrder, getPaymentOrderStatus, getUserSubscriptions, getAllSubscriptions, claimOnboardingReward, consumePrint } from '../controllers/subscriptionController.js';
import { getPublicPlans } from '../controllers/planController.js';
import { optionalAuth, authMiddleware } from '../middleware/auth.js';
import { adminAuthMiddleware, adminCan } from '../middleware/adminAuth.js';

const router = express.Router();

// Public plans endpoint (returns active time-based and print-based plans)
router.get('/plans', getPublicPlans);

// Claim 10 free prints onboarding reward (one-time duplicate-safe)
router.post('/claim-onboarding-reward', authMiddleware, claimOnboardingReward);
router.post('/complete-onboarding', authMiddleware, claimOnboardingReward);

// Deduct 1 print credit on actual print operation
router.post('/consume-print', authMiddleware, consumePrint);

// Phone app payments: the server opens a Razorpay order for a pack (price decided here), then the pack is confirmed as below
router.post('/order', authMiddleware, createPaymentOrder);
// Has the money for that order arrived? (QR code and UPI app payments)
router.get('/order/:orderId/status', authMiddleware, getPaymentOrderStatus);

// Pack purchase: signed-in users only, and the payment is verified with Razorpay before any prints are granted
router.post('/', authMiddleware, createSubscription);

// Logged-in user's subscriptions
router.get('/my', authMiddleware, getUserSubscriptions);

// Admin view of all subscriptions
router.get('/all', adminAuthMiddleware, adminCan('plan_buyers'), getAllSubscriptions);

export default router;
