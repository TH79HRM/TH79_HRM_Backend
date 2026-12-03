import { Router } from 'express';
import { can } from '../middleware/auth.js';
import { cloudinaryStatus } from '../services/cloudinaryService.js';

const router = Router();

router.get('/status', can('organization.view'), async (req, res) => {
  const status = await cloudinaryStatus();
  res.status(status.connected ? 200 : 503).json(status);
});

export default router;
