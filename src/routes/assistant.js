import { Router } from 'express';
import { anyPermission } from '../middleware/auth.js';
import { assistantQuery } from '../services/assistantService.js';

const router = Router();

router.post('/query', anyPermission('dashboard.view', 'employee.view'), async (req, res, next) => {
  try {
    res.json(await assistantQuery(req.body?.query || '', req.auth));
  } catch (error) { next(error); }
});

export default router;
