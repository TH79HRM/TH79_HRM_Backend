import { Router } from 'express';
import { AuditLogs, Users, Employees } from '../models/raw.js';
import { can } from '../middleware/auth.js';
import { idVariants } from '../utils/legacyId.js';
import { hydrateLegacyIds } from '../utils/legacySeedIdentity.js';

const router = Router();

router.get('/', can('audit.view'), async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
  const logs = await AuditLogs.find({}).sort({ id: -1 }).limit(limit).lean();
  const userIds = [...new Set(logs.map(x => x.user_id).filter(Boolean).flatMap(idVariants))];
  const employeeIds = [...new Set(logs.map(x => x.employee_id).filter(Boolean).flatMap(idVariants))];

  const [rawUsers, rawEmployees] = await Promise.all([
    userIds.length ? Users.find({ id: { $in: userIds } }).select({ id: 1, username: 1 }).lean() : [],
    employeeIds.length ? Employees.find({ id: { $in: employeeIds } }).select({ id: 1, full_name: 1 }).lean() : []
  ]);

  const users = hydrateLegacyIds('users', rawUsers);
  const employees = hydrateLegacyIds('employees', rawEmployees);
  const um = new Map(users.map(x => [Number(x.id), x]));
  const em = new Map(employees.map(x => [Number(x.id), x]));

  res.json({
    items: logs.map(x => ({
      ...x,
      user_name: um.get(Number(x.user_id))?.username || null,
      employee_name: em.get(Number(x.employee_id))?.full_name || null
    }))
  });
});

export default router;
