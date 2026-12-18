import express from 'express';
import { getBills, createBill, getBill, updateBill, getBillStats, getTodayAnalytics, getMonthAnalytics, getPeriodAnalytics, getGstReport, deleteBill, markBillAsPrinted, markTableBillsAsPrinted, claimPrint, releasePrint, setBillPayment } from '../controllers/billController.js';
import { authMiddleware } from '../middleware/auth.js';
import { requirePlan, requireFeature } from '../utils/planEntitlements.js';

const router = express.Router();

router.use(authMiddleware);
// yearly plans: an account that must buy a plan first cannot bill yet (utils/planEntitlements.js)
router.use(requirePlan({ reads: true }));
router.get('/', getBills);
router.post('/', createBill);
router.get('/stats', getBillStats);
router.get('/analytics/today', getTodayAnalytics);
router.get('/analytics/month', getMonthAnalytics);
router.get('/analytics/period', getPeriodAnalytics);
router.get('/gst-report', getGstReport);
router.post('/print-claim', claimPrint);
router.post('/print-release', releasePrint);
router.post('/print-table/:tableNumber', markTableBillsAsPrinted);
router.post('/:id/print', markBillAsPrinted);
router.patch('/:id/payment', setBillPayment);
router.get('/:id', getBill);
router.put('/:id', updateBill);
router.delete('/:id', deleteBill);

export default router;