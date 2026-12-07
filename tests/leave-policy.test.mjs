import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEAVE_TYPES,
  computeLeavePricing
} from '../src/services/attendanceMath.js';
import {
  computeResignationUnusedLeavePayout
} from '../src/services/payrollEngine.js';
import {
  DEFAULT_LEAVE_POLICY,
  addManualLedgerAdjustment,
  cancelLeaveRequestWithLock,
  computeProRataAnnualEntitlement,
  computeSeniorityBonus,
  createLeaveRequestWithLock,
  evaluateCarryover,
  getEmployeeLeaveBalanceFromLedger,
  getEmployeeLeaveLedger,
  getLeavePolicy,
  isPartialMonthEligibleDecree145,
  resolveYearEndReview,
  reviewLeaveRequestWithLock,
  runYearEndCarryoverEvaluation,
  splitWorkingLeaveDaysByYear,
  updateLeavePolicy
} from '../src/services/leavePolicyService.js';

function createInMemoryLeaveAdapter({
  employees = [],
  policy = null,
  holidays = [],
  leaveTypes = DEFAULT_LEAVE_TYPES.map((t, i) => ({ id: i + 1, ...t })),
  leaveRequests = [],
  ledger = [],
  yearEndReviews = []
} = {}) {
  let seq = 100;
  let policyDoc = policy ? { id: 1, company_id: 1, ...policy } : null;
  const reqs = leaveRequests.map(r => ({ ...r }));
  const ledgerRows = ledger.map(r => ({ ...r }));
  const reviews = yearEndReviews.map(r => ({ ...r }));
  const audits = [];

  return {
    audits,
    ledgerRows,
    reqs,
    reviews,
    async getPolicyDoc() {
      return policyDoc;
    },
    async savePolicyDoc(doc) {
      policyDoc = { id: 1, company_id: 1, ...doc };
      return policyDoc;
    },
    async getEmployeeById(empId) {
      return employees.find(e => Number(e.id) === Number(empId)) || null;
    },
    async getActiveEmployees() {
      return employees.filter(e => !['resigned', 'terminated', 'inactive'].includes(e.employment_status));
    },
    async getLeaveTypes() {
      return leaveTypes;
    },
    async getHolidays(startDate, endDate) {
      return holidays.filter(h => h.holiday_date >= startDate && h.holiday_date <= endDate);
    },
    async getLedgerRows(empId, year) {
      return ledgerRows
        .filter(r => Number(r.employee_id) === Number(empId) && Number(r.year) === Number(year))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
    },
    async getLedgerByRequest(requestId) {
      return ledgerRows.filter(r => Number(r.leave_request_id) === Number(requestId));
    },
    async insertLedgerRow(row) {
      if (row.idempotency_key) {
        const dup = ledgerRows.find(r => r.idempotency_key === row.idempotency_key);
        if (dup) return dup;
      }
      const created = { id: ++seq, created_at: new Date(), ...row };
      ledgerRows.push(created);
      return created;
    },
    async getLeaveRequests({ employeeId = null, status = null, startLte = null, endGte = null } = {}) {
      return reqs.filter(r => {
        if (employeeId !== null && Number(r.employee_id) !== Number(employeeId)) return false;
        if (status && r.status !== status) return false;
        if (startLte && r.start_date > startLte) return false;
        if (endGte && r.end_date < endGte) return false;
        return true;
      });
    },
    async getLeaveRequestById(id) {
      return reqs.find(r => Number(r.id) === Number(id)) || null;
    },
    async hasOverlappingLeave(empId, startDate, endDate, excludeId = null) {
      return reqs.find(r =>
        Number(r.employee_id) === Number(empId) &&
        r.request_kind === 'leave' &&
        ['pending', 'approved'].includes(r.status) &&
        (excludeId === null || Number(r.id) !== Number(excludeId)) &&
        r.start_date <= endDate &&
        r.end_date >= startDate
      ) || null;
    },
    async insertLeaveRequest(row) {
      const created = { id: ++seq, ...row };
      reqs.push(created);
      return created;
    },
    async updateLeaveRequest(id, patch) {
      const idx = reqs.findIndex(r => Number(r.id) === Number(id));
      if (idx === -1) return null;
      reqs[idx] = { ...reqs[idx], ...patch };
      return reqs[idx];
    },
    async deleteLeaveRequest(id) {
      const idx = reqs.findIndex(r => Number(r.id) === Number(id));
      if (idx >= 0) reqs.splice(idx, 1);
    },
    async deleteAttendanceForLeave() {},
    async getYearEndReviews(filter = {}) {
      return reviews.filter(r => {
        if (filter.from_year && Number(r.from_year) !== Number(filter.from_year)) return false;
        if (filter.to_year && Number(r.to_year) !== Number(filter.to_year)) return false;
        if (filter.status && r.status !== filter.status) return false;
        if (filter.employee_id && Number(r.employee_id) !== Number(filter.employee_id)) return false;
        return true;
      });
    },
    async getYearEndReviewById(id) {
      return reviews.find(r => Number(r.id) === Number(id)) || null;
    },
    async upsertYearEndReview(uniqueKey, doc) {
      const idx = reviews.findIndex(r => r.unique_key === uniqueKey);
      if (idx >= 0) {
        if (reviews[idx].status === 'Đã xử lý') return reviews[idx];
        reviews[idx] = { ...reviews[idx], ...doc };
        return reviews[idx];
      }
      const created = { id: ++seq, unique_key: uniqueKey, ...doc };
      reviews.push(created);
      return created;
    },
    async updateYearEndReview(id, patch) {
      const idx = reviews.findIndex(r => Number(r.id) === Number(id));
      if (idx === -1) return null;
      reviews[idx] = { ...reviews[idx], ...patch };
      return reviews[idx];
    },
    async writeAudit(entry) {
      audits.push(entry);
    }
  };
}

test('Scenario 1: Mid-year join (<50% vs >=50% partial month per Khoản 2 Điều 66 NĐ 145/2020/NĐ-CP)', () => {
  // June 2026 has 24 normal working days (Mon-Fri = 1, Sat = 0.5)
  // Joined 2026-06-05 -> 20 scheduled working days >= 50% (12) => counts as 1 working month -> Jun..Dec = 7 months
  const earlyJune = computeProRataAnnualEntitlement({
    employee: { id: 1, employment_status: 'active', join_date: '2026-06-05' },
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront' },
    year: 2026
  });
  assert.equal(earlyJune.workedMonths, 7);
  assert.equal(earlyJune.accruedEntitlement, 7);

  // Joined 2026-06-22 -> 7.5 scheduled working days < 50% (12) => June counts 0 -> Jul..Dec = 6 months
  const lateJune = computeProRataAnnualEntitlement({
    employee: { id: 2, employment_status: 'active', join_date: '2026-06-22' },
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront' },
    year: 2026
  });
  assert.equal(lateJune.workedMonths, 6);
  assert.equal(lateJune.accruedEntitlement, 6);

  // Also test configurable 14-day & 16-day policy pro-rata: 14 / 12 * 6 = 7
  const hazardous = computeProRataAnnualEntitlement({
    employee: { id: 3, employment_status: 'active', join_date: '2026-06-22' },
    policy: { ...DEFAULT_LEAVE_POLICY, annual_entitlement_days: 14, accrual_mode: 'upfront' },
    year: 2026
  });
  assert.equal(hazardous.accruedEntitlement, 7);
});

test('Scenario 2: 5-year seniority bonus (+1 day per 5 full years, Art. 114 Labor Code 2019)', () => {
  assert.equal(computeSeniorityBonus('2022-01-01', '2026-12-31'), 0);
  assert.equal(computeSeniorityBonus('2021-06-01', '2026-12-31'), 1);
  assert.equal(computeSeniorityBonus('2016-01-01', '2026-12-31'), 2);

  const emp5yr = computeProRataAnnualEntitlement({
    employee: { id: 10, employment_status: 'active', join_date: '2021-03-01' },
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront' },
    year: 2026
  });
  assert.equal(emp5yr.seniorityBonus, 1);
  assert.equal(emp5yr.fullYearEntitlement, 13);
  assert.equal(emp5yr.accruedEntitlement, 13);
});

test('Scenario 3: Exceeding balance is blocked when allow_advance=false, and allowed with approver + reason when ON', async () => {
  const emp = { id: 20, full_name: 'Nguyen A', employment_status: 'active', join_date: '2025-01-01' };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'monthly', allow_advance: false }
  });
  const ctx = { adapter, asOfDate: '2026-02-15' }; // 2 months accrued = 2 days

  const bal = await getEmployeeLeaveBalanceFromLedger(20, 2026, ctx);
  assert.equal(bal.remaining_annual, 2);

  // Requesting 3 working days (2026-02-16 Mon -> 2026-02-18 Wed) > 2 remaining -> MUST block when allow_advance = false
  await assert.rejects(
    () => createLeaveRequestWithLock({
      employee: emp,
      kind: 'leave',
      leaveType: { id: 1, leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1 },
      startDate: '2026-02-16',
      endDate: '2026-02-18',
      reason: 'Nghỉ phép gia đình 3 ngày'
    }, ctx),
    /không đủ|ứng phép âm đang tắt/i
  );

  // Toggle allow_advance ON -> AuditLogs recorded
  await updateLeavePolicy({ allow_advance: true }, { actor: 'admin', userId: 1 }, ctx);
  assert.equal(adapter.audits.some(a => a.action === 'update_leave_policy'), true);

  const reqAdv = await createLeaveRequestWithLock({
    employee: emp,
    kind: 'leave',
    leaveType: { id: 1, leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1 },
    startDate: '2026-02-16',
    endDate: '2026-02-18',
    reason: 'Nghỉ phép gia đình 3 ngày'
  }, ctx);
  assert.equal(reqAdv.is_advance_leave, true);

  // Approving without mandatory reason -> blocked
  await assert.rejects(
    () => reviewLeaveRequestWithLock({
      requestId: reqAdv.id,
      status: 'approved',
      reviewerUserId: 1,
      reviewerLabel: 'admin',
      reviewNote: 'ok'
    }, ctx),
    /bắt buộc nhập lý do/i
  );

  // Approving with approver + mandatory reason -> succeeds and balance goes negative (-1)
  await reviewLeaveRequestWithLock({
    requestId: reqAdv.id,
    status: 'approved',
    reviewerUserId: 1,
    reviewerLabel: 'admin',
    reviewNote: 'Giám đốc duyệt ứng trước 1 ngày phép'
  }, ctx);

  const balAfter = await getEmployeeLeaveBalanceFromLedger(20, 2026, ctx);
  assert.equal(balAfter.remaining_annual, -1);
});

test('Scenario 4: Carryover with/without cap & expiry + "Chờ HR xử lý" & HR resolution actions', async () => {
  // 4a. Pure evaluation: unlimited carryover & no expiry (defaults)
  const unlimited = evaluateCarryover({
    unusedDays: 7,
    policy: { ...DEFAULT_LEAVE_POLICY, allow_carryover: true, max_carryover_days: null, carryover_expiry_month_day: null },
    fromYear: 2025,
    asOfDate: '2026-06-01'
  });
  assert.equal(unlimited.carriedDays, 7);
  assert.equal(unlimited.needsHrReview, false);

  // 4b. With cap=4 and expiry='03-31': 7 unused -> 4 carried, 3 capExcess -> "Chờ HR xử lý"
  const emp = { id: 30, employee_code: 'NV30', full_name: 'Tran B', employment_status: 'active', join_date: '2024-01-01' };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront', allow_carryover: true, max_carryover_days: 4, carryover_expiry_month_day: '03-31' },
    ledger: [
      { id: 1, employee_id: 30, year: 2025, entry_type: 'accrual', delta: 12, date: '2025-01-01', actor: 'system', reason: '2025 quota' },
      { id: 2, employee_id: 30, year: 2025, entry_type: 'usage', delta: -5, date: '2025-05-01', actor: 'admin', reason: 'Used 5' }
    ]
  });

  // Evaluate after 03-31 (2026-04-05) with 1 day used before 03-31 -> 4 carried, 3 capExcess, 3 expired => 6 pending review ("Chờ HR xử lý")
  await adapter.insertLedgerRow({
    employee_id: 30, year: 2026, entry_type: 'usage', delta: -1, date: '2026-02-10', actor: 'admin', reason: 'Used 1 in Feb'
  });

  const evalRun = await runYearEndCarryoverEvaluation({ fromYear: 2025, asOfDate: '2026-04-05', actor: 'admin' }, { adapter });
  assert.equal(evalRun.reviews.length, 1);
  assert.equal(evalRun.reviews[0].status, 'Chờ HR xử lý');
  assert.equal(evalRun.reviews[0].carried_days, 4);
  assert.equal(evalRun.reviews[0].cap_excess_days, 3);
  assert.equal(evalRun.reviews[0].expired_days, 3);
  assert.equal(evalRun.reviews[0].pending_days, 6);

  // HR resolving without reason -> blocked
  await assert.rejects(
    () => resolveYearEndReview({ reviewId: evalRun.reviews[0].id, action: 'Trả tiền', reason: 'no', actor: 'hr' }, { adapter }),
    /tối thiểu 5 ký tự/i
  );

  // HR resolves with 'Trả tiền' & mandatory reason -> clears expired days, keeps audit log
  const resolved = await resolveYearEndReview({
    reviewId: evalRun.reviews[0].id,
    action: 'Trả tiền',
    reason: 'Chi trả phép tồn quá hạn theo quyết định HR',
    actor: 'hr_manager',
    userId: 9
  }, { adapter });
  assert.equal(resolved.status, 'Đã xử lý');
  assert.equal(resolved.action, 'Trả tiền');
  assert.equal(adapter.audits.some(a => a.action === 'resolve_year_end_review'), true);
});

test('Scenario 5: Incomplete working month (<50% vs >=50% worked + paid leave days per Decree 145)', () => {
  // Month with 25 normal working days (50% threshold = 12.5 days)
  const lt50 = isPartialMonthEligibleDecree145({ workedDays: 10, paidLeaveDays: 2, normalWorkingDays: 25 });
  assert.equal(lt50.countedDays, 12);
  assert.equal(lt50.eligible, false);

  const gte50 = isPartialMonthEligibleDecree145({ workedDays: 10.5, paidLeaveDays: 2, normalWorkingDays: 25 });
  assert.equal(gte50.countedDays, 12.5);
  assert.equal(gte50.eligible, true);

  const proRata = computeProRataAnnualEntitlement({
    employee: { id: 40, employment_status: 'active', join_date: '2025-01-01' },
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront' },
    year: 2026,
    monthWorkOverrides: {
      1: { workedDays: 8, paidLeaveDays: 0, normalWorkingDays: 25 },   // 32% -> 0
      2: { workedDays: 10, paidLeaveDays: 2, normalWorkingDays: 22 }  // 54.5% -> 1
    }
  });
  assert.equal(proRata.workedMonths, 11);
  assert.equal(proRata.accruedEntitlement, 11);
});

test('Scenario 6: Cross-year leave request (2026-12-30 -> 2027-01-04) checked & deducted per year', async () => {
  const emp = { id: 50, full_name: 'Le C', employment_status: 'active', join_date: '2024-01-01' };
  const holidays = [{ holiday_date: '2027-01-01', holiday_name: 'Tết Dương lịch', is_paid: 1 }];
  const paidHolidaySet = new Set(['2027-01-01']);

  // Verify calendar breakdown:
  // 2026-12-30 (Wed=1), 2026-12-31 (Thu=1) => 2026: 2 days
  // 2027-01-01 (Holiday=0), 2027-01-02 (Sat=0.5), 2027-01-03 (Sun=0), 2027-01-04 (Mon=1) => 2027: 1.5 days
  const buckets = splitWorkingLeaveDaysByYear('2026-12-30', '2027-01-04', paidHolidaySet);
  assert.deepEqual(buckets, [
    { year: 2026, days: 2 },
    { year: 2027, days: 1.5 }
  ]);

  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    holidays,
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'monthly', allow_advance: false }
  });

  // Evaluate as of 2027-02-01 (2026 has 12 days, 2027 has 2 days accrued)
  const ctx = { adapter, asOfDate: '2027-02-01' };
  const req = await createLeaveRequestWithLock({
    employee: emp,
    kind: 'leave',
    leaveType: { id: 1, leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1 },
    startDate: '2026-12-30',
    endDate: '2027-01-04',
    reason: 'Nghỉ Tết Dương lịch',
    allowPastDates: true
  }, ctx);

  assert.equal(req.total_days, 3.5);
  assert.deepEqual(req.year_breakdown, [
    { year: 2026, days: 2, paid_days: 2, unpaid_days: 0 },
    { year: 2027, days: 1.5, paid_days: 1.5, unpaid_days: 0 }
  ]);

  await reviewLeaveRequestWithLock({
    requestId: req.id,
    status: 'approved',
    reviewerUserId: 1,
    reviewerLabel: 'admin'
  }, ctx);

  const bal2026 = await getEmployeeLeaveBalanceFromLedger(50, 2026, ctx);
  const bal2027 = await getEmployeeLeaveBalanceFromLedger(50, 2027, ctx);
  assert.equal(bal2026.used_annual, 2);
  assert.equal(bal2026.remaining_annual, 10);
  assert.equal(bal2027.used_annual, 1.5);
  assert.equal(bal2027.remaining_annual, 0.5);
});

test('Scenario 7: Cancelling an approved request restores balance via compensating ledger entry', async () => {
  const emp = { id: 60, full_name: 'Pham D', employment_status: 'active', join_date: '2024-01-01' };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront', allow_advance: false }
  });
  const ctx = { adapter, asOfDate: '2026-05-01' };

  const req = await createLeaveRequestWithLock({
    employee: emp,
    kind: 'leave',
    leaveType: { id: 1, leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1 },
    startDate: '2026-05-11',
    endDate: '2026-05-13',
    reason: 'Nghỉ việc gia đình'
  }, ctx);

  await reviewLeaveRequestWithLock({
    requestId: req.id,
    status: 'approved',
    reviewerUserId: 1,
    reviewerLabel: 'admin'
  }, ctx);

  let bal = await getEmployeeLeaveBalanceFromLedger(60, 2026, ctx);
  assert.equal(bal.used_annual, 3);
  assert.equal(bal.remaining_annual, 9);

  await cancelLeaveRequestWithLock({
    requestId: req.id,
    actor: 'admin',
    userId: 1,
    reason: 'Hoãn lịch nghỉ'
  }, ctx);

  bal = await getEmployeeLeaveBalanceFromLedger(60, 2026, ctx);
  assert.equal(bal.used_annual, 0);
  assert.equal(bal.remaining_annual, 12);

  const ledger = await getEmployeeLeaveLedger(60, 2026, ctx);
  const refundRow = ledger.find(r => r.entry_type === 'cancellation_refund' && r.leave_request_id === req.id);
  assert.ok(refundRow);
  assert.equal(refundRow.delta, 3);
  assert.equal(refundRow.actor, 'admin');
});

test('Scenario 8: Two concurrent requests racing against remaining balance (only one succeeds)', async () => {
  const emp = { id: 70, full_name: 'Hoang E', employment_status: 'active', join_date: '2025-01-01' };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'monthly', allow_advance: false }
  });
  // As of 2026-02-01 -> exactly 2 days accrued
  const ctx = { adapter, asOfDate: '2026-02-01' };
  const annualType = { id: 1, leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1 };

  const results = await Promise.allSettled([
    createLeaveRequestWithLock({
      employee: emp,
      kind: 'leave',
      leaveType: annualType,
      startDate: '2026-02-02', // Mon-Tue = 2 days
      endDate: '2026-02-03',
      reason: 'Đơn nghỉ phép thứ nhất'
    }, ctx),
    createLeaveRequestWithLock({
      employee: emp,
      kind: 'leave',
      leaveType: annualType,
      startDate: '2026-02-09', // Mon-Tue = 2 days (non-overlapping, racing on same 2-day balance!)
      endDate: '2026-02-10',
      reason: 'Đơn nghỉ phép thứ hai'
    }, ctx)
  ]);

  const fulfilled = results.filter(r => r.status === 'fulfilled');
  const rejected = results.filter(r => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /không đủ|ứng phép âm đang tắt/i);

  const bal = await getEmployeeLeaveBalanceFromLedger(70, 2026, ctx);
  assert.equal(bal.pending_annual, 2);
  assert.equal(bal.available_annual, 0);
});

test('Scenario 9: Mid-year resignation unused-leave payout (Art. 113(3) & Khoản 3 Điều 67 NĐ 145/2020/NĐ-CP)', async () => {
  // Employee worked Jan..Jul 2026 (resigned 2026-07-20 -> July has 16.5/25 = 66% >= 50% -> 7 months accrued = 7 days)
  // Used 2 days in March 2026 -> 5 unused days remaining.
  // Preceding month (06/2026) contract salary = 26,000,000 VND, standard work days = 26 -> 1,000,000/day -> 5,000,000 VND payout.
  const emp = {
    id: 80,
    employee_code: 'NV80',
    full_name: 'Vo F',
    employment_status: 'resigned',
    join_date: '2024-01-01',
    termination_date: '2026-07-20'
  };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'monthly', allow_advance: false },
    ledger: [
      { id: 1, employee_id: 80, year: 2026, entry_type: 'usage', delta: -2, date: '2026-03-10', actor: 'admin', reason: 'Used 2 days', leave_request_id: 999 }
    ]
  });

  const bal = await getEmployeeLeaveBalanceFromLedger(80, 2026, { adapter, asOfDate: '2026-07-20' });
  assert.equal(bal.worked_months, 7);
  assert.equal(bal.annual_quota, 7);
  assert.equal(bal.used_annual, 2);
  assert.equal(bal.remaining_annual, 5);

  const payout = computeResignationUnusedLeavePayout({
    employee: emp,
    remainingUnusedDays: bal.remaining_annual,
    precedingMonthContractSalary: 26_000_000,
    standardWorkDays: 26,
    terminationDate: '2026-07-20'
  });
  assert.equal(payout.preceding_month, '06/2026');
  assert.equal(payout.remaining_unused_days, 5);
  assert.equal(payout.daily_wage, 1_000_000);
  assert.equal(payout.payout_amount, 5_000_000);
  assert.match(payout.legal_basis, /Điều 67 NĐ 145\/2020\/NĐ-CP/);
});

test('Non-deducting leave types (SICK, MATERNITY, MARRIAGE, BEREAVEMENT, UNPAID) & Probation 0 annual leave', async () => {
  const emp = { id: 90, full_name: 'Do G', employment_status: 'active', join_date: '2025-01-01' };
  const probEmp = { id: 91, full_name: 'Thu Viec H', employment_status: 'probation', join_date: '2026-01-01' };
  const adapter = createInMemoryLeaveAdapter({
    employees: [emp, probEmp],
    policy: { ...DEFAULT_LEAVE_POLICY, accrual_mode: 'upfront', allow_advance: false }
  });
  const ctx = { adapter, asOfDate: '2026-05-01' };

  for (const code of ['SICK', 'MATERNITY', 'MARRIAGE', 'CHILD_MARRIAGE', 'BEREAVEMENT', 'UNPAID']) {
    const lt = DEFAULT_LEAVE_TYPES.find(t => t.leave_code === code);
    const req = await createLeaveRequestWithLock({
      employee: emp,
      kind: 'leave',
      leaveType: { id: 2, ...lt },
      startDate: '2026-06-01',
      endDate: '2026-06-02',
      reason: `Nghỉ ${code}`
    }, ctx);
    await reviewLeaveRequestWithLock({
      requestId: req.id,
      status: 'approved',
      reviewerUserId: 1,
      reviewerLabel: 'admin'
    }, ctx);
    await cancelLeaveRequestWithLock({ requestId: req.id, actor: 'admin', reason: 'cleanup' }, ctx);
  }

  const bal = await getEmployeeLeaveBalanceFromLedger(90, 2026, ctx);
  assert.equal(bal.used_annual, 0);
  assert.equal(bal.remaining_annual, 12);

  const probBal = await getEmployeeLeaveBalanceFromLedger(91, 2026, ctx);
  assert.equal(probBal.is_probation, true);
  assert.equal(probBal.annual_quota, 0);
  assert.equal(probBal.remaining_annual, 0);

  const probPricing = computeLeavePricing({
    kind: 'leave',
    leaveType: DEFAULT_LEAVE_TYPES.find(t => t.leave_code === 'ANNUAL'),
    employee: probEmp,
    totalDays: 2,
    remainingAnnual: 0
  });
  assert.equal(probPricing.is_paid, 0);
  assert.equal(probPricing.paid_days, 0);
  assert.equal(probPricing.unpaid_days, 2);

  const policy = await getLeavePolicy(ctx);
  assert.equal(policy.annual_entitlement_days, 12);
});
