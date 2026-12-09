import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateUserAccess,
  findEmployeeForUser,
  getResignedPayslipViewDays,
  isEmployeeTerminatedOrDeleted,
  isPayslipReadOnlyRoute,
  isWithinResignedPayslipWindow,
  lockUsersForDeactivatedEmployees,
  resolveUserAccessState
} from '../src/utils/userAccountHelpers.js';

function makeInMemoryUsers(initialUsers) {
  const rows = initialUsers.map(u => ({ ...u }));
  const matches = (doc, filter = {}) => {
    if (filter._id) return String(doc._id) === String(filter._id);
    if (filter.employee_id?.$in) return filter.employee_id.$in.some(v => String(v) === String(doc.employee_id));
    if (filter.id?.$in) return filter.id.$in.some(v => String(v) === String(doc.id));
    return true;
  };
  return {
    rows,
    find(filter) {
      return { lean: async () => rows.filter(r => matches(r, filter)).map(r => ({ ...r })) };
    },
    async updateOne(filter, update) {
      const target = rows.find(r => matches(r, filter));
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(target, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) target[k] = Number(target[k] || 0) + v;
      }
      if (update.$unset) {
        for (const k of Object.keys(update.$unset)) delete target[k];
      }
      return { matchedCount: 1, modifiedCount: 1 };
    }
  };
}

function makeInMemoryEmployees(initialEmployees) {
  const rows = initialEmployees.map(e => ({ ...e }));
  const matches = (doc, filter = {}) => {
    if (filter.id?.$in) return filter.id.$in.some(v => String(v) === String(doc.id));
    if (filter.employee_code) return doc.employee_code === filter.employee_code;
    if (filter.$or) return filter.$or.some(c => matches(doc, c));
    return true;
  };
  return {
    rows,
    findOne(filter) {
      return { lean: async () => { const found = rows.find(r => matches(r, filter)); return found ? { ...found } : null; } };
    }
  };
}

function makeInMemorySettings(days = 0) {
  const state = { key: 'security_auth', company_id: 1, resigned_payslip_view_days: days };
  return {
    state,
    findOne(filter) {
      return {
        lean: async () => {
          if (filter?.key === 'security_auth') return { ...state };
          if (filter?.resigned_payslip_view_days) return { ...state };
          return null;
        }
      };
    }
  };
}

test('lockUsersForDeactivatedEmployees sets status=inactive, increments auth_version, logs audit, and protects super admin & acting admin', async () => {
  const UsersModel = makeInMemoryUsers([
    { _id: 'u1', id: 1, username: 'superadmin', employee_id: 101, is_super_admin: 1, status: 'active', auth_version: 2 },
    { _id: 'u2', id: 2, username: 'acting_admin', employee_id: 102, is_super_admin: 0, status: 'active', auth_version: 4 },
    { _id: 'u3', id: 3, username: 'nv_nghi', employee_id: 103, is_super_admin: 0, status: 'active', auth_version: 5 },
    { _id: 'u4', id: 4, username: 'nv_xoa', employee_id: 104, is_super_admin: 0, status: 'active', auth_version: 0 }
  ]);
  const audits = [];
  const req = { auth: { user: { _id: 'u2', id: 2, username: 'acting_admin' } } };

  const result = await lockUsersForDeactivatedEmployees(req, [101, 102, 103, 104], {
    reason: 'chuyển trạng thái resigned',
    UsersModel,
    auditFn: async (_req, entry) => { audits.push(entry); }
  });

  assert.equal(result.lockedCount, 2);
  assert.deepEqual(result.lockedUserIds, [3, 4]);

  // Super admin & acting admin untouched
  assert.equal(UsersModel.rows[0].status, 'active');
  assert.equal(UsersModel.rows[0].auth_version, 2);
  assert.equal(UsersModel.rows[1].status, 'active');
  assert.equal(UsersModel.rows[1].auth_version, 4);

  // Deactivated employees locked & auth_version incremented
  assert.equal(UsersModel.rows[2].status, 'inactive');
  assert.equal(UsersModel.rows[2].auth_version, 6);
  assert.equal(UsersModel.rows[2].auto_locked_reason, 'employee_status');
  assert.equal(UsersModel.rows[3].status, 'inactive');
  assert.equal(UsersModel.rows[3].auth_version, 1);

  // One AuditLogs entry per automatic lock
  assert.equal(audits.length, 2);
  assert.equal(audits[0].action, 'auto_lock');
  assert.equal(audits[0].recordId, 3);
  assert.equal(audits[0].newValues.auth_version, 6);
  assert.equal(audits[1].recordId, 4);
  assert.equal(audits[1].newValues.auth_version, 1);
});

test('isEmployeeTerminatedOrDeleted & resolveUserAccessState block resigned, terminated, inactive, and soft-deleted employees when resigned_payslip_view_days=0', async () => {
  const now = new Date('2026-12-07T10:00:00Z');
  const recentResignedAt = new Date('2026-12-05T10:00:00Z');

  const employees = [
    { id: 10, employment_status: 'resigned', resigned_at: recentResignedAt, deleted_at: null },
    { id: 11, employment_status: 'terminated', resigned_at: recentResignedAt, deleted_at: null },
    { id: 12, employment_status: 'inactive', resigned_at: recentResignedAt, deleted_at: null },
    { id: 13, employment_status: 'active', deleted_at: recentResignedAt }
  ];
  const EmployeesModel = makeInMemoryEmployees(employees);
  const SettingsModel = makeInMemorySettings(0);

  assert.equal(await getResignedPayslipViewDays({ SystemSettingsModel: SettingsModel }), 0);

  for (const emp of employees) {
    assert.equal(isEmployeeTerminatedOrDeleted(emp), true);
    const user = { _id: `u${emp.id}`, id: emp.id, employee_id: emp.id, status: 'active', auth_version: 0, is_super_admin: 0 };

    // Blocked on login/refresh/session, requireAuth general routes, AND payslip GET when days=0
    for (const routeFlag of ['session', false, true]) {
      const access = await resolveUserAccessState(user, {
        isPayslipGetRoute: routeFlag,
        EmployeesModel,
        SystemSettingsModel: SettingsModel,
        now
      });
      assert.equal(access.allowed, false);
      assert.equal(access.payslipOnly, false);
    }
  }

  // Soft-deleted employee without legacy numeric id is still resolved via legacySeedIdentity employee_code fallback
  const migratedDeletedModel = makeInMemoryEmployees([
    { employee_code: 'TH79-NV0005', employment_status: 'active', deleted_at: recentResignedAt }
  ]);
  const foundMigrated = await findEmployeeForUser({ employee_id: 5 }, { EmployeesModel: migratedDeletedModel });
  assert.equal(foundMigrated?.employee_code, 'TH79-NV0005');
  const migratedAccess = await resolveUserAccessState(
    { id: 55, employee_id: 5, status: 'active', is_super_admin: 0 },
    { isPayslipGetRoute: 'session', EmployeesModel: migratedDeletedModel, SystemSettingsModel: SettingsModel, now }
  );
  assert.equal(migratedAccess.allowed, false);
});

test('returning to work keeps user locked until admin manually reactivates', async () => {
  const EmployeesModel = makeInMemoryEmployees([
    { id: 30, employment_status: 'active', deleted_at: null }
  ]);
  const SettingsModel = makeInMemorySettings(30);
  const autoLockedUser = {
    _id: 'u30',
    id: 30,
    employee_id: 30,
    status: 'inactive',
    auto_locked_reason: 'employee_status',
    auth_version: 2,
    is_super_admin: 0
  };

  // Even with resigned_payslip_view_days = 30, returning employee has inactive user -> stays locked!
  for (const routeFlag of ['session', true, false]) {
    const access = await resolveUserAccessState(autoLockedUser, {
      isPayslipGetRoute: routeFlag,
      EmployeesModel,
      SystemSettingsModel: SettingsModel
    });
    assert.equal(access.allowed, false);
  }

  // After admin manually reactivates on /system (status = 'active')
  const reactivatedUser = { ...autoLockedUser, status: 'active', auto_locked_reason: null };
  const afterReactivate = await resolveUserAccessState(reactivatedUser, {
    isPayslipGetRoute: false,
    EmployeesModel,
    SystemSettingsModel: SettingsModel
  });
  assert.equal(afterReactivate.allowed, true);
  assert.equal(afterReactivate.payslipOnly, false);
});

test('resigned_payslip_view_days > 0 allows read-only payslip GET within window and blocks everything else or expired window', async () => {
  const now = new Date('2026-12-07T10:00:00Z');
  const withinWindowEmp = { id: 40, employment_status: 'resigned', resigned_at: new Date('2026-12-01T10:00:00Z'), deleted_at: null };
  const expiredEmp = { id: 41, employment_status: 'resigned', resigned_at: new Date('2026-10-01T10:00:00Z'), deleted_at: null };

  assert.equal(isWithinResignedPayslipWindow(withinWindowEmp, 15, now), true);
  assert.equal(isWithinResignedPayslipWindow(expiredEmp, 15, now), false);

  const autoLockedUser = {
    _id: 'u40',
    id: 40,
    employee_id: 40,
    status: 'inactive',
    auto_locked_reason: 'employee_status',
    auth_version: 3,
    is_super_admin: 0
  };

  // Session (login / refresh / session) allowed in payslipOnly mode
  const sessionAllowed = evaluateUserAccess(autoLockedUser, {
    isPayslipGetRoute: 'session',
    employee: withinWindowEmp,
    resignedPayslipViewDays: 15,
    now
  });
  assert.equal(sessionAllowed.allowed, true);
  assert.equal(sessionAllowed.payslipOnly, true);

  // Read-only GET /api/payroll/my allowed within window
  assert.equal(isPayslipReadOnlyRoute({ method: 'GET', originalUrl: '/api/payroll/my?month=11' }), true);
  const allowedGet = evaluateUserAccess(autoLockedUser, {
    isPayslipGetRoute: isPayslipReadOnlyRoute({ method: 'GET', originalUrl: '/api/payroll/my' }),
    employee: withinWindowEmp,
    resignedPayslipViewDays: 15,
    now
  });
  assert.equal(allowedGet.allowed, true);
  assert.equal(allowedGet.payslipOnly, true);

  // POST confirm/dispute payslip blocked
  assert.equal(isPayslipReadOnlyRoute({ method: 'POST', originalUrl: '/api/payroll/my/1/confirm' }), false);
  const blockedPost = evaluateUserAccess(autoLockedUser, {
    isPayslipGetRoute: isPayslipReadOnlyRoute({ method: 'POST', originalUrl: '/api/payroll/my/1/confirm' }),
    employee: withinWindowEmp,
    resignedPayslipViewDays: 15,
    now
  });
  assert.equal(blockedPost.allowed, false);

  // Non-payslip GET routes blocked
  for (const url of ['/api/employees', '/api/self-service/me', '/api/leave/my', '/api/auth/me']) {
    assert.equal(isPayslipReadOnlyRoute({ method: 'GET', originalUrl: url }), false);
    const blocked = evaluateUserAccess(autoLockedUser, {
      isPayslipGetRoute: isPayslipReadOnlyRoute({ method: 'GET', originalUrl: url }),
      employee: withinWindowEmp,
      resignedPayslipViewDays: 15,
      now
    });
    assert.equal(blocked.allowed, false);
  }

  // Expired window blocked even for GET /api/payroll/my
  const blockedExpired = evaluateUserAccess(autoLockedUser, {
    isPayslipGetRoute: true,
    employee: expiredEmp,
    resignedPayslipViewDays: 15,
    now
  });
  assert.equal(blockedExpired.allowed, false);

  // Manually locked user blocked even within window
  const manuallyLockedUser = { ...autoLockedUser, manual_locked: true, status: 'locked' };
  const blockedManual = evaluateUserAccess(manuallyLockedUser, {
    isPayslipGetRoute: true,
    employee: withinWindowEmp,
    resignedPayslipViewDays: 15,
    now
  });
  assert.equal(blockedManual.allowed, false);
});

test('Super Admin linked to resigned/deleted employee is not locked out unless user account itself is inactive', () => {
  const superUser = { _id: 'u1', id: 1, employee_id: 99, is_super_admin: 1, status: 'active' };
  const deletedEmp = { id: 99, employment_status: 'inactive', deleted_at: new Date() };
  const access = evaluateUserAccess(superUser, {
    isPayslipGetRoute: false,
    employee: deletedEmp,
    resignedPayslipViewDays: 0
  });
  assert.equal(access.allowed, true);
  assert.equal(access.payslipOnly, false);
});


test('POST /login accepts a valid bcrypt password and rejects a wrong one (regression: passwordMatches was missing)', async () => {
  const [{ default: express }, { default: bcrypt }, { createAuthRouter }, { createServer }] = await Promise.all([
    import('express'),
    import('bcryptjs'),
    import('../src/routes/auth.js'),
    import('node:http')
  ]);
  const user = { _id: 'u1', id: 1, username: 'admin', status: 'active', auth_version: 0, password_hash: await bcrypt.hash('Secret123', 4) };
  const UsersModel = {
    findOne: () => ({ lean: async () => ({ ...user }) }),
    updateOne: async () => ({ matchedCount: 1 })
  };
  const router = createAuthRouter({
    UsersModel,
    jwtSecret: 'test-secret',
    permissionSnapshotFn: async () => ({ user: { ...user }, roles: [], permissions: [], isSuperAdmin: false }),
    auditFn: async () => {},
    resolveUserAccessStateFn: async () => ({ allowed: true, payslipOnly: false })
  });
  const app = express();
  app.use(express.json());
  app.use('/', router);
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const post = password => fetch(`http://127.0.0.1:${server.address().port}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'admin', password })
    });
    const ok = await post('Secret123');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).user.username, 'admin');
    const cookies = ok.headers.getSetCookie().join(';');
    assert.match(cookies, /th79_token=/);
    assert.match(cookies, /th79_refresh=/);
    assert.equal((await post('wrong-pass')).status, 401);
  } finally {
    server.close();
  }
});