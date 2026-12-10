import { randomBytes } from 'crypto';
import { idVariants } from './legacyId.js';
import { legacyIdentityById } from './legacySeedIdentity.js';

const PASSWORD_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789@#';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DEACTIVATED_EMPLOYEE_STATUSES = new Set(['resigned', 'terminated', 'inactive']);
export const DEFAULT_RESIGNED_PAYSLIP_VIEW_DAYS = 0;

/**
 * Generate a readable, cryptographically random initial password (12 chars, guaranteed mixed classes).
 */
export function generateInitialPassword(length = 12) {
  const targetLen = Math.max(8, Math.min(72, Number(length) || 12));
  const bytes = randomBytes(targetLen + 4);
  const chars = [];
  for (let i = 0; i < targetLen; i++) {
    chars.push(PASSWORD_CHARSET[bytes[i] % PASSWORD_CHARSET.length]);
  }
  // Ensure at least 1 uppercase, 1 lowercase, and 1 digit
  chars[0] = 'ABCDEFGHJKLMNPQRSTUVWXYZ'[bytes[targetLen] % 24];
  chars[1] = 'abcdefghijkmnpqrstuvwxyz'[bytes[targetLen + 1] % 24];
  chars[2] = '23456789'[bytes[targetLen + 2] % 8];
  return chars.join('');
}

export function resolveAccountTypeLabel(user = {}, roles = []) {
  if (Number(user?.is_super_admin) === 1 || user?.is_super_admin === true) {
    return 'Super Admin';
  }
  const roleList = Array.isArray(roles) && roles.length ? roles : (Array.isArray(user?.roles) ? user.roles : []);
  const isAdminRole = roleList.some(r =>
    /admin|quản trị|system/i.test(`${r?.role_code || ''} ${r?.role_name || ''}`)
  );
  return isAdminRole ? 'Admin' : 'Nhân viên';
}

export function isSuperAdminUser(user) {
  return Boolean(user && (Number(user.is_super_admin) === 1 || user.is_super_admin === true));
}

export function isUserActiveStatus(user) {
  return Boolean(
    user && (user.status === undefined || user.status === null || ['active', '1', 1, true].includes(user.status))
  );
}

export function isSameUserAccount(a, b) {
  if (!a || !b) return false;
  if (a._id && b._id && String(a._id) === String(b._id)) return true;
  if (a.id !== undefined && a.id !== null && a.id !== '' && b.id !== undefined && b.id !== null && b.id !== '') {
    return String(a.id) === String(b.id);
  }
  return false;
}

export function isEmployeeTerminatedOrDeleted(employee) {
  if (!employee) return false;
  if (employee.deleted_at !== null && employee.deleted_at !== undefined) return true;
  const status = String(employee.employment_status || '').trim().toLowerCase();
  return DEACTIVATED_EMPLOYEE_STATUSES.has(status);
}

export function isPayslipReadOnlyRoute(req) {
  if (String(req?.method || '').toUpperCase() !== 'GET') return false;
  const rawUrl = String(req?.originalUrl || `${req?.baseUrl || ''}${req?.path || ''}` || req?.url || '');
  const pathOnly = rawUrl.split('?')[0];
  return /^\/(?:api\/)?payroll\/my(?:\/.*)?$/i.test(pathOnly)
    || /^\/(?:api\/)?payroll\/periods\/[^/]+\/items\/[^/]+\/payslip$/i.test(pathOnly);
}

export function isWithinResignedPayslipWindow(employee, viewDays, now = new Date()) {
  const days = Number(viewDays);
  if (!Number.isFinite(days) || days <= 0 || !employee) return false;
  const anchor = employee.resigned_at
    || employee.terminated_at
    || employee.termination_date
    || employee.deleted_at
    || employee.updated_at;
  if (!anchor) return false;
  const anchorMs = new Date(anchor).getTime();
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(anchorMs) || !Number.isFinite(nowMs)) return false;
  const elapsedMs = nowMs - anchorMs;
  return elapsedMs <= days * MS_PER_DAY;
}

export function evaluateUserAccess(
  user,
  { isPayslipGetRoute = false, employee = null, resignedPayslipViewDays = DEFAULT_RESIGNED_PAYSLIP_VIEW_DAYS, now = new Date() } = {}
) {
  if (!user) return { allowed: false, payslipOnly: false, reason: 'missing_user' };

  const userActive = isUserActiveStatus(user);
  if (isSuperAdminUser(user)) {
    return { allowed: userActive, payslipOnly: false, reason: userActive ? 'super_admin' : 'inactive_user' };
  }

  const hasEmployeeLink = user.employee_id !== null && user.employee_id !== undefined && user.employee_id !== '';
  if (hasEmployeeLink && isEmployeeTerminatedOrDeleted(employee)) {
    const statusText = String(user.status || '').trim().toLowerCase();
    const manuallyLocked = user.manual_locked === true || ['locked', 'disabled'].includes(statusText);
    if (
      !manuallyLocked
      && (userActive || statusText === 'inactive')
      && isWithinResignedPayslipWindow(employee, resignedPayslipViewDays, now)
    ) {
      if (isPayslipGetRoute === true || isPayslipGetRoute === 'session') {
        return { allowed: true, payslipOnly: true, reason: 'resigned_payslip_window' };
      }
      return { allowed: false, payslipOnly: false, reason: 'resigned_route_blocked' };
    }
    return { allowed: false, payslipOnly: false, reason: 'resigned_blocked' };
  }

  return { allowed: userActive, payslipOnly: false, reason: userActive ? 'active' : 'inactive_user' };
}

export async function getResignedPayslipViewDays({ SystemSettingsModel = null } = {}) {
  try {
    const Settings = SystemSettingsModel || (await import('../models/raw.js')).rawModel('system_settings');
    const doc = (await Settings.findOne({ key: 'security_auth' }).lean())
      || (await Settings.findOne({ resigned_payslip_view_days: { $exists: true } }).lean());
    const days = Number(doc?.resigned_payslip_view_days);
    return Number.isFinite(days) && days > 0 ? Math.floor(days) : DEFAULT_RESIGNED_PAYSLIP_VIEW_DAYS;
  } catch {
    return DEFAULT_RESIGNED_PAYSLIP_VIEW_DAYS;
  }
}

export async function findEmployeeForUser(user, { EmployeesModel = null } = {}) {
  const empId = user?.employee_id;
  if (empId === null || empId === undefined || empId === '') return null;
  const Model = EmployeesModel || (await import('../models/raw.js')).Employees;
  const variants = idVariants(empId);
  const identity = /^\d+$/.test(String(empId)) ? legacyIdentityById('employees', Number(empId)) : null;
  const clauses = [];
  if (variants.length) clauses.push({ id: { $in: variants } });
  if (identity?.employee_code) clauses.push({ employee_code: identity.employee_code });
  if (!clauses.length) return null;
  const filter = clauses.length === 1 ? clauses[0] : { $or: clauses };
  return Model.findOne(filter).lean();
}

export async function resolveUserAccessState(
  user,
  { isPayslipGetRoute = false, EmployeesModel = null, SystemSettingsModel = null, now = new Date() } = {}
) {
  if (!user) return { allowed: false, payslipOnly: false, reason: 'missing_user' };
  if (isSuperAdminUser(user)) {
    return evaluateUserAccess(user, { isPayslipGetRoute, now });
  }
  const employee = await findEmployeeForUser(user, { EmployeesModel });
  if (!isEmployeeTerminatedOrDeleted(employee)) {
    return evaluateUserAccess(user, { isPayslipGetRoute, employee, now });
  }
  const resignedPayslipViewDays = await getResignedPayslipViewDays({ SystemSettingsModel });
  return evaluateUserAccess(user, { isPayslipGetRoute, employee, resignedPayslipViewDays, now });
}

export async function lockUsersForDeactivatedEmployees(
  req,
  employeeIds = [],
  { reason = 'nghỉ việc hoặc bị xóa mềm', UsersModel = null, auditFn = null, now = new Date() } = {}
) {
  const variants = [...new Set((Array.isArray(employeeIds) ? employeeIds : [employeeIds]).flatMap(idVariants))];
  if (!variants.length) return { lockedCount: 0, lockedUserIds: [] };

  const UsersColl = UsersModel || (await import('../models/raw.js')).Users;
  const writeAudit = auditFn || (await import('../services/auditService.js')).audit;

  const linkedUsers = await UsersColl.find({ employee_id: { $in: variants } }).lean();
  const lockedUserIds = [];

  for (const target of linkedUsers) {
    if (isSuperAdminUser(target)) continue;
    if (isSameUserAccount(target, req?.auth?.user)) continue;

    const currentStatus = String(target.status || '').trim().toLowerCase();
    if (currentStatus === 'inactive' && target.auto_locked_reason === 'employee_status') continue;

    const prevAuthVersion = Number(target.auth_version || 0);
    const filter = target._id ? { _id: target._id } : { id: { $in: idVariants(target.id) } };
    await UsersColl.updateOne(
      filter,
      {
        $set: {
          status: 'inactive',
          auto_locked_reason: 'employee_status',
          manual_locked: false,
          updated_at: now
        },
        $inc: { auth_version: 1 }
      }
    );

    await writeAudit(req, {
      module: 'users',
      action: 'auto_lock',
      recordType: 'user',
      recordId: target.id ?? null,
      employeeId: Number(target.employee_id) || null,
      description: `Tự động khóa tài khoản ${target.username || target.id} do nhân viên ${reason}`,
      oldValues: { status: target.status ?? 'active', auth_version: prevAuthVersion },
      newValues: { status: 'inactive', auth_version: prevAuthVersion + 1, auto_locked_reason: 'employee_status' }
    });

    lockedUserIds.push(target.id ?? String(target._id));
  }

  return { lockedCount: lockedUserIds.length, lockedUserIds };
}
