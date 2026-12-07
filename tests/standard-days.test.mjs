import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEGAL_SETTINGS_2026,
  DEFAULT_STANDARD_WORK_DAYS,
  calculatePayrollItem,
  compareStandardWorkDaysImpact,
  computeCalendarStandardWorkDays,
  normalizePayrollSettings,
  resolveStandardWorkDays
} from '../src/services/payrollEngine.js';

test('Single source of truth DEFAULT_STANDARD_WORK_DAYS is 26 and exposed in DEFAULT_LEGAL_SETTINGS_2026', () => {
  assert.equal(DEFAULT_STANDARD_WORK_DAYS, 26);
  assert.equal(DEFAULT_LEGAL_SETTINGS_2026.standard_work_days, 26);

  const normalizedDefault = normalizePayrollSettings({});
  assert.equal(normalizedDefault.standard_work_days, 26);

  const configured24 = normalizePayrollSettings({ standard_work_days: 24 });
  assert.equal(configured24.standard_work_days, 24);

  const invalidFallsBack = normalizePayrollSettings({ standard_work_days: 99 });
  assert.equal(invalidFallsBack.standard_work_days, 26);
});

test('resolveStandardWorkDays unifies configured 26 days and flags calendar discrepancies', () => {
  // Dec 2026: Mon-Fri + 0.5 Sat = 25 calendar days vs configured 26
  const dec2026 = resolveStandardWorkDays({
    settings: normalizePayrollSettings({}),
    month: 12,
    year: 2026
  });
  assert.equal(dec2026.standardWorkDays, 26);
  assert.equal(dec2026.calendarWorkDays, 25);
  assert.equal(dec2026.differsFromCalendar, true);
  assert.equal(dec2026.difference, 1);

  // Feb 2026: Mon-Fri + 0.5 Sat = 22 calendar days vs configured 26
  const feb2026 = resolveStandardWorkDays({
    settings: normalizePayrollSettings({}),
    month: 2,
    year: 2026
  });
  assert.equal(feb2026.standardWorkDays, 26);
  assert.equal(feb2026.calendarWorkDays, 22);
  assert.equal(feb2026.differsFromCalendar, true);
  assert.equal(feb2026.difference, 4);

  // When configured standard_work_days matches calendar days (e.g. 25 in Dec 2026)
  const matched = resolveStandardWorkDays({
    settings: normalizePayrollSettings({ standard_work_days: 25 }),
    month: 12,
    year: 2026
  });
  assert.equal(matched.standardWorkDays, 25);
  assert.equal(matched.calendarWorkDays, 25);
  assert.equal(matched.differsFromCalendar, false);
  assert.equal(matched.difference, 0);
});

test('calculatePayrollItem uses configured standard_work_days without altering tax/SI formulas', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const settings = normalizePayrollSettings({ standard_work_days: 26 });

  const withDefaultItem = calculatePayrollItem(
    { actual_work_days: 26, base_salary: 26_000_000, insurance_salary: 26_000_000 },
    emp,
    settings,
    { month: 12, year: 2026 }
  );
  assert.equal(withDefaultItem.standard_work_days, 26);
  assert.equal(withDefaultItem.salary_by_work_days, 26_000_000);
  assert.equal(withDefaultItem.social_insurance_employee, 2_080_000);
  assert.equal(withDefaultItem.health_insurance_employee, 390_000);
  assert.equal(withDefaultItem.unemployment_insurance_employee, 260_000);
});

test('compareStandardWorkDaysImpact prepares dry-run before/after comparison for TEST_ verification', () => {
  const items = [
    {
      employee_id: 901,
      employee_code: 'TEST_001',
      employee_name: 'TEST_Nguyen Van A',
      standard_work_days: 25,
      actual_work_days: 25,
      base_salary: 26_000_000,
      insurance_salary: 26_000_000,
      allowance_total: 2_600_000,
      employee: { employment_status: 'active', social_insurance_status: 'has_number' }
    }
  ];

  const decCalendar = computeCalendarStandardWorkDays(12, 2026);
  assert.equal(decCalendar, 25);

  const report = compareStandardWorkDaysImpact(items, {
    beforeStandardDays: decCalendar,
    afterStandardDays: DEFAULT_STANDARD_WORK_DAYS,
    settings: DEFAULT_LEGAL_SETTINGS_2026,
    month: 12,
    year: 2026
  });

  assert.equal(report.length, 1);
  assert.equal(report[0].employee_code, 'TEST_001');
  assert.equal(report[0].before_standard_work_days, 25);
  assert.equal(report[0].after_standard_work_days, 26);
  assert.equal(report[0].before_gross, 28_600_000);
  assert.equal(report[0].after_gross, 27_500_000);
  assert.equal(report[0].diff_gross, -1_100_000);
  assert.ok(report[0].diff_net < 0);
});
