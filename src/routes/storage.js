import { Router } from 'express';
import mongoose from 'mongoose';
import { can } from '../middleware/auth.js';
import { env } from '../config/env.js';
import { cloudinaryStatus } from '../services/cloudinaryService.js';

const router = Router();

router.get('/status', can('organization.view'), async (req, res) => {
  if (env.cloudinaryConfigured) {
    const status = await cloudinaryStatus();
    return res.status(status.connected ? 200 : 503).json(status);
  }
  const mongoConnected = mongoose.connection?.readyState === 1;
  return res.status(mongoConnected ? 200 : 503).json({
    provider: 'mongodb_gridfs',
    configured: true,
    connected: mongoConnected
  });
});

export default router;
