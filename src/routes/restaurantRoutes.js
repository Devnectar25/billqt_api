import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requirePlan, requireFeature } from '../utils/planEntitlements.js';
import { getTables, updateTable, resetTable, resetAllTables, releaseOldTables, setupTables, setTableCleaning } from '../controllers/restaurantTableController.js';

const router = express.Router();

router.use(authMiddleware);
router.use(requirePlan({ reads: true }));

// Supports both direct paths and sub-paths
router.get('/', getTables);
router.get('/tables', getTables);

router.put('/:id', updateTable);
router.put('/tables/:id', updateTable);

router.post('/reset-all', resetAllTables);
router.post('/tables/reset-all', resetAllTables);

// a new day: tables still holding yesterday's orders become available
router.post('/release-old', releaseOldTables);
router.post('/tables/release-old', releaseOldTables);

router.post('/reset/:id', resetTable);
router.post('/:id/cleaning', setTableCleaning);
router.post('/tables/:id/cleaning', setTableCleaning);
router.post('/tables/reset/:id', resetTable);

router.post('/setup', setupTables);
router.post('/tables/setup', setupTables);

export default router;
