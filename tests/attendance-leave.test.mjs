import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEAVE_TYPES,
  DEFAULT_SHIFTS,
  LOCKED_PAYROLL_STATUSES,
  LUNAR_HOLIDAYS_BY_YEAR,
  buildDefaultHolidaysForYear,
  computeLeavePricing,
  computeNightHours,
  computeNightOtWeight,
  computePunchMetrics
} from '../src/services/attendanceMath.js';

const HC_SHIFT = DEFAULT_SHIFTS.find(s => s.shift_code === 'HC');
const NIGHT_SHIFT = {
  shift_code: 'DEM',
  shift_name: 'Ca đêm',
  start_time: '22:00',
  end_time: '06:00',
  break_start: null,
  break_end: null,
  work_hours: 8,
  grace_minutes: 10,
  overtime_multiplier: 1.5
};

test('Saturday half-day punch (08:00-12:00) yields 0.5 work unit and 0 early leave', () => {
  // 2026-04-11 is a Saturday
  const metrics = computePunchMetrics({
    checkInDate: new Date('2026-04-11T08:00:00+07:00'),
    checkOutDate: new Date('2026-04-11T12:00:00+07:00'),
    shift: HC_SHIFT
  });

  assert.equal(metrics.workedHours, 4);
  assert.equal(metrics.workUnit, 0.5);
  assert.equal(metrics.earlyLeaveMinutes, 0);
  assert.equal(metrics.lateMinutes, 0);
  assert.equal(metrics.overtimeHours, 0);
  assert.equal(metrics.nightHours, 0);
  assert.equal(metrics.status, 'present');
});

test('Overnight shift (22:00-06:00) computes 8 night hours, 1.0 unit, and 0 early leave', () => {
  const checkInDate = new Date('2026-04-10T22:00:00+07:00');
  const checkOutDate = new Date('2026-04-11T06:00:00+07:00');

  assert.equal(computeNightHours(checkInDate, checkOutDate), 8);

  const metrics = computePunchMetrics({ checkInDate, checkOutDate, shift: NIGHT_SHIFT });
  assert.equal(metrics.workedHours, 8);
  assert.equal(metrics.nightHours, 8);
  assert.equal(metrics.normalNightHours, 8);
  assert.equal(metrics.nightOtHours, 0);
  assert.equal(metrics.earlyLeaveMinutes, 0);
  assert.equal(metrics.overtimeHours, 0);
  assert.equal(metrics.workUnit, 1);
  assert.equal(metrics.status, 'present');
});

test('Saturday overnight shift (22:00-06:00) is not misclassified as Saturday half-day', () => {
  // 2026-04-11 is Saturday
  const metrics = computePunchMetrics({
    checkInDate: new Date('2026-04-11T22:00:00+07:00'),
    checkOutDate: new Date('2026-04-12T06:00:00+07:00'),
    shift: NIGHT_SHIFT
  });

  assert.equal(metrics.workedHours, 8);
  assert.equal(metrics.nightHours, 8);
  assert.equal(metrics.overtimeHours, 0);
  assert.equal(metrics.earlyLeaveMinutes, 0);
  assert.equal(metrics.workUnit, 1);
});

test('Day shift extending past 22:00 splits daytime OT and night OT hours accurately', () => {
  // 2026-04-10 (Friday): HC shift 08:00-17:30, stays until 23:30 => 6h OT (4.5h day OT + 1.5h night OT)
  const metrics = computePunchMetrics({
    checkInDate: new Date('2026-04-10T08:00:00+07:00'),
    checkOutDate: new Date('2026-04-10T23:30:00+07:00'),
    shift: HC_SHIFT
  });

  assert.equal(metrics.overtimeHours, 6);
  assert.equal(metrics.nightHours, 1.5);
  assert.equal(metrics.nightOtHours, 1.5);
  assert.equal(metrics.normalNightHours, 0);
});

test('Unworked time beyond grace reduces workUnit proportionally without punitive fine', () => {
  // 2026-04-10 (Friday): 09:00-17:30 => 7h net work instead of 8h (50 min late after 10 min grace)
  const lateDay = computePunchMetrics({
    checkInDate: new Date('2026-04-10T09:00:00+07:00'),
    checkOutDate: new Date('2026-04-10T17:30:00+07:00'),
    shift: HC_SHIFT
  });
  assert.equal(lateDay.lateMinutes, 50);
  assert.equal(lateDay.workedHours, 7);
  assert.equal(lateDay.workUnit, 0.88);
  assert.equal(lateDay.status, 'late');

  // Within grace period (08:08-17:30): still earns full 1.0 unit
  const withinGrace = computePunchMetrics({
    checkInDate: new Date('2026-04-10T08:08:00+07:00'),
    checkOutDate: new Date('2026-04-10T17:30:00+07:00'),
    shift: HC_SHIFT
  });
  assert.equal(withinGrace.lateMinutes, 0);
  assert.equal(withinGrace.workUnit, 1);
});

test('computeNightOtWeight applies Art. 98 BLLĐ 2019 rates (2.1x / 2.7x / 3.9x + 0.3x normal night)', () => {
  // Weekday night OT: 1.5 + 0.3 + 0.2*1.5 = 2.1
  const regular = computeNightOtWeight({
    otHours: 4,
    nightOtHours: 2,
    normalNightHours: 3,
    dayType: 'regular'
  });
  assert.equal(regular.dayOtRate, 1.5);
  assert.equal(regular.nightOtRate, 2.1);
  assert.equal(regular.dayOtHours, 2);
  assert.equal(regular.nightOtHours, 2);
  // 2 * 1.5 + 2 * 2.1 + 3 * 0.3 = 3.0 + 4.2 + 0.9 = 8.1
  assert.equal(regular.weightedHours, 8.1);

  // Sunday night OT: 2.0 + 0.3 + 0.2*2.0 = 2.7
  const sunday = computeNightOtWeight({
    otHours: 5,
    nightOtHours: 2,
    normalNightHours: 0,
    dayType: 'sunday'
  });
  assert.equal(sunday.dayOtRate, 2.0);
  assert.equal(sunday.nightOtRate, 2.7);
  // 3 * 2.0 + 2 * 2.7 = 6.0 + 5.4 = 11.4
  assert.equal(sunday.weightedHours, 11.4);

  // Holiday night OT: 3.0 + 0.3 + 0.2*3.0 = 3.9
  const holiday = computeNightOtWeight({
    otHours: 4,
    nightOtHours: 4,
    normalNightHours: 0,
    dayType: 'holiday'
  });
  assert.equal(holiday.dayOtRate, 3.0);
  assert.equal(holiday.nightOtRate, 3.9);
  // 4 * 3.9 = 15.6
  assert.equal(holiday.weightedHours, 15.6);
});

test('Tết Nguyên Đán 2026 (2026-02-16..2026-02-20) is present in default 2026 holidays', () => {
  const lunarDates2026 = (LUNAR_HOLIDAYS_BY_YEAR[2026] || []).map(h => h.holiday_date);
  const allDates2026 = buildDefaultHolidaysForYear(2026).map(h => h.holiday_date);

  for (const dt of ['2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20']) {
    assert.ok(lunarDates2026.includes(dt), `Expected ${dt} in LUNAR_HOLIDAYS_BY_YEAR[2026]`);
    assert.ok(allDates2026.includes(dt), `Expected ${dt} in buildDefaultHolidaysForYear(2026)`);
  }
});

test('DEFAULT_LEAVE_TYPES configures SICK as unpaid by company (is_paid: 0) and LOCKED_PAYROLL_STATUSES includes attendance_locked', () => {
  const sick = DEFAULT_LEAVE_TYPES.find(t => t.leave_code === 'SICK');
  assert.ok(sick);
  assert.equal(sick.is_paid, 0);
  assert.deepEqual(LOCKED_PAYROLL_STATUSES, ['attendance_locked', 'calculated', 'approved', 'paid', 'closed']);
});

test('computeLeavePricing keeps MARRIAGE, CHILD_MARRIAGE, and BEREAVEMENT paid even at 0 annual balance', () => {
  const emp = { id: 1, employment_status: 'active' };
  for (const code of ['MARRIAGE', 'CHILD_MARRIAGE', 'BEREAVEMENT']) {
    const leaveType = DEFAULT_LEAVE_TYPES.find(t => t.leave_code === code);
    const res = computeLeavePricing({
      kind: 'leave',
      leaveType,
      employee: emp,
      totalDays: 3,
      remainingAnnual: 0
    });
    assert.equal(res.is_paid, 1, `${code} must stay paid at 0 annual balance`);
    assert.equal(res.isPaid, 1);
    assert.equal(res.paid_days, 3);
    assert.equal(res.unpaid_days, 0);
  }
});

test('computeLeavePricing splits excess ANNUAL leave into paid_days and unpaid_days with pricing_note', () => {
  const emp = { id: 1, employment_status: 'active' };
  const annual = DEFAULT_LEAVE_TYPES.find(t => t.leave_code === 'ANNUAL');

  // Partial balance: 2 remaining out of 5 requested => 2 paid, 3 unpaid
  const split = computeLeavePricing({
    kind: 'leave',
    leaveType: annual,
    employee: emp,
    totalDays: 5,
    remainingAnnual: 2
  });
  assert.equal(split.is_paid, 1);
  assert.equal(split.paid_days, 2);
  assert.equal(split.unpaid_days, 3);
  assert.ok(split.pricing_note && split.pricing_note.includes('2') && split.pricing_note.includes('3'));

  // Sufficient balance: 5 remaining out of 3 requested => 3 paid, 0 unpaid
  const full = computeLeavePricing({
    kind: 'leave',
    leaveType: annual,
    employee: emp,
    totalDays: 3,
    remainingAnnual: 5
  });
  assert.equal(full.is_paid, 1);
  assert.equal(full.paid_days, 3);
  assert.equal(full.unpaid_days, 0);

  // Exhausted balance: 0 remaining out of 2 requested => 0 paid, 2 unpaid
  const zero = computeLeavePricing({
    kind: 'leave',
    leaveType: annual,
    employee: emp,
    totalDays: 2,
    remainingAnnual: 0
  });
  assert.equal(zero.is_paid, 0);
  assert.equal(zero.paid_days, 0);
  assert.equal(zero.unpaid_days, 2);
  assert.ok(zero.pricing_note);

  // Probation employee taking ANNUAL => unpaid
  const probation = computeLeavePricing({
    kind: 'leave',
    leaveType: annual,
    employee: { id: 2, employment_status: 'probation' },
    totalDays: 2,
    remainingAnnual: 0
  });
  assert.equal(probation.is_paid, 0);
  assert.equal(probation.paid_days, 0);
  assert.equal(probation.unpaid_days, 2);
});
