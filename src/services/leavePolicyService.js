import { DEFAULT_STANDARD_WORK_DAYS, computeCalendarStandardWorkDays, nonNegative, roundMoney } from './payrollEngine.js';
import { computeLeavePricing, vnNowParts } from './attendanceMath.js';
import { assertValid, isValidDate } from '../utils/validation.js';
import { idVariants } from '../utils/legacyId.js';

/**
 * Configurable Leave Policy, Immutable Leave Ledger, Year-End Carryover Review,
 * and Resignation Unused-Leave Payout Service.
 *
 * Legal citations:
 * - Art. 113 & 114 Labor Code 2019: Annual leave entitlement (12 / 14 / 16 days)
 *   and +1 day per 5 full years of seniority; Art. 113(3) payout on termination.
 * - Art. 115 Labor Code 2019: Statutory personal paid leave (marriage, child marriage,
 *   bereavement) does NOT deduct annual leave balance.
 * - Khoản 2 Điều 66 Nghị định 145/2020/NĐ-CP: For employees working < 12 months in a year,
 *   annual leave = (annual_quota + seniority_bonus) / 12 * worked_months; a partial month
 *   counts as 1 working month if (working days + paid leave days) >= 50% of normal working
 *   days in that month, and 0 if < 50%.
 * - Khoản 3 Điều 67 Nghị định 145/2020/NĐ-CP: Unused annual leave payout for resigned
 *   employees uses the contract salary of the month immediately preceding termination.
 */

export const NON_DEDUCTING_LEAVE_CODES = new Set([
  'SICK',
  'MATERNITY',
  'MARRIAGE',
  'CHILD_MARRIAGE',
  'BEREAVEMENT',
  'UNPAID'
]);

export const WORK_CONDITION_PRESETS = Object.freeze([
  { code: 'normal', label: 'Điều kiện bình thường (12 ngày/năm)', days: 12 },
  { code: 'heavy_hazardous', label: 'Nặng nhọc, độc hại, nguy hiểm (14 ngày/năm)', days: 14 },
  { code: 'especially_heavy', label: 'Đặc biệt nặng nhọc, độc hại, nguy hiểm (16 ngày/năm)', days: 16 }
]);

export const YEAR_END_REVIEW_ACTIONS = Object.freeze(['Trả tiền', 'Gia hạn', 'Hủy']);

export const DEFAULT_LEAVE_POLICY = Object.freeze({
  company_id: 1,
  annual_entitlement_days: 12,
  seniority_step_years: 5,
  accrual_mode: 'monthly', // 'monthly' (+quota/12 per month, default +1/month) | 'upfront'
  allow_carryover: true,
  max_carryover_days: null, // null = unlimited
  carryover_expiry_month_day: null, // null = no expiry, or 'MM-DD'
  allow_advance: false, // false = balance cannot go below 0
  probation_annual_leave: 0
});

const employeeLocks = new Map();

/**
 * Per-employee in-process async mutex to serialize leave creation, approval,
 * cancellation, and ledger mutations so concurrent double-submits cannot race past balance.
 */
export async function withEmployeeLeaveLock(employeeId, fn) {
  const key = String(Number(employeeId) || employeeId || 'global');
  const prev = employeeLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  employeeLocks.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (employeeLocks.get(key) === chained) {
      employeeLocks.delete(key);
    }
  }
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function toYmd(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const s = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

export function normalizeLeavePolicy(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const baseDays = Number(src.annual_entitlement_days);
  const annualEntitlementDays = [12, 14, 16].includes(baseDays)
    ? baseDays
    : (Number.isFinite(baseDays) && baseDays >= 12 && baseDays <= 30 ? baseDays : DEFAULT_LEAVE_POLICY.annual_entitlement_days);

  const accrualMode = ['monthly', 'upfront'].includes(src.accrual_mode)
    ? src.accrual_mode
    : DEFAULT_LEAVE_POLICY.accrual_mode;

  const allowCarryover = src.allow_carryover !== undefined
    ? Boolean(src.allow_carryover)
    : DEFAULT_LEAVE_POLICY.allow_carryover;

  let maxCarryoverDays = null;
  if (src.max_carryover_days !== undefined && src.max_carryover_days !== null && src.max_carryover_days !== '') {
    const cap = Number(src.max_carryover_days);
    if (Number.isFinite(cap) && cap >= 0) {
      maxCarryoverDays = round2(cap);
    }
  }

  let expiryMonthDay = null;
  const rawExpiry = src.carryover_expiry_month_day ?? src.expiry ?? null;
  if (rawExpiry !== undefined && rawExpiry !== null && String(rawExpiry).trim() !== '') {
    const cleaned = String(rawExpiry).trim();
    if (/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(cleaned)) {
      expiryMonthDay = cleaned;
    }
  }

  const allowAdvance = src.allow_advance !== undefined
    ? Boolean(src.allow_advance)
    : DEFAULT_LEAVE_POLICY.allow_advance;

  return {
    company_id: 1,
    annual_entitlement_days: annualEntitlementDays,
    seniority_step_years: 5,
    accrual_mode: accrualMode,
    allow_carryover: allowCarryover,
    max_carryover_days: maxCarryoverDays,
    carryover_expiry_month_day: expiryMonthDay,
    allow_advance: allowAdvance,
    probation_annual_leave: 0,
    updated_by: src.updated_by || null,
    updated_at: src.updated_at || null
  };
}

export function validateLeavePolicyInput(body = {}) {
  if (body.annual_entitlement_days !== undefined) {
    const days = Number(body.annual_entitlement_days);
    assertValid(
      Number.isFinite(days) && days >= 12 && days <= 30,
      'Số ngày phép năm tiêu chuẩn phải từ 12 đến 30 ngày (12/14/16 theo điều kiện lao động).'
    );
  }
  if (body.accrual_mode !== undefined) {
    assertValid(['monthly', 'upfront'].includes(body.accrual_mode), 'Chế độ tích lũy phép trong năm không hợp lệ.');
  }
  if (body.allow_carryover !== undefined) {
    assertValid(typeof body.allow_carryover === 'boolean', 'Cấu hình chuyển phép cuối năm không hợp lệ.');
  }
  if (body.max_carryover_days !== undefined && body.max_carryover_days !== null && body.max_carryover_days !== '') {
    const cap = Number(body.max_carryover_days);
    assertValid(Number.isFinite(cap) && cap >= 0 && cap <= 60, 'Giới hạn ngày phép chuyển sang năm sau phải từ 0 đến 60 ngày (hoặc để trống nếu không giới hạn).');
  }
  const rawExpiry = body.carryover_expiry_month_day ?? body.expiry;
  if (rawExpiry !== undefined && rawExpiry !== null && String(rawExpiry).trim() !== '') {
    const cleaned = String(rawExpiry).trim();
    assertValid(
      /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(cleaned),
      'Hạn dùng phép chuyển tiếp phải có định dạng MM-DD (ví dụ 03-31) hoặc để trống.'
    );
  }
  if (body.allow_advance !== undefined) {
    assertValid(typeof body.allow_advance === 'boolean', 'Cấu hình ứng phép âm không hợp lệ.');
  }
}

/**
 * Art. 114 Labor Code 2019: +1 day per 5 full years working for the employer.
 */
export function computeSeniorityBonus(joinDateInput, referenceDateInput) {
  const joinYmd = toYmd(joinDateInput);
  const refYmd = toYmd(referenceDateInput);
  if (!joinYmd || !refYmd || refYmd < joinYmd) return 0;

  const [jy, jm, jd] = joinYmd.split('-').map(Number);
  const [ry, rm, rd] = refYmd.split('-').map(Number);
  let fullYears = ry - jy;
  if (rm < jm || (rm === jm && rd < jd)) {
    fullYears -= 1;
  }
  if (fullYears < 5) return 0;
  return Math.floor(fullYears / 5);
}

/**
 * Khoản 2 Điều 66 Nghị định 145/2020/NĐ-CP:
 * Partial month counts as 1 working month if (working days + paid leave days) >= 50%
 * of the normal working days in that month; < 50% counts as 0.
 */
export function isPartialMonthEligibleDecree145({
  workedDays = 0,
  paidLeaveDays = 0,
  normalWorkingDays = 0
} = {}) {
  const countedDays = Math.max(0, Number(workedDays) || 0) + Math.max(0, Number(paidLeaveDays) || 0);
  const normal = Math.max(0.5, Number(normalWorkingDays) || 0);
  const ratio = countedDays / normal;
  return {
    eligible: countedDays + 1e-9 >= normal * 0.5,
    countedDays: round2(countedDays),
    normalWorkingDays: round2(normal),
    ratio: Math.round(ratio * 10000) / 10000
  };
}

function countScheduledWorkDaysInRange(year, month, startDay, endDay) {
  let total = 0;
  for (let d = startDay; d <= endDay; d++) {
    const dow = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
    if (dow >= 1 && dow <= 5) total += 1;
    else if (dow === 6) total += 0.5;
  }
  return total;
}

/**
 * Compute pro-rata annual leave entitlement for a given year under:
 * - Art. 113 & 114 Labor Code 2019 (base 12/14/16 + 1 day per 5 full years)
 * - Khoản 2 Điều 66 Nghị định 145/2020/NĐ-CP: (annual_quota + seniority_bonus) / 12 * worked_months
 *   with >= 50% partial-month threshold.
 * - Probation employees receive 0 annual leave.
 */
export function computeProRataAnnualEntitlement({
  employee = null,
  policy = DEFAULT_LEAVE_POLICY,
  year,
  asOfDate = null,
  monthWorkOverrides = null
} = {}) {
  const cfg = normalizeLeavePolicy(policy);
  const yr = Number(year);
  const isProbation = employee?.employment_status === 'probation';
  if (isProbation) {
    return {
      isProbation: true,
      baseAnnual: cfg.annual_entitlement_days,
      seniorityBonus: 0,
      fullYearEntitlement: 0,
      workedMonths: 0,
      accruedEntitlement: 0,
      monthDetails: []
    };
  }

  const baseAnnual = Number(employee?.annual_leave_days) > 0
    ? Number(employee.annual_leave_days)
    : cfg.annual_entitlement_days;

  const joinYmd = toYmd(employee?.join_date);
  const termYmd = toYmd(employee?.termination_date || employee?.resignation_date);
  const todayYmd = toYmd(asOfDate) || `${yr}-12-31`;

  const referenceDate = termYmd && termYmd < `${yr}-12-31` ? termYmd : `${yr}-12-31`;
  const seniorityBonus = computeSeniorityBonus(joinYmd, referenceDate);
  const fullYearEntitlement = baseAnnual + seniorityBonus;

  const currentYear = Number(todayYmd.slice(0, 4));
  const currentMonth = Number(todayYmd.slice(5, 7));

  let cutoffMonth = 12;
  if (termYmd && Number(termYmd.slice(0, 4)) === yr) {
    cutoffMonth = Number(termYmd.slice(5, 7));
  } else if (termYmd && Number(termYmd.slice(0, 4)) < yr) {
    cutoffMonth = 0;
  } else if (cfg.accrual_mode === 'monthly') {
    if (yr > currentYear) cutoffMonth = 0;
    else if (yr === currentYear) cutoffMonth = currentMonth;
  }

  let workedMonths = 0;
  const monthDetails = [];

  for (let m = 1; m <= cutoffMonth; m++) {
    const daysInM = new Date(Date.UTC(yr, m, 0)).getUTCDate();
    const monthStartYmd = `${yr}-${String(m).padStart(2, '0')}-01`;
    const monthEndYmd = `${yr}-${String(m).padStart(2, '0')}-${String(daysInM).padStart(2, '0')}`;

    if (joinYmd && joinYmd > monthEndYmd) {
      monthDetails.push({ month: m, counted: 0, reason: 'before_join' });
      continue;
    }
    if (termYmd && termYmd < monthStartYmd) {
      monthDetails.push({ month: m, counted: 0, reason: 'after_termination' });
      continue;
    }

    const normalWorkingDays = computeCalendarStandardWorkDays(m, yr);
    const override = monthWorkOverrides?.[m] || monthWorkOverrides?.[String(m)] || null;

    if (override) {
      const check = isPartialMonthEligibleDecree145({
        workedDays: override.workedDays ?? override.worked_days ?? 0,
        paidLeaveDays: override.paidLeaveDays ?? override.paid_leave_days ?? 0,
        normalWorkingDays: override.normalWorkingDays ?? override.normal_working_days ?? normalWorkingDays
      });
      if (check.eligible) workedMonths += 1;
      monthDetails.push({
        month: m,
        counted: check.eligible ? 1 : 0,
        reason: check.eligible ? 'decree_145_gte_50pct' : 'decree_145_lt_50pct',
        ...check
      });
      continue;
    }

    const isPartialJoin = Boolean(joinYmd && joinYmd > monthStartYmd && joinYmd <= monthEndYmd);
    const isPartialTerm = Boolean(termYmd && termYmd >= monthStartYmd && termYmd < monthEndYmd);

    if (isPartialJoin || isPartialTerm) {
      const startDay = isPartialJoin ? Number(joinYmd.slice(8, 10)) : 1;
      const endDay = isPartialTerm ? Number(termYmd.slice(8, 10)) : daysInM;
      const scheduledDays = countScheduledWorkDaysInRange(yr, m, startDay, endDay);
      const check = isPartialMonthEligibleDecree145({
        workedDays: scheduledDays,
        paidLeaveDays: 0,
        normalWorkingDays
      });
      if (check.eligible) workedMonths += 1;
      monthDetails.push({
        month: m,
        counted: check.eligible ? 1 : 0,
        reason: check.eligible ? 'partial_month_gte_50pct' : 'partial_month_lt_50pct',
        ...check
      });
    } else {
      workedMonths += 1;
      monthDetails.push({ month: m, counted: 1, reason: 'full_month' });
    }
  }

  const accruedEntitlement = round2((fullYearEntitlement / 12) * workedMonths);

  return {
    isProbation: false,
    baseAnnual,
    seniorityBonus,
    fullYearEntitlement,
    workedMonths,
    accruedEntitlement,
    monthDetails
  };
}

/**
 * Split a date range (including cross-year ranges such as 2026-12-30 -> 2027-01-04)
 * into per-year working-day buckets (Mon-Fri = 1, Sat = 0.5, Sun = 0, paid holidays excluded).
 */
export function splitWorkingLeaveDaysByYear(startDateStr, endDateStr, paidHolidaySet = new Set()) {
  const s = toYmd(startDateStr);
  const e = toYmd(endDateStr);
  if (!s || !e || e < s) return [];

  const start = new Date(`${s}T00:00:00Z`);
  const end = new Date(`${e}T00:00:00Z`);
  const byYear = new Map();

  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const dow = cur.getUTCDay();
    if (dow === 0) continue;
    const ymd = cur.toISOString().slice(0, 10);
    if (paidHolidaySet.has(ymd)) continue;
    const yr = cur.getUTCFullYear();
    const scale = dow === 6 ? 0.5 : 1;
    byYear.set(yr, round2((byYear.get(yr) || 0) + scale));
  }

  return [...byYear.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([year, days]) => ({ year, days }));
}

/**
 * Evaluate year-end carryover and expiry rules without auto-deleting any unused days.
 * When unused days exceed `max_carryover_days`, carryover is disabled, or carried days
 * pass `carryover_expiry_month_day`, marks `needsHrReview = true` ("Chờ HR xử lý").
 */
export function evaluateCarryover({
  unusedDays = 0,
  policy = DEFAULT_LEAVE_POLICY,
  fromYear,
  usedInToYearBeforeExpiry = 0,
  asOfDate = null
} = {}) {
  const cfg = normalizeLeavePolicy(policy);
  const unused = Math.max(0, round2(unusedDays));
  const targetYear = Number(fromYear) + 1;

  if (unused <= 0) {
    return {
      fromYear: Number(fromYear),
      toYear: targetYear,
      unusedDays: 0,
      carriedDays: 0,
      capExcessDays: 0,
      expiredDays: 0,
      pendingReviewDays: 0,
      needsHrReview: false,
      status: 'completed',
      triggerReason: null
    };
  }

  if (!cfg.allow_carryover) {
    return {
      fromYear: Number(fromYear),
      toYear: targetYear,
      unusedDays: unused,
      carriedDays: 0,
      capExcessDays: unused,
      expiredDays: 0,
      pendingReviewDays: unused,
      needsHrReview: true,
      status: 'Chờ HR xử lý',
      triggerReason: 'carryover_disabled'
    };
  }

  const carriedDays = cfg.max_carryover_days === null
    ? unused
    : round2(Math.min(unused, cfg.max_carryover_days));
  const capExcessDays = round2(Math.max(0, unused - carriedDays));

  let expiredDays = 0;
  const checkDate = toYmd(asOfDate);
  if (cfg.carryover_expiry_month_day && checkDate) {
    const expiryDate = `${targetYear}-${cfg.carryover_expiry_month_day}`;
    if (checkDate > expiryDate) {
      expiredDays = round2(Math.max(0, carriedDays - Math.max(0, Number(usedInToYearBeforeExpiry) || 0)));
    }
  }

  const pendingReviewDays = round2(capExcessDays + expiredDays);
  const needsHrReview = pendingReviewDays > 0;
  const triggerReason = capExcessDays > 0 && expiredDays > 0
    ? 'exceeded_cap_and_expired'
    : capExcessDays > 0
      ? 'exceeded_cap'
      : expiredDays > 0
        ? 'expired'
        : null;

  return {
    fromYear: Number(fromYear),
    toYear: targetYear,
    unusedDays: unused,
    carriedDays,
    capExcessDays,
    expiredDays,
    pendingReviewDays,
    needsHrReview,
    status: needsHrReview ? 'Chờ HR xử lý' : 'completed',
    triggerReason
  };
}

let mongoAdapterPromise = null;

async function getMongoAdapter() {
  if (!mongoAdapterPromise) {
    mongoAdapterPromise = (async () => {
      const [rawMod, idMod, empMod] = await Promise.all([
        import('../models/raw.js'),
        import('../utils/id.js'),
        import('../services/employeeService.js')
      ]);
      const {
        rawModel,
        AttendanceRecords,
        AuditLogs,
        Employees,
        LeaveRequests,
        LeaveTypes,
        PublicHolidays
      } = rawMod;
      const { nextId } = idMod;
      const { employeeById, enrichEmployees } = empMod;

      const LeavePolicies = rawModel('leave_policies');
      const LeaveLedger = rawModel('leave_ledger');
      const LeaveYearEndReviews = rawModel('leave_year_end_reviews');

      return {
        async getPolicyDoc() {
          return LeavePolicies.findOne({ company_id: 1 }).lean();
        },
        async savePolicyDoc(doc) {
          const existing = await LeavePolicies.findOne({ company_id: 1 }).lean();
          if (existing) {
            await LeavePolicies.updateOne({ _id: existing._id }, { $set: doc });
            return { ...existing, ...doc };
          }
          const created = { id: await nextId('leave_policies'), company_id: 1, ...doc, created_at: new Date() };
          await LeavePolicies.create(created);
          return created;
        },
        async getEmployeeById(empId) {
          return employeeById(empId);
        },
        async getActiveEmployees() {
          const rows = await Employees.find({
            $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }],
            employment_status: { $nin: ['resigned', 'terminated', 'inactive'] }
          }).sort({ id: 1 }).lean();
          return enrichEmployees(rows);
        },
        async getLeaveTypes() {
          return LeaveTypes.find({}).lean();
        },
        async getHolidays(startDate, endDate) {
          return PublicHolidays.find({
            holiday_date: { $gte: startDate, $lte: endDate }
          }).lean();
        },
        async getLedgerRows(empId, year) {
          return LeaveLedger.find({
            employee_id: { $in: idVariants(empId) },
            year: Number(year)
          }).sort({ date: 1, id: 1 }).lean();
        },
        async getLedgerByRequest(requestId) {
          return LeaveLedger.find({
            leave_request_id: { $in: idVariants(requestId) }
          }).sort({ id: 1 }).lean();
        },
        async insertLedgerRow(row) {
          if (row.idempotency_key) {
            const dup = await LeaveLedger.findOne({ idempotency_key: row.idempotency_key }).lean();
            if (dup) return dup;
          }
          const doc = { id: await nextId('leave_ledger'), company_id: 1, ...row, created_at: new Date() };
          await LeaveLedger.create(doc);
          return doc;
        },
        async getLeaveRequests({ employeeId = null, status = null, statuses = null, startLte = null, endGte = null } = {}) {
          const filter = {};
          if (employeeId !== null && employeeId !== undefined) filter.employee_id = { $in: idVariants(employeeId) };
          if (status) filter.status = status;
          if (Array.isArray(statuses) && statuses.length) filter.status = { $in: statuses };
          if (startLte) filter.start_date = { $lte: startLte };
          if (endGte) filter.end_date = { $gte: endGte };
          return LeaveRequests.find(filter).sort({ id: -1 }).lean();
        },
        async getLeaveRequestById(id) {
          return LeaveRequests.findOne({ id: { $in: idVariants(id) } }).lean();
        },
        async hasOverlappingLeave(empId, startDate, endDate, excludeId = null) {
          const filter = {
            employee_id: { $in: idVariants(empId) },
            request_kind: 'leave',
            status: { $in: ['pending', 'approved'] },
            start_date: { $lte: endDate },
            end_date: { $gte: startDate }
          };
          if (excludeId !== null) filter.id = { $nin: idVariants(excludeId) };
          return LeaveRequests.findOne(filter).lean();
        },
        async insertLeaveRequest(row) {
          const doc = { id: await nextId('leave_requests'), company_id: 1, ...row };
          await LeaveRequests.create(doc);
          return doc;
        },
        async updateLeaveRequest(id, patch) {
          await LeaveRequests.updateOne({ id: { $in: idVariants(id) } }, { $set: patch });
          return this.getLeaveRequestById(id);
        },
        async deleteLeaveRequest(id) {
          await LeaveRequests.deleteOne({ id: { $in: idVariants(id) } });
        },
        async deleteAttendanceForLeave(requestId) {
          await AttendanceRecords.deleteMany({ leave_request_id: { $in: idVariants(requestId) } });
        },
        async getYearEndReviews(filter = {}) {
          const q = {};
          if (filter.from_year) q.from_year = Number(filter.from_year);
          if (filter.to_year) q.to_year = Number(filter.to_year);
          if (filter.status) q.status = filter.status;
          if (filter.employee_id) q.employee_id = { $in: idVariants(filter.employee_id) };
          return LeaveYearEndReviews.find(q).sort({ id: -1 }).lean();
        },
        async getYearEndReviewById(id) {
          return LeaveYearEndReviews.findOne({ id: { $in: idVariants(id) } }).lean();
        },
        async upsertYearEndReview(uniqueKey, doc) {
          const existing = await LeaveYearEndReviews.findOne({ unique_key: uniqueKey }).lean();
          if (existing) {
            if (existing.status === 'Đã xử lý') return existing;
            await LeaveYearEndReviews.updateOne({ _id: existing._id }, { $set: { ...doc, updated_at: new Date() } });
            return { ...existing, ...doc };
          }
          const created = {
            id: await nextId('leave_year_end_reviews'),
            company_id: 1,
            unique_key: uniqueKey,
            ...doc,
            created_at: new Date(),
            updated_at: new Date()
          };
          await LeaveYearEndReviews.create(created);
          return created;
        },
        async updateYearEndReview(id, patch) {
          await LeaveYearEndReviews.updateOne({ id: { $in: idVariants(id) } }, { $set: { ...patch, updated_at: new Date() } });
          return this.getYearEndReviewById(id);
        },
        async writeAudit(entry) {
          await AuditLogs.create({
            id: await nextId('audit_logs'),
            company_id: 1,
            created_at: new Date(),
            ...entry
          });
        }
      };
    })();
  }
  return mongoAdapterPromise;
}

async function resolveAdapter(ctx = {}) {
  if (ctx?.adapter) return ctx.adapter;
  return getMongoAdapter();
}

export async function getLeavePolicy(ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const doc = await adapter.getPolicyDoc();
  return normalizeLeavePolicy(doc || {});
}

export async function updateLeavePolicy(body = {}, actorInfo = {}, ctx = {}) {
  validateLeavePolicyInput(body);
  const adapter = await resolveAdapter(ctx);
  const before = await getLeavePolicy(ctx);
  const merged = normalizeLeavePolicy({
    ...before,
    ...body,
    max_carryover_days: body.max_carryover_days === '' ? null : (body.max_carryover_days !== undefined ? body.max_carryover_days : before.max_carryover_days),
    carryover_expiry_month_day: (body.carryover_expiry_month_day === '' || body.expiry === '')
      ? null
      : (body.carryover_expiry_month_day ?? body.expiry ?? before.carryover_expiry_month_day),
    updated_by: actorInfo.actor || 'admin',
    updated_at: new Date()
  });
  await adapter.savePolicyDoc(merged);
  await adapter.writeAudit({
    user_id: actorInfo.userId || null,
    module: 'leave',
    action: 'update_leave_policy',
    record_type: 'leave_policy',
    record_id: 1,
    description: `Cập nhật chính sách nghỉ phép: ${merged.annual_entitlement_days} ngày/năm, tích lũy ${merged.accrual_mode === 'monthly' ? 'theo tháng' : 'đầu năm'}, chuyển phép ${merged.allow_carryover ? 'Bật' : 'Tắt'}, ứng phép âm ${merged.allow_advance ? 'Bật' : 'Tắt'}`,
    old_values: before,
    new_values: merged
  });
  return merged;
}

async function getPaidHolidaySet(adapter, startDate, endDate) {
  const holidays = await adapter.getHolidays(startDate, endDate);
  return new Set(
    (holidays || [])
      .filter(h => Number(h.is_paid ?? 1) === 1)
      .map(h => toYmd(h.holiday_date))
      .filter(Boolean)
  );
}

/**
 * Reconcile immutable accrual & pre-ledger usage rows for (employeeId, year)
 * so the ledger always reflects current policy + approved historical requests.
 */
export async function syncEmployeeYearLedger(employeeId, year, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const yr = Number(year);
  const emp = await adapter.getEmployeeById(employeeId);
  const policy = await getLeavePolicy(ctx);
  const asOfDate = toYmd(ctx.asOfDate) || vnNowParts().dateStr;

  const entitlement = computeProRataAnnualEntitlement({
    employee: emp,
    policy,
    year: yr,
    asOfDate,
    monthWorkOverrides: ctx.monthWorkOverrides || null
  });

  const existingRows = await adapter.getLedgerRows(employeeId, yr);
  const currentAccrued = round2(
    existingRows
      .filter(r => r.entry_type === 'accrual')
      .reduce((s, r) => s + Number(r.delta || 0), 0)
  );
  const accrualDelta = round2(entitlement.accruedEntitlement - currentAccrued);
  if (Math.abs(accrualDelta) > 1e-6) {
    await adapter.insertLedgerRow({
      employee_id: Number(emp?.id ?? employeeId),
      year: yr,
      entry_type: 'accrual',
      delta: accrualDelta,
      date: asOfDate.startsWith(`${yr}-`) ? asOfDate : `${yr}-12-31`,
      actor: ctx.actor || 'system',
      reason: `Tích lũy phép năm ${yr} (${entitlement.workedMonths} tháng công, thâm niên +${entitlement.seniorityBonus} ngày — Điều 113–114 BLLĐ 2019, Khoản 2 Điều 66 NĐ 145/2020/NĐ-CP)`,
      leave_request_id: null,
      year_end_review_id: null,
      idempotency_key: null
    });
  }

  // Backfill any historical approved ANNUAL leave requests not yet recorded in ledger
  const approvedReqs = await adapter.getLeaveRequests({
    employeeId: Number(emp?.id ?? employeeId),
    status: 'approved',
    startLte: `${yr}-12-31`,
    endGte: `${yr}-01-01`
  });

  const updatedRows = await adapter.getLedgerRows(employeeId, yr);
  const recordedUsageReqIds = new Set(
    updatedRows
      .filter(r => r.entry_type === 'usage' && r.leave_request_id != null)
      .map(r => Number(r.leave_request_id))
  );

  for (const r of approvedReqs) {
    if (r.request_kind === 'overtime') continue;
    if (String(r.leave_code || '').toUpperCase() !== 'ANNUAL') continue;
    if (Number(r.is_paid ?? 0) !== 1) continue;
    if (recordedUsageReqIds.has(Number(r.id))) continue;

    let usedInYear = 0;
    const yearItem = Array.isArray(r.year_breakdown)
      ? r.year_breakdown.find(b => Number(b.year) === yr)
      : null;
    if (yearItem) {
      usedInYear = Number(yearItem.paid_days ?? yearItem.days ?? 0);
    } else {
      const s = toYmd(r.start_date);
      const e = toYmd(r.end_date);
      if (s && e && s >= `${yr}-01-01` && e <= `${yr}-12-31`) {
        usedInYear = Number(r.paid_days ?? r.total_days ?? 0);
      } else if (s && e) {
        const clampedStart = s < `${yr}-01-01` ? `${yr}-01-01` : s;
        const clampedEnd = e > `${yr}-12-31` ? `${yr}-12-31` : e;
        const holidays = await getPaidHolidaySet(adapter, clampedStart, clampedEnd);
        const buckets = splitWorkingLeaveDaysByYear(clampedStart, clampedEnd, holidays);
        const bucketDays = buckets[0]?.days || 0;
        const cap = r.paid_days !== undefined && r.paid_days !== null ? Number(r.paid_days) : bucketDays;
        usedInYear = Math.min(bucketDays, cap);
      }
    }

    if (usedInYear > 0) {
      await adapter.insertLedgerRow({
        employee_id: Number(emp?.id ?? employeeId),
        year: yr,
        entry_type: 'usage',
        delta: -round2(usedInYear),
        date: toYmd(r.start_date) || `${yr}-01-01`,
        actor: r.reviewed_by ? String(r.reviewed_by) : 'system',
        reason: `Sử dụng phép năm theo đơn đã duyệt #${r.id}`,
        leave_request_id: Number(r.id),
        year_end_review_id: null,
        idempotency_key: `usage:${r.id}:${yr}`
      });
    }
  }

  return { emp, policy, entitlement };
}

export async function getEmployeeLeaveLedger(employeeId, year = vnNowParts().year, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  await syncEmployeeYearLedger(employeeId, year, ctx);
  return adapter.getLedgerRows(employeeId, year);
}

export async function getEmployeeLeaveBalanceFromLedger(employeeId, year = vnNowParts().year, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const yr = Number(year);
  const { emp, policy, entitlement } = await syncEmployeeYearLedger(employeeId, yr, ctx);
  const rows = await adapter.getLedgerRows(employeeId, yr);

  let accruedQuota = 0;
  let carryoverIn = 0;
  let manualAdjustment = 0;
  let usageTotal = 0;
  let refundTotal = 0;
  let yearEndSettled = 0;

  for (const r of rows) {
    const d = Number(r.delta || 0);
    if (r.entry_type === 'accrual') accruedQuota += d;
    else if (r.entry_type === 'carryover_in' || r.entry_type === 'carryover_extension') carryoverIn += d;
    else if (r.entry_type === 'manual_adjustment') manualAdjustment += d;
    else if (r.entry_type === 'usage') usageTotal += Math.abs(d);
    else if (r.entry_type === 'cancellation_refund') refundTotal += d;
    else if (r.entry_type === 'year_end_payout' || r.entry_type === 'year_end_forfeit' || r.entry_type === 'carryover_out') {
      yearEndSettled += d;
    }
  }

  const netLedgerBalance = round2(rows.reduce((s, r) => s + Number(r.delta || 0), 0));
  const usedAnnual = round2(Math.max(0, usageTotal - refundTotal));
  const totalQuota = round2(accruedQuota + carryoverIn + manualAdjustment + yearEndSettled);

  // Pending ANNUAL requests reserve balance against concurrent/duplicate submissions
  const pendingReqs = await adapter.getLeaveRequests({
    employeeId: Number(emp?.id ?? employeeId),
    status: 'pending',
    startLte: `${yr}-12-31`,
    endGte: `${yr}-01-01`
  });
  let pendingAnnual = 0;
  for (const pr of pendingReqs) {
    if (pr.request_kind === 'overtime') continue;
    if (String(pr.leave_code || '').toUpperCase() !== 'ANNUAL') continue;
    if (ctx.excludeRequestId != null && Number(pr.id) === Number(ctx.excludeRequestId)) continue;
    const yrItem = Array.isArray(pr.year_breakdown)
      ? pr.year_breakdown.find(b => Number(b.year) === yr)
      : null;
    if (yrItem) pendingAnnual += Number(yrItem.days || 0);
    else pendingAnnual += Number(pr.total_days || 0);
  }
  pendingAnnual = round2(pendingAnnual);

  const remainingAnnual = policy.allow_advance ? netLedgerBalance : Math.max(0, netLedgerBalance);
  const availableAnnual = policy.allow_advance
    ? round2(remainingAnnual - pendingAnnual)
    : Math.max(0, round2(remainingAnnual - pendingAnnual));

  return {
    year: yr,
    is_probation: entitlement.isProbation,
    employment_status: emp?.employment_status || 'active',
    accrued_during_probation: 0,
    base_annual: entitlement.baseAnnual,
    seniority_bonus: entitlement.seniorityBonus,
    worked_months: entitlement.workedMonths,
    accrual_mode: policy.accrual_mode,
    allow_advance: policy.allow_advance,
    carryover_days: round2(carryoverIn),
    manual_adjustment: round2(manualAdjustment),
    annual_quota: Math.max(0, totalQuota),
    used_annual: usedAnnual,
    pending_annual: pendingAnnual,
    remaining_annual: remainingAnnual,
    available_annual: availableAnnual,
    ledger_count: rows.length,
    ledger: rows
  };
}

async function prepareLeaveRequestFields({
  adapter,
  employee,
  kind,
  leaveType,
  startDate,
  endDate,
  hours = 0,
  reason,
  excludeRequestId = null,
  allowPastDates = false
}, ctx = {}) {
  const employeeId = Number(employee.id);
  const todayStr = toYmd(ctx.asOfDate) || vnNowParts().dateStr;
  if (!allowPastDates) {
    assertValid(startDate >= todayStr, 'Không thể tạo đơn cho ngày trong quá khứ.');
  }
  assertValid(endDate >= startDate, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');

  if (kind === 'leave') {
    const overlap = await adapter.hasOverlappingLeave(employeeId, startDate, endDate, excludeRequestId);
    assertValid(!overlap, `Đã có đơn nghỉ phép trùng khoảng ngày (${overlap?.start_date} → ${overlap?.end_date}).`);
  }

  const policy = await getLeavePolicy(ctx);
  const holidays = await getPaidHolidaySet(adapter, startDate, endDate);
  const yearBuckets = kind === 'overtime' ? [] : splitWorkingLeaveDaysByYear(startDate, endDate, holidays);
  const totalDays = kind === 'overtime' ? 0 : round2(yearBuckets.reduce((s, b) => s + b.days, 0));
  if (kind === 'leave') {
    assertValid(totalDays > 0, 'Khoảng ngày đã chọn chỉ rơi vào Chủ nhật hoặc ngày lễ, không cần tạo đơn nghỉ phép.');
  }

  const code = kind === 'overtime' ? 'OVERTIME' : String(leaveType?.leave_code || 'ANNUAL').toUpperCase();
  const isAnnualDeducting = kind === 'leave'
    && code === 'ANNUAL'
    && Number(leaveType?.is_paid ?? 0) === 1
    && employee?.employment_status !== 'probation';

  let yearBreakdown = [];
  let isAdvanceLeave = false;
  let totalRemainingAvailable = 0;

  if (isAnnualDeducting) {
    for (const bucket of yearBuckets) {
      const bal = await getEmployeeLeaveBalanceFromLedger(employeeId, bucket.year, { ...ctx, excludeRequestId });
      const available = bal.available_annual;
      totalRemainingAvailable = round2(totalRemainingAvailable + available);
      if (bucket.days > available + 1e-9) {
        if (!policy.allow_advance) {
          const err = new Error(
            `Quỹ phép năm ${bucket.year} còn khả dụng ${available} ngày, không đủ cho ${bucket.days} ngày yêu cầu (ứng phép âm đang tắt).`
          );
          err.status = 400;
          throw err;
        }
        isAdvanceLeave = true;
      }
      yearBreakdown.push({
        year: bucket.year,
        days: bucket.days,
        paid_days: bucket.days,
        unpaid_days: 0
      });
    }
  } else if (kind === 'leave') {
    const pricing = computeLeavePricing({ kind, leaveType, employee, totalDays, remainingAnnual: 0 });
    yearBreakdown = yearBuckets.map(b => ({
      year: b.year,
      days: b.days,
      paid_days: pricing.isPaid ? b.days : 0,
      unpaid_days: pricing.isPaid ? 0 : b.days
    }));
  }

  const pricing = isAnnualDeducting
    ? {
        isPaid: 1,
        is_paid: 1,
        paid_days: totalDays,
        unpaid_days: 0,
        leaveName: leaveType?.leave_name || 'Nghỉ phép năm',
        pricing_note: isAdvanceLeave
          ? `Đơn ứng phép âm (${totalDays} ngày, vượt quỹ khả dụng năm): yêu cầu người duyệt ghi rõ lý do.`
          : null
      }
    : computeLeavePricing({ kind, leaveType, employee, totalDays, remainingAnnual: totalRemainingAvailable });

  return {
    request_kind: kind,
    leave_type_id: kind === 'overtime' ? null : Number(leaveType?.id || 1),
    leave_code: code,
    leave_name: pricing.leaveName,
    is_paid: pricing.isPaid,
    paid_days: kind === 'overtime' ? 0 : pricing.paid_days,
    unpaid_days: kind === 'overtime' ? 0 : pricing.unpaid_days,
    year_breakdown: yearBreakdown,
    is_advance_leave: isAdvanceLeave,
    pricing_note: pricing.pricing_note || null,
    start_date: startDate,
    end_date: endDate,
    total_days: kind === 'overtime' ? 0 : totalDays,
    hours: kind === 'overtime' ? Math.max(0.5, Number(hours || 2)) : 0,
    reason
  };
}

/**
 * Create a leave or OT request inside per-employee lock to prevent concurrent double-submit races.
 * Enforces cross-year balance checks per year and blocks exceeding balance when allow_advance = false.
 */
export async function createLeaveRequestWithLock({
  employee,
  kind,
  leaveType,
  startDate,
  endDate,
  hours = 0,
  reason,
  userId = null,
  actor = 'system',
  allowPastDates = false
}, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const employeeId = Number(employee.id);

  return withEmployeeLeaveLock(employeeId, async () => {
    const fields = await prepareLeaveRequestFields({
      adapter, employee, kind, leaveType, startDate, endDate, hours, reason, excludeRequestId: null, allowPastDates
    }, ctx);

    const now = new Date();
    const row = {
      employee_id: employeeId,
      user_id: userId,
      ...fields,
      status: 'pending',
      reviewed_by: null,
      reviewed_at: null,
      review_note: null,
      created_at: now,
      updated_at: now
    };

    const created = await adapter.insertLeaveRequest(row);
    await adapter.writeAudit({
      user_id: userId,
      employee_id: employeeId,
      module: 'leave',
      action: 'create',
      record_type: 'leave_request',
      record_id: created.id,
      description: `${kind === 'overtime' ? 'Đăng ký OT' : 'Đơn nghỉ phép'} (${startDate}${endDate !== startDate ? ' → ' + endDate : ''})`
    });
    return created;
  });
}

export async function updateLeaveRequestWithLock({
  requestId,
  employee,
  kind,
  leaveType,
  startDate,
  endDate,
  hours = 0,
  reason,
  userId = null
}, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const employeeId = Number(employee.id);

  return withEmployeeLeaveLock(employeeId, async () => {
    const existing = await adapter.getLeaveRequestById(requestId);
    if (!existing) {
      const err = new Error('Đơn không tồn tại.');
      err.status = 404;
      throw err;
    }
    assertValid(existing.status === 'pending', 'Chỉ có thể chỉnh sửa đơn đang chờ duyệt.');

    const fields = await prepareLeaveRequestFields({
      adapter, employee, kind, leaveType, startDate, endDate, hours, reason, excludeRequestId: Number(existing.id)
    }, ctx);
    const patch = { ...fields, updated_at: new Date() };
    const updated = await adapter.updateLeaveRequest(existing.id, patch);

    await adapter.writeAudit({
      user_id: userId,
      employee_id: employeeId,
      module: 'leave',
      action: 'update',
      record_type: 'leave_request',
      record_id: Number(existing.id),
      description: `Cập nhật đơn #${existing.id} (${startDate}${endDate !== startDate ? ' → ' + endDate : ''})`
    });
    return updated;
  });
}

/**
 * Approve or reject a pending leave request inside per-employee lock.
 * On approval of ANNUAL leave, validates per-year balance and writes immutable ledger usage entries.
 */
export async function reviewLeaveRequestWithLock({
  requestId,
  status,
  reviewerUserId = null,
  reviewerLabel = 'system',
  reviewNote = null,
  isSuperAdmin = false,
  reviewerEmployeeId = null
}, ctx = {}) {
  assertValid(['approved', 'rejected'].includes(status), 'Trạng thái duyệt không hợp lệ.');
  const adapter = await resolveAdapter(ctx);
  const preCheck = await adapter.getLeaveRequestById(requestId);
  if (!preCheck || preCheck.status !== 'pending') {
    const err = new Error('Đơn không tồn tại hoặc đã được xử lý.');
    err.status = 404;
    throw err;
  }

  return withEmployeeLeaveLock(preCheck.employee_id, async () => {
    const existing = await adapter.getLeaveRequestById(requestId);
    if (!existing || existing.status !== 'pending') {
      const err = new Error('Đơn không tồn tại hoặc đã được xử lý.');
      err.status = 404;
      throw err;
    }
    if (reviewerEmployeeId && Number(reviewerEmployeeId) === Number(existing.employee_id) && !isSuperAdmin) {
      const err = new Error('Không thể tự duyệt đơn của chính mình.');
      err.status = 403;
      throw err;
    }

    const now = new Date();
    const reviewPatch = {
      status,
      reviewed_by: reviewerUserId,
      reviewed_at: now,
      review_note: reviewNote ? String(reviewNote).trim() : null,
      updated_at: now
    };

    if (status === 'approved' && existing.request_kind !== 'overtime') {
      const [employee, rawTypes, policy] = await Promise.all([
        adapter.getEmployeeById(existing.employee_id),
        adapter.getLeaveTypes(),
        getLeavePolicy(ctx)
      ]);
      const leaveType = (rawTypes || []).find(t => Number(t.id) === Number(existing.leave_type_id));
      const code = String(existing.leave_code || leaveType?.leave_code || '').toUpperCase();
      const isAnnualDeducting = code === 'ANNUAL'
        && Number(leaveType?.is_paid ?? existing.is_paid ?? 0) === 1
        && employee?.employment_status !== 'probation';

      if (isAnnualDeducting) {
        const holidays = await getPaidHolidaySet(adapter, existing.start_date, existing.end_date);
        const buckets = Array.isArray(existing.year_breakdown) && existing.year_breakdown.length
          ? existing.year_breakdown
          : splitWorkingLeaveDaysByYear(existing.start_date, existing.end_date, holidays);

        let needsAdvance = false;
        for (const b of buckets) {
          const bal = await getEmployeeLeaveBalanceFromLedger(existing.employee_id, b.year, ctx);
          if (Number(b.days) > bal.remaining_annual + 1e-9) {
            if (!policy.allow_advance) {
              const err = new Error(
                `Quỹ phép năm ${b.year} còn ${bal.remaining_annual} ngày, không đủ để duyệt ${b.days} ngày (ứng phép âm đang tắt).`
              );
              err.status = 400;
              throw err;
            }
            needsAdvance = true;
          }
        }

        if (needsAdvance) {
          assertValid(
            String(reviewNote || '').trim().length >= 5,
            'Khi duyệt đơn ứng phép âm vượt quỹ, người duyệt bắt buộc nhập lý do tối thiểu 5 ký tự.'
          );
        }

        const totalDays = round2(buckets.reduce((s, b) => s + Number(b.days || 0), 0));
        reviewPatch.is_paid = 1;
        reviewPatch.paid_days = totalDays;
        reviewPatch.unpaid_days = 0;
        reviewPatch.year_breakdown = buckets.map(b => ({
          year: b.year,
          days: Number(b.days),
          paid_days: Number(b.days),
          unpaid_days: 0
        }));

        for (const b of buckets) {
          await adapter.insertLedgerRow({
            employee_id: Number(existing.employee_id),
            year: Number(b.year),
            entry_type: 'usage',
            delta: -round2(b.days),
            date: toYmd(existing.start_date) || `${b.year}-01-01`,
            actor: reviewerLabel,
            reason: needsAdvance
              ? `Duyệt ứng phép năm #${existing.id} (${reviewNote})`
              : `Duyệt đơn nghỉ phép năm #${existing.id}`,
            leave_request_id: Number(existing.id),
            year_end_review_id: null,
            idempotency_key: `usage:${existing.id}:${b.year}`
          });
        }
      } else if (employee) {
        const pricing = computeLeavePricing({
          kind: 'leave',
          leaveType: leaveType || { leave_code: code, leave_name: existing.leave_name, is_paid: existing.is_paid },
          employee,
          totalDays: Number(existing.total_days || 0),
          remainingAnnual: 0
        });
        reviewPatch.is_paid = pricing.isPaid;
        reviewPatch.leave_name = pricing.leaveName;
        reviewPatch.paid_days = pricing.paid_days;
        reviewPatch.unpaid_days = pricing.unpaid_days;
        reviewPatch.pricing_note = pricing.pricing_note || null;
      }
    }

    const updated = await adapter.updateLeaveRequest(existing.id, reviewPatch);
    await adapter.writeAudit({
      user_id: reviewerUserId,
      employee_id: existing.employee_id,
      module: 'leave',
      action: 'review',
      record_type: 'leave_request',
      record_id: Number(existing.id),
      description: `${status === 'approved' ? 'Duyệt' : 'Từ chối'} đơn ${existing.request_kind === 'overtime' ? 'tăng ca' : 'nghỉ phép'} #${existing.id}`
    });
    return updated;
  });
}

/**
 * Cancel (or delete) a leave request inside per-employee lock.
 * If the request was already approved and had ANNUAL ledger usage rows, appends immutable
 * compensating `cancellation_refund` rows per year so the balance is restored accurately.
 */
export async function cancelLeaveRequestWithLock({
  requestId,
  actor = 'system',
  userId = null,
  reason = 'Hủy đơn nghỉ phép',
  deleteRecord = false
}, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const pre = await adapter.getLeaveRequestById(requestId);
  if (!pre) {
    const err = new Error('Đơn không tồn tại.');
    err.status = 404;
    throw err;
  }

  return withEmployeeLeaveLock(pre.employee_id, async () => {
    const existing = await adapter.getLeaveRequestById(requestId);
    if (!existing) {
      const err = new Error('Đơn không tồn tại.');
      err.status = 404;
      throw err;
    }

    if (existing.status === 'approved' && existing.request_kind !== 'overtime') {
      const ledgerRows = await adapter.getLedgerByRequest(existing.id);
      const usageByYear = new Map();
      const refundedByYear = new Map();

      for (const r of ledgerRows) {
        const yr = Number(r.year);
        if (r.entry_type === 'usage') {
          usageByYear.set(yr, round2((usageByYear.get(yr) || 0) + Math.abs(Number(r.delta || 0))));
        } else if (r.entry_type === 'cancellation_refund') {
          refundedByYear.set(yr, round2((refundedByYear.get(yr) || 0) + Number(r.delta || 0)));
        }
      }

      // Fallback if approved pre-ledger ANNUAL request had no usage row yet
      if (usageByYear.size === 0 && String(existing.leave_code || '').toUpperCase() === 'ANNUAL' && Number(existing.is_paid ?? 0) === 1) {
        const buckets = Array.isArray(existing.year_breakdown) && existing.year_breakdown.length
          ? existing.year_breakdown
          : [{ year: Number(String(existing.start_date || '').slice(0, 4)), days: Number(existing.paid_days ?? existing.total_days ?? 0) }];
        for (const b of buckets) {
          if (Number(b.days) > 0) usageByYear.set(Number(b.year), round2(b.days));
        }
      }

      const todayStr = toYmd(ctx.asOfDate) || vnNowParts().dateStr;
      for (const [yr, usedAmt] of usageByYear.entries()) {
        const alreadyRefunded = refundedByYear.get(yr) || 0;
        const toRefund = round2(usedAmt - alreadyRefunded);
        if (toRefund > 0) {
          await adapter.insertLedgerRow({
            employee_id: Number(existing.employee_id),
            year: yr,
            entry_type: 'cancellation_refund',
            delta: toRefund,
            date: todayStr,
            actor,
            reason: `Hoàn phép do hủy đơn đã duyệt #${existing.id}: ${reason}`,
            leave_request_id: Number(existing.id),
            year_end_review_id: null,
            idempotency_key: `refund:${existing.id}:${yr}`
          });
        }
      }
    }

    await adapter.deleteAttendanceForLeave(existing.id);
    if (deleteRecord) {
      await adapter.deleteLeaveRequest(existing.id);
    } else {
      await adapter.updateLeaveRequest(existing.id, {
        status: 'cancelled',
        cancelled_by: actor,
        cancelled_at: new Date(),
        cancel_reason: reason,
        updated_at: new Date()
      });
    }

    await adapter.writeAudit({
      user_id: userId,
      employee_id: existing.employee_id,
      module: 'leave',
      action: deleteRecord ? 'delete' : 'cancel',
      record_type: 'leave_request',
      record_id: Number(existing.id),
      description: `${deleteRecord ? 'Xóa' : 'Hủy'} đơn ${existing.request_kind === 'overtime' ? 'tăng ca' : 'nghỉ phép'} #${existing.id} (${existing.status})`
    });
    return { ok: true, id: Number(existing.id) };
  });
}

export async function addManualLedgerAdjustment({
  employeeId,
  year,
  delta,
  reason,
  actor = 'admin',
  userId = null
}, ctx = {}) {
  const numDelta = Number(delta);
  assertValid(Number.isFinite(numDelta) && Math.abs(numDelta) > 0 && Math.abs(numDelta) <= 60, 'Số ngày điều chỉnh phải khác 0 và trong khoảng ±60 ngày.');
  assertValid(String(reason || '').trim().length >= 5, 'Vui lòng nhập lý do điều chỉnh sổ cái phép (tối thiểu 5 ký tự).');
  const adapter = await resolveAdapter(ctx);

  return withEmployeeLeaveLock(employeeId, async () => {
    const policy = await getLeavePolicy(ctx);
    const bal = await getEmployeeLeaveBalanceFromLedger(employeeId, year, ctx);
    if (numDelta < 0 && !policy.allow_advance && round2(bal.remaining_annual + numDelta) < 0) {
      const err = new Error(`Không thể trừ ${Math.abs(numDelta)} ngày vì quỹ phép năm ${year} chỉ còn ${bal.remaining_annual} ngày (ứng phép âm đang tắt).`);
      err.status = 400;
      throw err;
    }

    const row = await adapter.insertLedgerRow({
      employee_id: Number(employeeId),
      year: Number(year),
      entry_type: 'manual_adjustment',
      delta: round2(numDelta),
      date: toYmd(ctx.asOfDate) || vnNowParts().dateStr,
      actor,
      reason: String(reason).trim(),
      leave_request_id: null,
      year_end_review_id: null,
      idempotency_key: null
    });

    await adapter.writeAudit({
      user_id: userId,
      employee_id: Number(employeeId),
      module: 'leave',
      action: 'ledger_adjustment',
      record_type: 'leave_ledger',
      record_id: row.id,
      description: `Điều chỉnh sổ cái phép năm ${year}: ${numDelta > 0 ? '+' : ''}${numDelta} ngày (${reason})`
    });
    return row;
  });
}

/**
 * Evaluate year-end carryover for all active employees from `fromYear` into `fromYear + 1`.
 * Never auto-deletes excess or expired days; creates `"Chờ HR xử lý"` items in `leave_year_end_reviews`.
 */
export async function runYearEndCarryoverEvaluation({
  fromYear,
  asOfDate = null,
  actor = 'system',
  userId = null
}, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  const policy = await getLeavePolicy(ctx);
  const employees = await adapter.getActiveEmployees();
  const yr = Number(fromYear);
  const toYear = yr + 1;
  const evalDate = toYmd(asOfDate) || vnNowParts().dateStr;

  const reviews = [];
  for (const emp of employees) {
    if (emp.employment_status === 'probation') continue;
    const empId = Number(emp.id);
    const fromBal = await getEmployeeLeaveBalanceFromLedger(empId, yr, { ...ctx, asOfDate: `${yr}-12-31` });
    const unusedDays = Math.max(0, fromBal.remaining_annual);
    if (unusedDays <= 0) continue;

    // Check any usage in toYear before expiry date
    let usedBeforeExpiry = 0;
    if (policy.carryover_expiry_month_day) {
      const expiryYmd = `${toYear}-${policy.carryover_expiry_month_day}`;
      const toRows = await adapter.getLedgerRows(empId, toYear);
      usedBeforeExpiry = round2(
        toRows
          .filter(r => r.entry_type === 'usage' && (!r.date || r.date <= expiryYmd))
          .reduce((s, r) => s + Math.abs(Number(r.delta || 0)), 0)
      );
    }

    const evalRes = evaluateCarryover({
      unusedDays,
      policy,
      fromYear: yr,
      usedInToYearBeforeExpiry: usedBeforeExpiry,
      asOfDate: evalDate
    });

    if (evalRes.carriedDays > 0) {
      await adapter.insertLedgerRow({
        employee_id: empId,
        year: toYear,
        entry_type: 'carryover_in',
        delta: evalRes.carriedDays,
        date: `${toYear}-01-01`,
        actor,
        reason: `Chuyển phép tồn từ năm ${yr} sang ${toYear}`,
        leave_request_id: null,
        year_end_review_id: null,
        idempotency_key: `carryover_in:${empId}:${yr}->${toYear}`
      });
    }

    if (evalRes.needsHrReview) {
      const reviewDoc = await adapter.upsertYearEndReview(`${empId}:${yr}->${toYear}`, {
        employee_id: empId,
        employee_code: emp.employee_code || '',
        employee_name: emp.full_name || '',
        from_year: yr,
        to_year: toYear,
        unused_days: evalRes.unusedDays,
        carried_days: evalRes.carriedDays,
        cap_excess_days: evalRes.capExcessDays,
        expired_days: evalRes.expiredDays,
        pending_days: evalRes.pendingReviewDays,
        trigger_reason: evalRes.triggerReason,
        status: 'Chờ HR xử lý',
        action: null,
        resolve_reason: null,
        extended_until: null,
        resolved_by: null,
        resolved_at: null
      });
      reviews.push(reviewDoc);
    }
  }

  await adapter.writeAudit({
    user_id: userId,
    module: 'leave',
    action: 'evaluate_year_end_carryover',
    record_type: 'leave_year_end_review',
    description: `Tổng hợp chuyển phép cuối năm ${yr} → ${toYear}: ${reviews.length} hồ sơ chờ HR xử lý`
  });

  return { from_year: yr, to_year: toYear, reviews };
}

export async function listYearEndReviews(filter = {}, ctx = {}) {
  const adapter = await resolveAdapter(ctx);
  return adapter.getYearEndReviews(filter);
}

/**
 * HR resolves a `"Chờ HR xử lý"` year-end review item with action:
 * `Trả tiền`, `Gia hạn`, or `Hủy`, plus mandatory reason and immutable ledger + audit entry.
 */
export async function resolveYearEndReview({
  reviewId,
  action,
  reason,
  extendedUntil = null,
  actor = 'admin',
  userId = null
}, ctx = {}) {
  assertValid(YEAR_END_REVIEW_ACTIONS.includes(action), 'Hành động xử lý phép tồn phải là: Trả tiền, Gia hạn hoặc Hủy.');
  const trimmedReason = String(reason || '').trim();
  assertValid(trimmedReason.length >= 5, 'Vui lòng nhập lý do xử lý phép tồn (tối thiểu 5 ký tự).');
  if (action === 'Gia hạn' && extendedUntil) {
    assertValid(isValidDate(extendedUntil), 'Ngày gia hạn không hợp lệ.');
  }

  const adapter = await resolveAdapter(ctx);
  const review = await adapter.getYearEndReviewById(reviewId);
  if (!review) {
    const err = new Error('Không tìm thấy bản ghi xử lý phép tồn cuối năm.');
    err.status = 404;
    throw err;
  }
  assertValid(review.status === 'Chờ HR xử lý', 'Bản ghi phép tồn này đã được HR xử lý trước đó.');

  const empId = Number(review.employee_id);
  const toYear = Number(review.to_year);
  const pendingDays = round2(review.pending_days);
  const capExcess = round2(review.cap_excess_days || 0);
  const expiredDays = round2(review.expired_days || 0);
  const todayStr = toYmd(ctx.asOfDate) || vnNowParts().dateStr;

  return withEmployeeLeaveLock(empId, async () => {
    if (action === 'Gia hạn') {
      // Cap excess / disabled-carryover days were not yet added to toYear; grant them now.
      // Expired days were already in toYear carryover_in; extension keeps them valid.
      const deltaToGrant = capExcess > 0 ? capExcess : 0;
      await adapter.insertLedgerRow({
        employee_id: empId,
        year: toYear,
        entry_type: 'carryover_extension',
        delta: deltaToGrant,
        date: todayStr,
        actor,
        reason: `HR gia hạn ${pendingDays} ngày phép tồn năm ${review.from_year}${extendedUntil ? ` đến ${extendedUntil}` : ''}: ${trimmedReason}`,
        leave_request_id: null,
        year_end_review_id: Number(review.id),
        idempotency_key: `ye_resolve:${review.id}`
      });
    } else if (action === 'Trả tiền') {
      // Expired days were already sitting in toYear balance -> deduct them so they aren't double-counted.
      const deltaToClear = expiredDays > 0 ? -expiredDays : 0;
      await adapter.insertLedgerRow({
        employee_id: empId,
        year: toYear,
        entry_type: 'year_end_payout',
        delta: deltaToClear,
        date: todayStr,
        actor,
        reason: `HR chốt trả tiền ${pendingDays} ngày phép tồn năm ${review.from_year}: ${trimmedReason}`,
        leave_request_id: null,
        year_end_review_id: Number(review.id),
        idempotency_key: `ye_resolve:${review.id}`
      });
    } else if (action === 'Hủy') {
      const deltaToClear = expiredDays > 0 ? -expiredDays : 0;
      await adapter.insertLedgerRow({
        employee_id: empId,
        year: toYear,
        entry_type: 'year_end_forfeit',
        delta: deltaToClear,
        date: todayStr,
        actor,
        reason: `HR hủy ${pendingDays} ngày phép tồn năm ${review.from_year}: ${trimmedReason}`,
        leave_request_id: null,
        year_end_review_id: Number(review.id),
        idempotency_key: `ye_resolve:${review.id}`
      });
    }

    const updated = await adapter.updateYearEndReview(review.id, {
      status: 'Đã xử lý',
      action,
      resolve_reason: trimmedReason,
      extended_until: action === 'Gia hạn' ? (extendedUntil || null) : null,
      resolved_by: actor,
      resolved_at: new Date()
    });

    await adapter.writeAudit({
      user_id: userId,
      employee_id: empId,
      module: 'leave',
      action: 'resolve_year_end_review',
      record_type: 'leave_year_end_review',
      record_id: Number(review.id),
      description: `Xử lý phép tồn cuối năm (${review.from_year}→${toYear}) [${action}] ${pendingDays} ngày: ${trimmedReason}`,
      old_values: { status: review.status, pending_days: pendingDays },
      new_values: { status: 'Đã xử lý', action, reason: trimmedReason, extended_until: extendedUntil || null }
    });

    return updated;
  });
}
