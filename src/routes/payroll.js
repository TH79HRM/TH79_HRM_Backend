import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AuditLogs,
  Companies,
  EmployeeContracts,
  EmployeeStatusHistory,
  Employees,
  PayrollItems,
  PayrollPeriods,
  PayrollSettings,
  SalaryProfiles,
  Users
} from '../models/raw.js';
import { can } from '../middleware/auth.js';
import { nextId, nextIds } from '../utils/id.js';
import { audit } from '../services/auditService.js';
import { enrichEmployees, employeeById, employeesByIds } from '../services/employeeService.js';
import { getLookupMaps } from '../services/lookupCache.js';
import { hasPermission } from '../services/permissionService.js';
import { getByLegacyId, idVariants } from '../utils/legacyId.js';
import { hydrateLegacyId } from '../utils/legacySeedIdentity.js';
import { buildMonthlyTimesheet, vnNowParts } from '../services/attendanceService.js';
import { assertValid, isValidDate, isValidNumber } from '../utils/validation.js';
import { canFeedbackPayslip, formatBankTransferCsv, validateProofDataUrl } from '../services/essHelpers.js';
import {
  DEFAULT_LEGAL_SETTINGS_2026,
  DEFAULT_STANDARD_WORK_DAYS,
  REGION_MIN_WAGE_2026,
  resolveStatutoryCaps,
  resolveStandardWorkDays,
  computeCalendarStandardWorkDays,
  computeResignationUnusedLeavePayout,
  compareStandardWorkDaysImpact,
  normalizePayrollSettings,
  calculatePayrollItem,
  validateAndBuildAdjustmentLogs,
  nonNegative,
  positive,
  roundMoney,
  canLockAttendanceForPeriod,
  buildUnlockStateReset,
  describePeriodBoardStatus,
  ALLOWED_UNLOCK_TARGETS
} from '../services/payrollEngine.js';
import { getEmployeeLeaveBalanceFromLedger } from '../services/leavePolicyService.js';

const router = Router();

const VALID_PERIOD_STATUSES = ['draft', 'attendance_locked', 'calculated', 'approved', 'paid', 'closed'];
const LOCKED_PERIOD_STATUSES = ['approved', 'paid', 'closed'];
const UNLOCKABLE_PERIOD_STATUSES = ['attendance_locked', 'calculated', 'approved', 'paid', 'closed'];
const PUBLISHED_PERIOD_STATUSES = ['approved', 'paid', 'closed'];

const ALLOWED_TRANSITIONS = Object.freeze({
  draft: [], // phải chốt công (lock-attendance) trước, không nhảy thẳng sang calculated
  attendance_locked: ['calculated'],
  calculated: ['approved'],
  approved: ['paid', 'closed'],
  paid: ['closed'],
  closed: []
});

const STATUTORY_DEDUCTION_FIELDS = [
  'social_insurance_employee',
  'health_insurance_employee',
  'unemployment_insurance_employee',
  'personal_income_tax'
];

const SNAPSHOT_FIELDS = [
  'standard_work_days', 'actual_work_days',
  'base_salary', 'probation_salary', 'applied_salary', 'insurance_salary',
  'salary_by_work_days', 'allowance_total', 'effective_allowance',
  'overtime_hours', 'overtime_pay', 'exempt_ot_pay',
  'bonus', 'other_income', 'gross_salary',
  'si_exempt_reason', 'below_si_floor',
  'social_insurance_employee', 'health_insurance_employee', 'unemployment_insurance_employee',
  'employer_social_insurance', 'employer_health_insurance', 'employer_unemployment_insurance',
  'employer_insurance_total',
  'pit_mode', 'taxable_income', 'personal_income_tax',
  'advance_deduction', 'late_penalty', 'other_deduction',
  'total_deduction', 'net_salary', 'negative_net_deficit',
  'tax_dependents', 'manual_deductions', 'manual_deduction_fields',
  'adjustment_logs', 'adjustment_reasons', 'note'
];

function isSuperAdminRequest(req) {
  return Boolean(
    req.auth?.isSuperAdmin ||
    Number(req.auth?.user?.is_super_admin) === 1 ||
    req.auth?.user?.is_super_admin === true
  );
}

function actorLabel(req) {
  return req.auth?.user?.username || req.auth?.user?.full_name || req.auth?.user?.email || 'system';
}

function assertPeriodUnlocked(period) {
  if (LOCKED_PERIOD_STATUSES.includes(period?.status)) {
    const err = new Error(
      `Kỳ lương đang ở trạng thái "${period.status}" đã khóa chỉnh sửa. Vui lòng mở khóa kỳ lương nếu cần điều chỉnh.`
    );
    err.status = 409;
    throw err;
  }
}

function normalizePeriodCode(period) {
  const raw = String(period?.salary_code ?? '').trim();
  if (raw && !/^\d+$/.test(raw) && raw.length >= 2) return raw;
  if (period?.salary_year && period?.salary_month) {
    return `TH79-${period.salary_year}-${String(period.salary_month).padStart(2, '0')}`;
  }
  return raw || '';
}

function summarizePeriodItems(items = []) {
  const totals = items.reduce((a, x) => {
    a.total_gross += nonNegative(x.gross_salary);
    a.total_deduction += nonNegative(x.total_deduction);
    a.total_net += nonNegative(x.net_salary);
    return a;
  }, { total_gross: 0, total_deduction: 0, total_net: 0 });
  return {
    total_employee: items.length,
    total_gross: roundMoney(totals.total_gross),
    total_deduction: roundMoney(totals.total_deduction),
    total_net: roundMoney(totals.total_net)
  };
}

function formatPeriodSummary(period, summary = null, settings = null) {
  const stats = Array.isArray(summary)
    ? summarizePeriodItems(summary)
    : summary || {
        total_employee: nonNegative(period.total_employee),
        total_gross: roundMoney(nonNegative(period.total_gross)),
        total_deduction: roundMoney(nonNegative(period.total_deduction)),
        total_net: roundMoney(nonNegative(period.total_net))
      };
  const stdInfo = resolveStandardWorkDays({
    settings: settings || period.settings_snapshot || null,
    period,
    month: period.salary_month,
    year: period.salary_year
  });
  const lockCheck = canLockAttendanceForPeriod(period, vnNowParts().dateStr);
  return {
    ...period,
    ...stats,
    ...describePeriodBoardStatus(period),
    last_day_of_month: lockCheck.last_day_of_month,
    can_lock_attendance_by_date: lockCheck.allowed,
    lock_attendance_blocked_reason: lockCheck.reason,
    standard_work_days: stdInfo.standardWorkDays,
    calendar_work_days: stdInfo.calendarWorkDays,
    differs_from_calendar: stdInfo.differsFromCalendar,
    standard_work_days_diff: stdInfo.difference,
    salary_code: normalizePeriodCode(period),
    salary_name:
      period.salary_name ||
      (period.salary_month && period.salary_year ? `Bảng lương ${period.salary_month}/${period.salary_year}` : ''),
    manage_id: period._id?.toString?.()
  };
}

function omitSensitiveEmployeeFields(employee) {
  if (!employee) return null;
  const {
    identity_number,
    bank_account_number,
    bank_name,
    social_insurance_number,
    social_insurance_raw,
    tax_code,
    permanent_address,
    current_address,
    date_of_birth,
    ...safe
  } = employee;
  return safe;
}

function buildItemSnapshot(item = {}) {
  const snap = {};
  for (const key of SNAPSHOT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(item, key)) {
      snap[key] = item[key];
    }
  }
  return snap;
}

function payslipFeedbackFields(item = {}) {
  return {
    payslip_feedback_status: item.payslip_feedback_status || null,
    payslip_feedback_note: item.payslip_feedback_note || '',
    payslip_feedback_at: item.payslip_feedback_at || null,
    payslip_feedback_resolved_by: item.payslip_feedback_resolved_by || null,
    payslip_feedback_resolved_at: item.payslip_feedback_resolved_at || null,
    payslip_feedback_resolution: item.payslip_feedback_resolution || ''
  };
}

function formatItemForClient(item, employee = null, canViewSensitive = false) {
  const { previous_snapshot, ...cleanItem } = item;
  const safeEmployee = employee ? (canViewSensitive ? employee : omitSensitiveEmployeeFields(employee)) : null;
  return {
    ...cleanItem,
    ...payslipFeedbackFields(cleanItem),
    employee_name: employee?.full_name || cleanItem.employee_name || null,
    employee_code: employee?.employee_code || cleanItem.employee_code || null,
    employee_route_id: employee?._id?.toString?.() || cleanItem.employee_object_id || (employee?.id != null ? String(employee.id) : null),
    manage_id: item._id?.toString?.(),
    has_previous_snapshot: Boolean(previous_snapshot && Object.keys(previous_snapshot).length > 0),
    adjustment_logs: Array.isArray(cleanItem.adjustment_logs) ? cleanItem.adjustment_logs : [],
    adjustment_reasons: cleanItem.adjustment_reasons && typeof cleanItem.adjustment_reasons === 'object' ? cleanItem.adjustment_reasons : {},
    position_name: employee?.position_name || null,
    department_name: employee?.department_name || null,
    branch_name: employee?.branch_name || null,
    date_of_birth: canViewSensitive ? (employee?.date_of_birth || null) : null,
    bank_account_number: canViewSensitive ? (employee?.bank_account_number || null) : null,
    bank_name: canViewSensitive ? (employee?.bank_name || null) : null,
    employee: safeEmployee
  };
}

function buildSettingsSnapshot(settings) {
  const { settings_versions, ...snapshot } = settings || {};
  return snapshot;
}

async function aggregateTotalsByPeriodIds(periodIds = []) {
  const variants = [...new Set(periodIds.flatMap(idVariants))];
  const summaryMap = new Map();
  if (!variants.length) return summaryMap;

  const rows = await PayrollItems.aggregate([
    { $match: { payroll_period_id: { $in: variants } } },
    {
      $group: {
        _id: '$payroll_period_id',
        total_employee: { $sum: 1 },
        total_gross: { $sum: { $max: [0, { $ifNull: ['$gross_salary', 0] }] } },
        total_deduction: { $sum: { $max: [0, { $ifNull: ['$total_deduction', 0] }] } },
        total_net: { $sum: { $max: [0, { $ifNull: ['$net_salary', 0] }] } }
      }
    }
  ]);

  for (const row of rows) {
    const key = String(Number(row._id));
    const prev = summaryMap.get(key) || { total_employee: 0, total_gross: 0, total_deduction: 0, total_net: 0 };
    summaryMap.set(key, {
      total_employee: prev.total_employee + Number(row.total_employee || 0),
      total_gross: roundMoney(prev.total_gross + Number(row.total_gross || 0)),
      total_deduction: roundMoney(prev.total_deduction + Number(row.total_deduction || 0)),
      total_net: roundMoney(prev.total_net + Number(row.total_net || 0))
    });
  }
  return summaryMap;
}

router.get('/', can('payroll.view'), async (req, res, next) => {
  try {
    const periods = await PayrollPeriods.find({}).sort({ salary_year: -1, salary_month: -1, id: -1 }).lean();
    const summaryByPeriod = await aggregateTotalsByPeriodIds(periods.map(p => p.id));
    const emptySummary = { total_employee: 0, total_gross: 0, total_deduction: 0, total_net: 0 };
    res.json({
      periods: periods.map(p =>
        formatPeriodSummary(p, summaryByPeriod.get(String(Number(p.id))) || emptySummary)
      )
    });
  } catch (error) { next(error); }
});

router.get('/settings', can('payroll.view'), async (req, res, next) => {
  try { res.json(await getSettings()); } catch (error) { next(error); }
});

router.put('/settings', can('payroll.manage'), async (req, res, next) => {
  try {
    if (!isSuperAdminRequest(req)) {
      return res.status(403).json({ message: 'Chỉ Super Admin mới có quyền cập nhật tham số pháp lý.' });
    }
    const current = await getSettings();
    validateSettingsInput(req.body);
    const row = sanitizeSettingsInput(req.body, current);

    const versionEntry = {
      version: row.version,
      effective_from: row.effective_from,
      effective_year: row.effective_year,
      standard_work_days: row.standard_work_days,
      region: row.region,
      si_floor: row.si_floor,
      si_bhxh_bhyt_cap: row.si_bhxh_bhyt_cap,
      si_bhtn_cap: row.si_bhtn_cap,
      bhxh_employee_rate: row.bhxh_employee_rate,
      bhyt_employee_rate: row.bhyt_employee_rate,
      bhtn_employee_rate: row.bhtn_employee_rate,
      personal_deduction: row.personal_deduction,
      dependent_deduction: row.dependent_deduction,
      prorate_allowances: row.prorate_allowances,
      ot_tax_exempt_mode: row.ot_tax_exempt_mode,
      probation_pit_rate: row.probation_pit_rate,
      probation_pit_threshold: row.probation_pit_threshold,
      pit_brackets: row.pit_brackets,
      updated_by: actorLabel(req),
      updated_at: new Date().toISOString()
    };

    const existingVersions = Array.isArray(current.settings_versions) ? current.settings_versions : [];
    const settingsVersions = [...existingVersions, versionEntry].slice(-20);
    const docToSave = { ...row, settings_versions: settingsVersions, updated_at: new Date() };

    const existing = await PayrollSettings.findOne({ company_id: 1 });
    if (existing) {
      await PayrollSettings.updateOne({ _id: existing._id }, { $set: docToSave });
    } else {
      await PayrollSettings.create({
        id: await nextId('payroll_settings'),
        company_id: 1,
        ...docToSave,
        created_at: new Date()
      });
    }

    await audit(req, {
      module: 'payroll',
      action: 'update_settings',
      recordType: 'payroll_settings',
      description: `Cập nhật cấu hình pháp lý tiền lương (${row.version})`,
      oldValues: buildSettingsSnapshot(current),
      newValues: row
    });
    res.json({ ok: true, settings: await getSettings(), message: 'Đã lưu cấu hình khấu trừ.' });
  } catch (error) { next(error); }
});

router.post('/periods', can('payroll.manage'), async (req, res, next) => {
  try {
    const month = Number(req.body.month);
    const year = Number(req.body.year);
    assertValid(isValidNumber(month, { min: 1, max: 12, integer: true }), 'Tháng kỳ lương phải là số nguyên từ 1 đến 12.');
    assertValid(isValidNumber(year, { min: 2000, max: 2200, integer: true }), 'Năm kỳ lương phải là số nguyên từ 2000 đến 2200.');

    const periodSettings = await getSettings({ month, year });
    const defaultStandard = positive(periodSettings.standard_work_days, DEFAULT_STANDARD_WORK_DAYS);
    const hasCustomStandard =
      req.body.standard_work_days !== undefined &&
      req.body.standard_work_days !== null &&
      req.body.standard_work_days !== '';
    const standardWorkDays = hasCustomStandard ? Number(req.body.standard_work_days) : defaultStandard;
    assertValid(isValidNumber(standardWorkDays, { min: 1, max: 31 }), 'Công chuẩn phải từ 1 đến 31 ngày.');
    assertValid(Math.abs(standardWorkDays * 2 - Math.round(standardWorkDays * 2)) < 1e-6, 'Công chuẩn phải theo bước 0,5 ngày.');

    if (req.body.name) {
      assertValid(String(req.body.name).trim().length <= 120, 'Tên kỳ lương không được vượt quá 120 ký tự.');
    }
    if (req.body.salary_code) {
      assertValid(
        /^[A-Za-z0-9._/-]{2,40}$/.test(String(req.body.salary_code).trim()),
        'Mã kỳ lương chỉ được chứa chữ, số, dấu chấm, gạch chéo, gạch ngang hoặc gạch dưới.'
      );
    }
    if (req.body.status !== undefined) {
      assertValid(VALID_PERIOD_STATUSES.includes(req.body.status), 'Trạng thái kỳ lương không hợp lệ.');
    }

    const existed = await PayrollPeriods.findOne({ salary_month: month, salary_year: year });
    if (existed) return res.status(409).json({ message: `Đã tồn tại kỳ lương ${month}/${year}.` });

    const settingsSnapshot = buildSettingsSnapshot(periodSettings);
    const id = await nextId('payroll_periods');
    const now = new Date();
    const row = {
      id,
      company_id: 1,
      salary_code: req.body.salary_code || `TH79-${year}-${String(month).padStart(2, '0')}`,
      salary_month: month,
      salary_year: year,
      salary_name: req.body.name || `Bảng lương ${month}/${year}`,
      standard_work_days: Number(standardWorkDays),
      settings_snapshot: settingsSnapshot,
      total_employee: 0,
      total_gross: 0,
      total_deduction: 0,
      total_net: 0,
      status: 'draft',
      attendance_locked_at: null,
      attendance_locked_by: null,
      calculated_at: null,
      calculated_by: null,
      approved_by: null,
      approved_at: null,
      paid_at: null,
      paid_by: null,
      closed_at: null,
      closed_by: null,
      note: req.body.note || null,
      created_at: now,
      updated_at: now
    };
    await PayrollPeriods.create(row);
    const sync = await syncEmployeesToPeriod(row, { refreshExisting: true, settings: settingsSnapshot });
    await recomputePeriodTotals(id);
    await audit(req, {
      module: 'payroll',
      action: 'create',
      recordType: 'payroll_period',
      recordId: id,
      description: row.salary_name,
      newValues: { ...row, auto_populated: sync.added }
    });
    res.status(201).json({
      id,
      standard_work_days: row.standard_work_days,
      added: sync.added,
      refreshed: sync.refreshed,
      message: `Đã tạo kỳ lương (công chuẩn ${row.standard_work_days} ngày) và nạp ${sync.added} nhân viên.`
    });
  } catch (error) { next(error); }
});

router.delete('/periods/:id', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const delItems = await PayrollItems.deleteMany({ payroll_period_id: { $in: idVariants(period.id) } });
    await PayrollPeriods.deleteOne({ _id: period._id });
    await audit(req, {
      module: 'payroll',
      action: 'delete',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Xóa kỳ lương ${period.salary_name} (${delItems.deletedCount || 0} dòng lương)`,
      oldValues: { id: period.id, salary_code: period.salary_code, status: period.status }
    });
    res.json({ ok: true, deleted_items: delItems.deletedCount || 0, message: 'Đã xóa kỳ lương.' });
  } catch (error) { next(error); }
});

router.get('/periods/:id', can('payroll.view'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    const items = await PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } }).sort({ id: 1 }).lean();
    const employeeIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const canViewSensitive = hasPermission(req.auth, 'employee.sensitive.view');

    // Batch-load employees (supporting both legacy numeric `id` and migrated docs without `id`) + settings
    const [employees, settings] = await Promise.all([
      employeesByIds(employeeIds, { includeDeleted: true }),
      getSettings({ month: period.salary_month, year: period.salary_year })
    ]);

    const employeeMap = new Map(employees.map(emp => [Number(emp.id), emp]));
    const periodSummary = formatPeriodSummary(period, items, settings);

    // Informational unused annual leave payout for resigned/terminated employees
    // under Art. 113(3) Labor Code 2019 & Clause 3 Art. 67 Decree 145/2020/NĐ-CP
    // (preceding month contract salary / standard work days, without altering tax/SI formulas).
    const periodMonthStr = `${period.salary_year}-${String(period.salary_month).padStart(2, '0')}`;
    const resignedEmployees = await Employees.find({
      $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }],
      employment_status: { $in: ['resigned', 'terminated'] }
    }).lean();
    const resignedInOrRelevant = resignedEmployees.filter(emp => {
      if (employeeMap.has(Number(emp.id))) return true;
      const termRaw = emp.termination_date || emp.resignation_date || emp.updated_at;
      if (!termRaw) return false;
      const ym = new Date(termRaw).toISOString().slice(0, 7);
      return ym === periodMonthStr;
    });

    const resignedLeavePayouts = [];
    if (resignedInOrRelevant.length) {
      const rIds = resignedInOrRelevant.map(e => Number(e.id)).filter(Number.isFinite);
      const rVariants = rIds.flatMap(idVariants);
      const [contracts, profiles, statusHist] = await Promise.all([
        EmployeeContracts.find({ employee_id: { $in: rVariants } }).sort({ start_date: -1, id: -1 }).lean(),
        SalaryProfiles.find({ employee_id: { $in: rVariants } }).sort({ effective_from: -1, id: -1 }).lean(),
        EmployeeStatusHistory.find({ employee_id: { $in: rVariants } }).sort({ effective_date: -1, id: -1 }).lean()
      ]);

      for (const emp of resignedInOrRelevant) {
        const empId = Number(emp.id);
        const exitHist = statusHist.find(h => Number(h.employee_id) === empId && ['resigned', 'terminated'].includes(h.new_status || h.status));
        const termDate = emp.termination_date || emp.resignation_date || exitHist?.effective_date || `${periodMonthStr}-28`;
        const termYmd = new Date(termDate).toISOString().slice(0, 10);
        const termYear = Number(termYmd.slice(0, 4)) || Number(period.salary_year);
        const bal = await getEmployeeLeaveBalanceFromLedger(empId, termYear, { asOfDate: termYmd });
        if (bal.remaining_annual <= 0) continue;

        const dt = new Date(`${termYmd}T00:00:00Z`);
        const prevM = dt.getUTCMonth() === 0 ? 12 : dt.getUTCMonth();
        const prevY = dt.getUTCMonth() === 0 ? dt.getUTCFullYear() - 1 : dt.getUTCFullYear();
        const prevMonthEnd = `${prevY}-${String(prevM).padStart(2, '0')}-28`;

        const empContract = contracts.find(c =>
          Number(c.employee_id) === empId &&
          (!c.start_date || String(c.start_date).slice(0, 10) <= prevMonthEnd)
        ) || contracts.find(c => Number(c.employee_id) === empId);
        const empProfile = profiles.find(p => Number(p.employee_id) === empId);
        const precedingSalary = nonNegative(
          empContract?.base_salary ?? empContract?.salary ?? empContract?.contract_salary ?? empProfile?.base_salary ?? 0
        );

        resignedLeavePayouts.push(computeResignationUnusedLeavePayout({
          employee: { ...emp, termination_date: termYmd },
          remainingUnusedDays: bal.remaining_annual,
          precedingMonthContractSalary: precedingSalary,
          standardWorkDays: periodSummary.standard_work_days,
          terminationDate: termYmd
        }));
      }
    }

    res.json({
      period: periodSummary,
      items: items.map(x => formatItemForClient(x, employeeMap.get(Number(x.employee_id)) || null, canViewSensitive)),
      settings,
      resigned_leave_payouts: resignedLeavePayouts
    });
  } catch (error) { next(error); }
});

router.get('/periods/:id/standard-days-comparison', can('payroll.view'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    const [items, settings] = await Promise.all([
      PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } }).sort({ id: 1 }).lean(),
      resolvePeriodSettings(period)
    ]);
    const empIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const employees = await employeesByIds(empIds, { includeDeleted: true });
    const empMap = new Map(employees.map(emp => [Number(emp.id), emp]));
    const enriched = items.map(item => ({
      ...item,
      employee: empMap.get(Number(item.employee_id)) || null
    }));
    const calendarDays = computeCalendarStandardWorkDays(period.salary_month, period.salary_year);
    const beforeStd = req.query.before !== undefined ? Number(req.query.before) : calendarDays;
    const afterStd = req.query.after !== undefined ? Number(req.query.after) : (Number(period.standard_work_days) || settings.standard_work_days || DEFAULT_STANDARD_WORK_DAYS);
    const onlyTest = String(req.query.only_test || '').toLowerCase() === 'true';
    const comparison = compareStandardWorkDaysImpact(enriched, {
      beforeStandardDays: beforeStd,
      afterStandardDays: afterStd,
      settings,
      month: period.salary_month,
      year: period.salary_year
    }).filter(row => !onlyTest || /^TEST_/i.test(String(row.employee_code || '')) || /^TEST_/i.test(String(row.employee_name || '')));
    res.json({
      dry_run: true,
      period_id: period.id,
      month: period.salary_month,
      year: period.salary_year,
      before_standard_work_days: beforeStd,
      after_standard_work_days: afterStd,
      calendar_work_days: calendarDays,
      items: comparison
    });
  } catch (error) { next(error); }
});

router.post('/periods/:id/lock-attendance', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    if (period.status !== 'draft') {
      return res.status(409).json({
        message: `Chỉ có thể chốt công khi kỳ lương ở trạng thái nháp (hiện tại: "${period.status}").`
      });
    }

    const lockCheck = canLockAttendanceForPeriod(period, vnNowParts().dateStr);
    if (!lockCheck.allowed) {
      return res.status(409).json({
        message: lockCheck.reason,
        last_day_of_month: lockCheck.last_day_of_month,
        today: lockCheck.today
      });
    }

    const now = new Date();
    const actor = actorLabel(req);
    const update = {
      status: 'attendance_locked',
      attendance_locked_at: now,
      attendance_locked_by: actor,
      updated_at: now
    };
    await PayrollPeriods.updateOne({ _id: period._id }, { $set: update });
    await audit(req, {
      module: 'payroll',
      action: 'lock_attendance',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Chốt công kỳ lương ${period.salary_name}`,
      oldValues: { status: period.status, attendance_locked_at: period.attendance_locked_at || null },
      newValues: { status: 'attendance_locked', attendance_locked_at: now, attendance_locked_by: actor }
    });
    const updated = await PayrollPeriods.findById(period._id).lean();
    res.json({ ok: true, period: formatPeriodSummary(updated), message: 'Đã chốt công cho kỳ lương.' });
  } catch (error) { next(error); }
});

router.post('/periods/:id/transition', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });

    const targetStatus = String(req.body?.status || '').trim();
    assertValid(VALID_PERIOD_STATUSES.includes(targetStatus), 'Trạng thái đích không hợp lệ.');

    const currentStatus = period.status || 'draft';
    const allowed = ALLOWED_TRANSITIONS[currentStatus] || [];
    if (!allowed.includes(targetStatus)) {
      const hint =
        currentStatus === 'draft' && targetStatus === 'approved'
          ? ' Cần chốt công và xác nhận đã tính trước khi duyệt bảng lương.'
          : '';
      return res.status(409).json({
        message: `Không thể chuyển trạng thái từ "${currentStatus}" sang "${targetStatus}".${hint}`
      });
    }

    const now = new Date();
    const actor = actorLabel(req);
    const update = { status: targetStatus, updated_at: now };
    if (targetStatus === 'calculated') {
      update.calculated_at = now;
      update.calculated_by = actor;
    } else if (targetStatus === 'approved') {
      update.approved_at = now;
      update.approved_by = actor;
    } else if (targetStatus === 'paid') {
      update.paid_at = now;
      update.paid_by = actor;
    } else if (targetStatus === 'closed') {
      update.closed_at = now;
      update.closed_by = actor;
    }

    await PayrollPeriods.updateOne({ _id: period._id }, { $set: update });
    await audit(req, {
      module: 'payroll',
      action: 'transition',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Chuyển trạng thái kỳ lương ${period.salary_name}: ${currentStatus} -> ${targetStatus}`,
      oldValues: { status: currentStatus },
      newValues: { status: targetStatus, actor, at: now }
    });

    const updated = await PayrollPeriods.findById(period._id).lean();
    res.json({
      ok: true,
      period: formatPeriodSummary(updated),
      message: `Đã chuyển trạng thái kỳ lương sang "${targetStatus}".`
    });
  } catch (error) { next(error); }
});

router.post('/periods/:id/unlock', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });

    const reason = String(req.body?.reason || '').trim();
    assertValid(reason.length >= 5 && reason.length <= 500, 'Vui lòng nhập lý do mở khóa (tối thiểu 5 ký tự).');

    const currentStatus = period.status || 'draft';
    if (!UNLOCKABLE_PERIOD_STATUSES.includes(currentStatus)) {
      return res.status(409).json({ message: 'Kỳ lương đang ở trạng thái nháp, không cần mở khóa.' });
    }

    const validTargets = ALLOWED_UNLOCK_TARGETS[currentStatus] || [];
    const targetStatus = String(req.body?.target_status || validTargets[0] || '').trim();
    const now = new Date();
    const actor = actorLabel(req);
    const { updateSet: update, clearedFields } = buildUnlockStateReset(period, targetStatus, { now, actor, reason });

    await PayrollPeriods.updateOne({ _id: period._id }, { $set: update });
    await audit(req, {
      module: 'payroll',
      action: 'unlock',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Mở khóa kỳ lương ${period.salary_name} (${currentStatus} -> ${targetStatus}): ${reason}`,
      oldValues: {
        status: currentStatus,
        attendance_locked_at: period.attendance_locked_at || null,
        calculated_at: period.calculated_at || null,
        approved_at: period.approved_at || null,
        paid_at: period.paid_at || null,
        closed_at: period.closed_at || null
      },
      newValues: {
        status: targetStatus,
        reopen_count: update.reopen_count,
        cleared_fields: clearedFields,
        reason,
        unlocked_by: actor,
        unlocked_at: now
      }
    });

    const updated = await PayrollPeriods.findById(period._id).lean();
    res.json({
      ok: true,
      period: formatPeriodSummary(updated),
      message: `Đã mở khóa kỳ lương về trạng thái "${targetStatus}".`
    });
  } catch (error) { next(error); }
});

router.get('/periods/:id/audit', can('payroll.view'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });

    const periodItems = await PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } })
      .select({ id: 1 })
      .lean();
    const itemIdVariants = [...new Set(periodItems.flatMap(x => idVariants(x.id)))];
    const periodIdVariants = idVariants(period.id);

    const orClauses = [
      { record_type: 'payroll_period', record_id: { $in: periodIdVariants } },
      { 'new_values.payroll_period_id': { $in: periodIdVariants } }
    ];
    if (itemIdVariants.length) {
      orClauses.push({ record_type: 'payroll_item', record_id: { $in: itemIdVariants } });
    }

    const logs = await AuditLogs.find({ module: 'payroll', $or: orClauses })
      .sort({ created_at: -1, id: -1 })
      .limit(200)
      .lean();

    const userIds = [...new Set(logs.map(l => Number(l.user_id)).filter(Number.isFinite))];
    const users = userIds.length
      ? await Users.find({ id: { $in: userIds.flatMap(idVariants) } })
          .select({ id: 1, username: 1, full_name: 1, email: 1 })
          .lean()
      : [];
    const userMap = new Map(users.map(u => [Number(u.id), u]));

    res.json({
      items: logs.map(log => {
        const u = userMap.get(Number(log.user_id));
        return {
          ...log,
          actor_name: u?.full_name || u?.username || u?.email || log.new_values?.unlocked_by || log.new_values?.actor || 'Hệ thống',
          reason: log.new_values?.reason || null
        };
      })
    });
  } catch (error) { next(error); }
});

router.post('/periods/:id/sync-employees', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const settings = await resolvePeriodSettings(period);
    const sync = await syncEmployeesToPeriod(period, { refreshExisting: true, settings });
    await recomputePeriodTotals(period.id);
    await audit(req, {
      module: 'payroll',
      action: 'sync_employees',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Đồng bộ kỳ lương ${period.salary_name}: ${sync.added} mới, ${sync.refreshed} cập nhật hồ sơ lương`
    });
    res.json({
      ok: true,
      ...sync,
      message: `Đã đồng bộ: ${sync.added} nhân viên mới, ${sync.refreshed} hồ sơ lương được làm mới.`
    });
  } catch (error) { next(error); }
});

router.post('/periods/:id/sync-attendance', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const settings = await resolvePeriodSettings(period);
    await syncEmployeesToPeriod(period, { refreshExisting: false, settings });
    const [sheet, items] = await Promise.all([
      buildMonthlyTimesheet({ month: period.salary_month, year: period.salary_year }),
      PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } }).lean()
    ]);

    const sheetByEmp = new Map(sheet.items.map(x => [Number(x.employee_id), x]));
    const empIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const employees = await employeesByIds(empIds, { includeDeleted: true });
    const em = new Map(employees.map(x => [Number(x.id), x]));

    const now = new Date();
    const bulkOps = [];
    for (const item of items) {
      const ts = sheetByEmp.get(Number(item.employee_id));
      if (!ts) continue;
      const employee = em.get(Number(item.employee_id)) || null;
      const standard = positive(item.standard_work_days, period.standard_work_days || settings.standard_work_days || DEFAULT_STANDARD_WORK_DAYS);
      const applied = nonNegative(item.applied_salary) || nonNegative(item.base_salary);
      const hourlyRate = applied > 0 ? applied / (standard * 8) : 0;
      const otHours = nonNegative(ts.overtime_hours);
      const weightedOt = ts.overtime_weighted_hours !== undefined ? nonNegative(ts.overtime_weighted_hours) : otHours * 1.5;
      const otPay = roundMoney(weightedOt * hourlyRate);
      const patch = {
        ...item,
        actual_work_days: ts.payable_work_days,
        overtime_hours: otHours,
        overtime_pay: otPay
      };
      const calculated = calculatePayrollItem(patch, employee, settings, {
        forceAuto: false,
        month: period.salary_month,
        year: period.salary_year
      });
      bulkOps.push({
        updateOne: {
          filter: { _id: item._id },
          update: {
            $set: {
              ...calculated,
              overtime_hours: otHours,
              previous_snapshot: buildItemSnapshot(item),
              updated_at: now
            }
          }
        }
      });
    }

    if (bulkOps.length) {
      await PayrollItems.bulkWrite(bulkOps, { ordered: false });
    }

    await recomputePeriodTotals(period.id);
    await audit(req, {
      module: 'payroll',
      action: 'sync_attendance',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Đồng bộ bảng công tháng ${period.salary_month}/${period.salary_year} vào kỳ lương (${bulkOps.length} NV)`
    });
    res.json({
      ok: true,
      updated: bulkOps.length,
      message: `Đã đồng bộ ngày công & OT từ Chấm công cho ${bulkOps.length} nhân viên.`
    });
  } catch (error) { next(error); }
});

router.post('/periods/:id/recalculate', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const [settings, items] = await Promise.all([
      getSettings({ month: period.salary_month, year: period.salary_year }),
      PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } }).lean()
    ]);
    const empIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const employees = await employeesByIds(empIds, { includeDeleted: true });
    const em = new Map(employees.map(x => [Number(x.id), x]));

    const now = new Date();
    const bulkOps = items.map(item => {
      const employee = em.get(Number(item.employee_id)) || null;
      const calculated = calculatePayrollItem({ ...item, manual_deductions: false }, employee, settings, {
        forceAuto: true,
        month: period.salary_month,
        year: period.salary_year
      });
      return {
        updateOne: {
          filter: { _id: item._id },
          update: {
            $set: {
              ...calculated,
              manual_deductions: false,
              manual_deduction_fields: [],
              previous_snapshot: buildItemSnapshot(item),
              updated_at: now
            }
          }
        }
      };
    });

    if (bulkOps.length) {
      await PayrollItems.bulkWrite(bulkOps, { ordered: false });
    }

    await PayrollPeriods.updateOne(
      { _id: period._id },
      { $set: { settings_snapshot: buildSettingsSnapshot(settings), updated_at: now } }
    );
    await recomputePeriodTotals(period.id);
    await audit(req, {
      module: 'payroll',
      action: 'recalculate',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Tính lại toàn bộ kỳ lương ${period.salary_name} (${bulkOps.length} NV, phiên bản ${settings.version})`
    });
    res.json({ ok: true, recalculated: bulkOps.length, message: 'Đã tính lại toàn bộ bảng lương theo cấu hình hiện tại.' });
  } catch (error) { next(error); }
});

router.put('/periods/:periodId/items/:itemId', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.periodId);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const item = await findItem(req.params.itemId, period.id);
    if (!item) return res.status(404).json({ message: 'Không tìm thấy dòng lương.' });
    const [employee, settings] = await Promise.all([
      employeeById(item.employee_id),
      resolvePeriodSettings(period)
    ]);

    const patch = { ...item };
    const numericFields = [
      'actual_work_days', 'overtime_hours', 'overtime_pay', 'bonus', 'allowance_total', 'other_income',
      'social_insurance_employee', 'health_insurance_employee', 'unemployment_insurance_employee',
      'personal_income_tax', 'advance_deduction', 'other_deduction', 'tax_dependents'
    ];
    for (const k of numericFields) {
      if (!Object.prototype.hasOwnProperty.call(req.body, k)) continue;
      const max = k === 'overtime_hours' ? 744 : 1_000_000_000_000;
      assertValid(
        isValidNumber(req.body[k], { min: 0, max }),
        `${k} phải là số không âm hợp lệ${k === 'overtime_hours' ? ' và không vượt 744 giờ' : ''}.`
      );
      patch[k] = Number(req.body[k]);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'actual_work_days')) {
      const std = Number(item.standard_work_days || period.standard_work_days || settings.standard_work_days || DEFAULT_STANDARD_WORK_DAYS);
      assertValid(Number(req.body.actual_work_days) <= std * 2, 'Ngày công không được vượt quá 2 lần công chuẩn.');
      assertValid(
        Math.abs(Number(req.body.actual_work_days) * 100 - Math.round(Number(req.body.actual_work_days) * 100)) < 1e-6,
        'Ngày công tối đa 2 chữ số thập phân.'
      );
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'overtime_hours')) {
      assertValid(
        Math.abs(Number(req.body.overtime_hours) * 4 - Math.round(Number(req.body.overtime_hours) * 4)) < 1e-6,
        'Giờ OT phải theo bước 0,25 giờ.'
      );
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'tax_dependents')) {
      assertValid(
        isValidNumber(req.body.tax_dependents, { min: 0, max: 100, integer: true }),
        'Số người phụ thuộc phải là số nguyên từ 0 đến 100.'
      );
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'note')) {
      assertValid(
        req.body.note === null || (typeof req.body.note === 'string' && req.body.note.length <= 2000),
        'Ghi chú không được vượt quá 2.000 ký tự.'
      );
      patch.note = req.body.note || null;
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'manual_deductions')) {
      assertValid(typeof req.body.manual_deductions === 'boolean', 'Chế độ khấu trừ không hợp lệ.');
      patch.manual_deductions = req.body.manual_deductions;
    }

    // ONLY flip manual_deductions = true when one of the 4 statutory deduction fields
    // ACTUALLY differs from its previous value (prevents modal save from freezing BH/PIT).
    const changedStatutoryFields = STATUTORY_DEDUCTION_FIELDS.filter(
      k => Object.prototype.hasOwnProperty.call(req.body, k) && roundMoney(req.body[k]) !== roundMoney(item[k])
    );
    const forceAuto = Boolean(req.body.force_auto);
    const proofCheck = validateProofDataUrl(req.body?.proof_data_url);
    if (!proofCheck.valid) {
      return res.status(400).json({ message: proofCheck.message });
    }
    const adjustmentCheck = validateAndBuildAdjustmentLogs({
      beforeItem: item,
      afterPatch: patch,
      body: req.body,
      actor: actorLabel(req),
      proofDataUrl: proofCheck.value,
      proofFileName: req.body?.proof_file_name
    });
    if (!adjustmentCheck.ok) {
      return res.status(adjustmentCheck.status || 400).json({ message: adjustmentCheck.message });
    }

    if (changedStatutoryFields.length > 0 && !forceAuto) {
      patch.manual_deductions = true;
    }
    const existingManualFields = Array.isArray(item.manual_deduction_fields) ? item.manual_deduction_fields : [];
    const manualDeductionFields = forceAuto
      ? []
      : changedStatutoryFields.length > 0
        ? [...new Set([...existingManualFields, ...changedStatutoryFields])]
        : patch.manual_deductions
          ? existingManualFields
          : [];

    const calculated = calculatePayrollItem(patch, employee, settings, {
      forceAuto,
      month: period.salary_month,
      year: period.salary_year
    });

    const previousSnapshot = buildItemSnapshot(item);
    const updateDoc = {
      ...calculated,
      overtime_hours: nonNegative(patch.overtime_hours),
      note: patch.note ?? null,
      manual_deduction_fields: manualDeductionFields,
      adjustment_logs: adjustmentCheck.adjustmentLogs,
      adjustment_reasons: adjustmentCheck.adjustmentReasons,
      previous_snapshot: previousSnapshot,
      updated_at: new Date()
    };

    await PayrollItems.updateOne({ _id: item._id }, { $set: updateDoc });
    await recomputePeriodTotals(period.id);

    const reason = adjustmentCheck.reason;
    const oldValues = {};
    const newValues = {
      payroll_period_id: Number(period.id),
      reason,
      adjustment_entries: adjustmentCheck.entries.map(({ proof_data_url, ...entry }) => ({
        ...entry,
        has_proof: Boolean(proof_data_url)
      }))
    };
    for (const k of [
      ...numericFields, 'note', 'gross_salary', 'total_deduction', 'net_salary', 'manual_deductions'
    ]) {
      const before = item[k] ?? null;
      const after = updateDoc[k] ?? null;
      if (before !== after) {
        oldValues[k] = before;
        newValues[k] = after;
      }
    }

    await audit(req, {
      module: 'payroll',
      action: 'update_item',
      recordType: 'payroll_item',
      recordId: item.id,
      employeeId: Number(item.employee_id) || null,
      description: `${reason} — ${employee?.full_name || `NV #${item.employee_id}`} (${period.salary_name})`,
      oldValues,
      newValues
    });

    const updated = await PayrollItems.findById(item._id).lean();
    const canViewSensitive = hasPermission(req.auth, 'employee.sensitive.view');
    res.json({
      ok: true,
      item: formatItemForClient(updated, employee, canViewSensitive),
      message: 'Đã cập nhật dòng lương.'
    });
  } catch (error) { next(error); }
});

router.post('/periods/:periodId/items/:itemId/undo', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.periodId);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    assertPeriodUnlocked(period);

    const item = await findItem(req.params.itemId, period.id);
    if (!item) return res.status(404).json({ message: 'Không tìm thấy dòng lương.' });
    assertValid(
      item.previous_snapshot && typeof item.previous_snapshot === 'object' && Object.keys(item.previous_snapshot).length > 0,
      'Không có bản lưu trước đó để hoàn tác.'
    );

    const restored = {};
    for (const key of SNAPSHOT_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(item.previous_snapshot, key)) {
        restored[key] = item.previous_snapshot[key];
      }
    }
    const oldValues = buildItemSnapshot(item);

    await PayrollItems.updateOne(
      { _id: item._id },
      { $set: { ...restored, previous_snapshot: null, updated_at: new Date() } }
    );
    await recomputePeriodTotals(period.id);

    const employee = await employeeById(item.employee_id);
    await audit(req, {
      module: 'payroll',
      action: 'undo_item',
      recordType: 'payroll_item',
      recordId: item.id,
      employeeId: Number(item.employee_id) || null,
      description: `Hoàn tác dòng lương — ${employee?.full_name || `NV #${item.employee_id}`} (${period.salary_name})`,
      oldValues: { gross_salary: oldValues.gross_salary, net_salary: oldValues.net_salary, actual_work_days: oldValues.actual_work_days },
      newValues: {
        payroll_period_id: Number(period.id),
        reason: 'Hoàn tác về bản lưu trước',
        gross_salary: restored.gross_salary,
        net_salary: restored.net_salary,
        actual_work_days: restored.actual_work_days
      }
    });

    const updated = await PayrollItems.findById(item._id).lean();
    const canViewSensitive = hasPermission(req.auth, 'employee.sensitive.view');
    res.json({
      ok: true,
      item: formatItemForClient(updated, employee, canViewSensitive),
      message: 'Đã hoàn tác dòng lương về trạng thái trước đó.'
    });
  } catch (error) { next(error); }
});

async function getCompanyInfo() {
  const company =
    (await Companies.findOne({ $or: [{ id: 1 }, { company_id: 1 }] }).lean()) ||
    (await Companies.findOne({}).lean()) ||
    {};
  return {
    company_name: company.company_name || company.name || 'CÔNG TY TNHH ĐẦU TƯ T&H 79',
    tax_code: company.tax_code || company.mst || '0319573421',
    address: company.address || '33 Đường A8, P. Bình Tân, TP.HCM',
    phone: company.phone || '',
    email: company.email || '',
    website: company.website || 'daututh79.com'
  };
}

router.get('/periods/:id/export-bank', can('payroll.view'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });

    const items = await PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } })
      .sort({ id: 1 })
      .lean();
    const empIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const employees = await employeesByIds(empIds, { includeDeleted: true });
    const empMap = new Map(employees.map(emp => [Number(emp.id), emp]));
    const enrichedItems = items.map(item => ({
      ...item,
      employee: empMap.get(Number(item.employee_id)) || null
    }));

    const periodCode = normalizePeriodCode(period) || String(period.id);
    const safeCode = String(periodCode).replace(/[^A-Za-z0-9._-]/g, '_');
    const csv = formatBankTransferCsv(enrichedItems, { ...period, salary_code: periodCode });

    await audit(req, {
      module: 'payroll',
      action: 'export_bank',
      recordType: 'payroll_period',
      recordId: period.id,
      description: `Xuất file chuyển khoản ngân hàng kỳ ${period.salary_name || periodCode}`
    });

    res.setHeader('Content-Disposition', `attachment; filename="TH79_ChuyenKhoan_${safeCode}.csv"`);
    res.type('text/csv; charset=utf-8').send(csv);
  } catch (error) { next(error); }
});

router.post('/periods/:id/items/:itemId/resolve-dispute', can('payroll.manage'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.id);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    const item = await findItem(req.params.itemId, period.id);
    if (!item) return res.status(404).json({ message: 'Không tìm thấy dòng lương.' });

    const resolution = String(req.body?.note || '').trim().slice(0, 1000);
    const now = new Date();
    const actor = actorLabel(req);

    await PayrollItems.updateOne(
      { _id: item._id },
      {
        $set: {
          payslip_feedback_status: 'resolved',
          payslip_feedback_resolved_by: actor,
          payslip_feedback_resolved_at: now,
          payslip_feedback_resolution: resolution,
          updated_at: now
        }
      }
    );

    await audit(req, {
      module: 'payroll',
      action: 'resolve_payslip_dispute',
      recordType: 'payroll_item',
      recordId: item.id,
      employeeId: Number(item.employee_id) || null,
      description: `Đã xử lý thắc mắc phiếu lương kỳ ${period.salary_name || period.salary_code || period.id}`,
      newValues: {
        payroll_period_id: Number(period.id),
        payslip_feedback_status: 'resolved',
        payslip_feedback_resolved_by: actor,
        payslip_feedback_resolution: resolution
      }
    });

    res.json({
      ok: true,
      payslip_feedback_status: 'resolved',
      payslip_feedback_resolved_by: actor,
      payslip_feedback_resolved_at: now,
      payslip_feedback_resolution: resolution,
      message: 'Đã đánh dấu xử lý thắc mắc phiếu lương.'
    });
  } catch (error) { next(error); }
});

router.get('/periods/:periodId/items/:itemId/payslip', can('payroll.view'), async (req, res, next) => {
  try {
    const period = await findPeriod(req.params.periodId);
    if (!period) return res.status(404).json({ message: 'Không tìm thấy kỳ lương.' });
    const item = await findItem(req.params.itemId, period.id);
    if (!item) return res.status(404).json({ message: 'Không tìm thấy phiếu lương.' });
    const [employee, company] = await Promise.all([employeeById(item.employee_id), getCompanyInfo()]);
    const { previous_snapshot, ...cleanItem } = item;
    res.json({
      period: { ...period, salary_code: normalizePeriodCode(period), manage_id: period._id?.toString?.() },
      item: { ...cleanItem, ...payslipFeedbackFields(cleanItem), manage_id: item._id?.toString?.() },
      employee,
      company
    });
  } catch (error) { next(error); }
});

router.get('/my', async (req, res, next) => {
  try {
    if (!req.auth.user.employee_id) return res.json({ items: [], company: await getCompanyInfo() });
    const items = await PayrollItems.find({ employee_id: { $in: idVariants(req.auth.user.employee_id) } })
      .sort({ id: -1 })
      .lean();
    const periodIds = [...new Set(items.map(x => Number(x.payroll_period_id)).filter(Number.isFinite))];
    const [periods, company] = await Promise.all([
      periodIds.length
        ? PayrollPeriods.find({
            id: { $in: periodIds.flatMap(idVariants) },
            status: { $in: PUBLISHED_PERIOD_STATUSES }
          }).lean()
        : [],
      getCompanyInfo()
    ]);
    const periodMap = new Map(periods.map(p => [Number(p.id), { ...p, salary_code: normalizePeriodCode(p) }]));
    const visibleItems = [];
    for (const item of items) {
      const period = periodMap.get(Number(item.payroll_period_id));
      // Only return payslips for approved/paid/closed periods
      if (!period) continue;
      const { previous_snapshot, ...cleanItem } = item;
      visibleItems.push({
        ...cleanItem,
        ...payslipFeedbackFields(cleanItem),
        salary_name: period.salary_name || null,
        salary_month: period.salary_month || null,
        salary_year: period.salary_year || null,
        period_status: period.status || null,
        period
      });
    }
    res.json({ company, items: visibleItems });
  } catch (error) { next(error); }
});

router.post('/my/:itemId/confirm', async (req, res, next) => {
  try {
    const item = await findItemById(req.params.itemId);
    const period = item ? await findPeriod(item.payroll_period_id) : null;
    const check = canFeedbackPayslip(req.auth, item, period);
    if (!check.allowed) {
      return res.status(check.status).json({ message: check.message });
    }

    const now = new Date();
    await PayrollItems.updateOne(
      { _id: item._id },
      {
        $set: {
          payslip_feedback_status: 'confirmed',
          payslip_feedback_note: '',
          payslip_feedback_at: now,
          updated_at: now
        }
      }
    );

    await audit(req, {
      module: 'payroll',
      action: 'confirm_payslip',
      recordType: 'payroll_item',
      recordId: item.id,
      employeeId: Number(item.employee_id) || null,
      description: `Nhân viên xác nhận phiếu lương kỳ ${period.salary_name || period.salary_code || period.id}`,
      newValues: { payroll_period_id: Number(period.id), payslip_feedback_status: 'confirmed' }
    });

    res.json({
      ok: true,
      payslip_feedback_status: 'confirmed',
      payslip_feedback_note: '',
      payslip_feedback_at: now,
      message: 'Đã xác nhận phiếu lương.'
    });
  } catch (error) { next(error); }
});

router.post('/my/:itemId/dispute', async (req, res, next) => {
  try {
    const note = String(req.body?.note || '').trim();
    assertValid(note.length >= 5 && note.length <= 1000, 'Vui lòng nhập nội dung thắc mắc tối thiểu 5 ký tự (tối đa 1.000 ký tự).');

    const item = await findItemById(req.params.itemId);
    const period = item ? await findPeriod(item.payroll_period_id) : null;
    const check = canFeedbackPayslip(req.auth, item, period);
    if (!check.allowed) {
      return res.status(check.status).json({ message: check.message });
    }

    const now = new Date();
    await PayrollItems.updateOne(
      { _id: item._id },
      {
        $set: {
          payslip_feedback_status: 'disputed',
          payslip_feedback_note: note,
          payslip_feedback_at: now,
          payslip_feedback_resolved_by: null,
          payslip_feedback_resolved_at: null,
          payslip_feedback_resolution: '',
          updated_at: now
        }
      }
    );

    await audit(req, {
      module: 'payroll',
      action: 'dispute_payslip',
      recordType: 'payroll_item',
      recordId: item.id,
      employeeId: Number(item.employee_id) || null,
      description: `Nhân viên gửi thắc mắc phiếu lương kỳ ${period.salary_name || period.salary_code || period.id}`,
      newValues: { payroll_period_id: Number(period.id), payslip_feedback_status: 'disputed', note }
    });

    res.json({
      ok: true,
      payslip_feedback_status: 'disputed',
      payslip_feedback_note: note,
      payslip_feedback_at: now,
      message: 'Đã gửi thắc mắc phiếu lương đến phòng nhân sự / kế toán.'
    });
  } catch (error) { next(error); }
});

async function syncEmployeesToPeriod(period, { refreshExisting = false, settings = null } = {}) {
  const filter = {
    $and: [
      { $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] },
      { employment_status: { $nin: ['inactive', 'resigned', 'terminated'] } }
    ]
  };
  const [rawEmployees, existing, profiles, resolvedSettings] = await Promise.all([
    Employees.find(filter).sort({ id: 1 }).lean(),
    PayrollItems.find({ payroll_period_id: { $in: idVariants(period.id) } }).lean(),
    SalaryProfiles.find({}).sort({ effective_from: -1, id: -1 }).lean(),
    settings ? Promise.resolve(settings) : resolvePeriodSettings(period)
  ]);

  const employees = await enrichEmployees(rawEmployees);
  const existingByEmployee = new Map(existing.map(x => [Number(x.employee_id), x]));
  const profileMap = new Map();
  for (const p of profiles) {
    const key = Number(p.employee_id);
    if (Number.isFinite(key) && !profileMap.has(key)) profileMap.set(key, p);
  }

  const periodStandard = positive(
    period.standard_work_days,
    resolvedSettings?.standard_work_days || DEFAULT_STANDARD_WORK_DAYS
  );
  const now = new Date();
  const toInsert = [];
  const toUpdate = [];

  for (const employee of employees) {
    const employeeId = Number(employee.id);
    if (!Number.isFinite(employeeId)) continue;
    const profile = profileMap.get(employeeId) || {};
    const base = nonNegative(profile.base_salary);
    const probation = nonNegative(profile.probation_salary);
    const applied = employee.employment_status === 'probation' ? probation || base : base;
    const allowances = [
      'lunch_allowance', 'fuel_allowance', 'phone_allowance', 'attendance_allowance', 'other_allowance'
    ].reduce((sum, k) => sum + nonNegative(profile[k]), 0);
    const hasExplicitProfileIns =
      Object.prototype.hasOwnProperty.call(profile, 'insurance_salary') &&
      profile.insurance_salary !== null &&
      profile.insurance_salary !== undefined &&
      profile.insurance_salary !== '';

    const salarySnapshot = {
      base_salary: base,
      probation_salary: probation,
      applied_salary: applied,
      insurance_salary: hasExplicitProfileIns ? nonNegative(profile.insurance_salary) : base,
      allowance_total: allowances,
      tax_dependents: nonNegative(employee.tax_dependents)
    };

    const current = existingByEmployee.get(employeeId);
    if (current) {
      if (!refreshExisting) continue;
      const next = calculatePayrollItem({ ...current, ...salarySnapshot }, employee, resolvedSettings, {
        forceAuto: false,
        month: period.salary_month,
        year: period.salary_year
      });
      toUpdate.push({
        updateOne: {
          filter: { _id: current._id },
          update: {
            $set: {
              ...salarySnapshot,
              ...next,
              employee_name: employee.full_name || current.employee_name || null,
              employee_code: employee.employee_code || current.employee_code || null,
              employee_object_id: employee._id?.toString?.() || current.employee_object_id || null,
              updated_at: now
            }
          }
        }
      });
      continue;
    }

    const row = {
      payroll_period_id: Number(period.id),
      employee_id: employeeId,
      employee_name: employee.full_name || null,
      employee_code: employee.employee_code || null,
      employee_object_id: employee._id?.toString?.() || null,
      standard_work_days: periodStandard,
      actual_work_days: 0,
      overtime_hours: 0,
      overtime_pay: 0,
      bonus: 0,
      other_income: 0,
      ...salarySnapshot,
      advance_deduction: 0,
      other_deduction: 0,
      manual_deductions: false,
      manual_deduction_fields: [],
      previous_snapshot: null,
      note: null,
      created_at: now,
      updated_at: now
    };
    Object.assign(
      row,
      calculatePayrollItem(row, employee, resolvedSettings, {
        forceAuto: true,
        month: period.salary_month,
        year: period.salary_year
      })
    );
    toInsert.push(row);
  }

  const bulkOps = [...toUpdate];
  if (toInsert.length) {
    const ids = await nextIds('payroll_items', toInsert.length);
    for (let i = 0; i < toInsert.length; i++) {
      bulkOps.push({ insertOne: { document: { id: ids[i], ...toInsert[i] } } });
    }
  }

  if (bulkOps.length) {
    await PayrollItems.bulkWrite(bulkOps, { ordered: false });
  }

  return { added: toInsert.length, refreshed: toUpdate.length };
}

async function recomputePeriodTotals(periodId) {
  const summaryMap = await aggregateTotalsByPeriodIds([periodId]);
  const summary = summaryMap.get(String(Number(periodId))) || {
    total_employee: 0,
    total_gross: 0,
    total_deduction: 0,
    total_net: 0
  };
  await PayrollPeriods.updateOne(
    { id: { $in: idVariants(periodId) } },
    { $set: { ...summary, updated_at: new Date() } }
  );
}

async function getSettings({ month, year } = {}) {
  const row = await PayrollSettings.findOne({ company_id: 1 }).lean();
  return normalizePayrollSettings(row || {}, { month, year });
}

async function resolvePeriodSettings(period) {
  const opts = { month: period?.salary_month, year: period?.salary_year };
  if (period?.settings_snapshot && typeof period.settings_snapshot === 'object') {
    return normalizePayrollSettings(period.settings_snapshot, opts);
  }
  return getSettings(opts);
}

function validateSettingsInput(body = {}) {
  for (const [field, label] of [
    ['bhxh_employee_rate', 'Tỷ lệ BHXH NLĐ'],
    ['bhyt_employee_rate', 'Tỷ lệ BHYT NLĐ'],
    ['bhtn_employee_rate', 'Tỷ lệ BHTN NLĐ'],
    ['bhxh_employer_rate', 'Tỷ lệ BHXH NSDLĐ'],
    ['bhyt_employer_rate', 'Tỷ lệ BHYT NSDLĐ'],
    ['bhtn_employer_rate', 'Tỷ lệ BHTN NSDLĐ'],
    ['probation_pit_rate', 'Thuế suất thử việc']
  ]) {
    if (body[field] !== undefined) {
      assertValid(isValidNumber(body[field], { min: 0, max: 100 }), `${label} phải từ 0 đến 100%.`);
    }
  }
  for (const [field, label] of [
    ['personal_deduction', 'Mức giảm trừ bản thân'],
    ['dependent_deduction', 'Mức giảm trừ người phụ thuộc'],
    ['si_floor', 'Sàn lương đóng BHXH'],
    ['si_bhxh_bhyt_cap', 'Trần đóng BHXH/BHYT'],
    ['si_bhtn_cap', 'Trần đóng BHTN'],
    ['probation_pit_threshold', 'Ngưỡng khấu trừ thuế thử việc']
  ]) {
    if (body[field] !== undefined && body[field] !== null && body[field] !== '') {
      assertValid(isValidNumber(body[field], { min: 0, max: 1_000_000_000_000 }), `${label} phải là số không âm hợp lệ.`);
    }
  }
  if (body.region !== undefined) {
    assertValid(
      isValidNumber(body.region, { min: 1, max: 4, integer: true }) && Boolean(REGION_MIN_WAGE_2026[Number(body.region)]),
      'Vùng lương tối thiểu phải từ Vùng 1 đến Vùng 4.'
    );
  }
  if (body.prorate_allowances !== undefined) {
    assertValid(typeof body.prorate_allowances === 'boolean', 'Cấu hình tỷ lệ phụ cấp theo ngày công không hợp lệ.');
  }
  if (body.ot_tax_exempt_mode !== undefined) {
    assertValid(['full_2026', 'none'].includes(body.ot_tax_exempt_mode), 'Chế độ miễn thuế OT không hợp lệ.');
  }
  if (body.effective_year !== undefined) {
    assertValid(isValidNumber(body.effective_year, { min: 2000, max: 2200, integer: true }), 'Năm hiệu lực phải là số nguyên từ 2000 đến 2200.');
  }
  if (body.standard_work_days !== undefined && body.standard_work_days !== null && body.standard_work_days !== '') {
    assertValid(isValidNumber(body.standard_work_days, { min: 1, max: 31 }), 'Công chuẩn mặc định phải từ 1 đến 31 ngày.');
    assertValid(Math.abs(Number(body.standard_work_days) * 2 - Math.round(Number(body.standard_work_days) * 2)) < 1e-6, 'Công chuẩn mặc định phải theo bước 0,5 ngày.');
  }
  if (body.effective_from !== undefined) {
    assertValid(isValidDate(body.effective_from), 'Ngày hiệu lực không hợp lệ.');
  }
  if (body.version !== undefined) {
    const version = String(body.version).trim();
    assertValid(version.length >= 2 && version.length <= 60, 'Mã phiên bản phải có từ 2 đến 60 ký tự.');
  }
  if (body.pit_brackets !== undefined) {
    const brackets = body.pit_brackets;
    assertValid(Array.isArray(brackets) && brackets.length > 0 && brackets.length <= 10, 'Biểu thuế phải có từ 1 đến 10 bậc.');
    let previousLimit = 0;
    for (const [index, bracket] of brackets.entries()) {
      assertValid(isValidNumber(bracket?.rate, { min: 0, max: 100 }), `Thuế suất bậc ${index + 1} phải từ 0 đến 100%.`);
      if (index === brackets.length - 1) {
        assertValid(
          bracket.up_to === null || bracket.up_to === undefined || bracket.up_to === '',
          'Bậc cuối của biểu thuế phải không giới hạn mức thu nhập.'
        );
      } else {
        assertValid(isValidNumber(bracket?.up_to, { min: 1, max: 1_000_000_000_000 }), `Mức thu nhập bậc ${index + 1} không hợp lệ.`);
        assertValid(Number(bracket.up_to) > previousLimit, 'Các ngưỡng thu nhập trong biểu thuế phải tăng dần.');
        previousLimit = Number(bracket.up_to);
      }
    }
  }
}

function sanitizeSettingsInput(body = {}, current = DEFAULT_LEGAL_SETTINGS_2026) {
  const regionChanged = body.region !== undefined && Number(body.region) !== Number(current.region);
  const nextRegion = body.region !== undefined ? Number(body.region) : current.region;
  const regionCaps = resolveStatutoryCaps(1, Number(body.effective_year || current.effective_year || 2026), nextRegion);

  const merged = {
    ...current,
    ...body,
    region: nextRegion
  };
  if (regionChanged && body.si_floor === undefined) {
    merged.si_floor = regionCaps.si_floor;
  }
  if (regionChanged && body.si_bhtn_cap === undefined) {
    merged.si_bhtn_cap = regionCaps.si_bhtn_cap;
  }
  const normalized = normalizePayrollSettings(merged);
  const { settings_versions, ...clean } = normalized;
  return clean;
}

async function findPeriod(value) {
  if (mongoose.isValidObjectId(String(value))) {
    const byMongo = await PayrollPeriods.findById(value).lean();
    if (byMongo) return byMongo;
  }
  return PayrollPeriods.findOne({ id: { $in: idVariants(value) } }).lean();
}

async function findItem(value, periodId) {
  const periodFilter = { payroll_period_id: { $in: idVariants(periodId) } };
  if (mongoose.isValidObjectId(String(value))) {
    const byMongo = await PayrollItems.findOne({ _id: value, ...periodFilter }).lean();
    if (byMongo) return byMongo;
  }
  return PayrollItems.findOne({ id: { $in: idVariants(value) }, ...periodFilter }).lean();
}

async function findItemById(value) {
  if (mongoose.isValidObjectId(String(value))) {
    const byMongo = await PayrollItems.findById(value).lean();
    if (byMongo) return byMongo;
  }
  const variants = idVariants(value);
  if (!variants.length) return null;
  return PayrollItems.findOne({ id: { $in: variants } }).lean();
}

export default router;
