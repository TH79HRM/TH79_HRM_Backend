import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEGAL_SETTINGS_2026,
  REGION_MIN_WAGE_2026,
  resolveStatutoryCaps,
  computeCalendarStandardWorkDays,
  normalizePayrollSettings,
  calculatePit,
  calculatePayrollItem,
  validateAndBuildAdjustmentLogs
} from '../src/services/payrollEngine.js';

test('PIT 2026 5-bracket progressive boundaries (11 boundary cases)', () => {
  const cases = [
    [-5_000_000, 0],
    [0, 0],
    [1_000_000, 50_000],
    [10_000_000, 500_000],
    [10_000_001, 500_000],       // 500,000 + 0.1 -> rounds to 500,000
    [10_000_010, 500_001],       // 500,000 + 1 -> 500,001
    [20_000_000, 1_500_000],     // 500k + 10M*10%
    [30_000_000, 2_500_000],     // 500k + 20M*10%
    [60_000_000, 8_500_000],     // 2.5M + 30M*20%
    [100_000_000, 20_500_000],   // 8.5M + 40M*30%
    [120_000_000, 27_500_000]    // 20.5M + 20M*35%
  ];
  for (const [taxable, expected] of cases) {
    assert.equal(
      calculatePit(taxable, DEFAULT_LEGAL_SETTINGS_2026.pit_brackets),
      expected,
      `PIT for taxable=${taxable} should be ${expected}`
    );
  }
});

test('Dependents deduction (0 / 1 / 3 dependents) with 15.5M personal & 6.2M dependent', () => {
  const baseItem = {
    standard_work_days: 26,
    actual_work_days: 26,
    base_salary: 40_000_000,
    insurance_salary: 40_000_000,
    allowance_total: 0
  };
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };

  // SI = 40M * 10.5% = 4,200,000 (BHXH 3.2M, BHYT 600k, BHTN 400k)
  const r0 = calculatePayrollItem({ ...baseItem, tax_dependents: 0 }, emp, DEFAULT_LEGAL_SETTINGS_2026, { month: 5, year: 2026 });
  assert.equal(r0.social_insurance_employee, 3_200_000);
  assert.equal(r0.health_insurance_employee, 600_000);
  assert.equal(r0.unemployment_insurance_employee, 400_000);
  // Taxable = 40M - 4.2M - 15.5M = 20,300,000 -> PIT = 500k + 10.3M*10% = 1,530,000
  assert.equal(r0.taxable_income, 20_300_000);
  assert.equal(r0.personal_income_tax, 1_530_000);

  const r1 = calculatePayrollItem({ ...baseItem, tax_dependents: 1 }, emp, DEFAULT_LEGAL_SETTINGS_2026, { month: 5, year: 2026 });
  // Taxable = 20.3M - 6.2M = 14,100,000 -> PIT = 500k + 4.1M*10% = 910,000
  assert.equal(r1.taxable_income, 14_100_000);
  assert.equal(r1.personal_income_tax, 910_000);

  const r3 = calculatePayrollItem({ ...baseItem, tax_dependents: 3 }, emp, DEFAULT_LEGAL_SETTINGS_2026, { month: 5, year: 2026 });
  // Taxable = 20.3M - 18.6M = 1,700,000 -> PIT = 1.7M*5% = 85,000
  assert.equal(r3.taxable_income, 1_700_000);
  assert.equal(r3.personal_income_tax, 85_000);
});

test('SI floor warning (NĐ 293/2025/NĐ-CP regions I–IV)', () => {
  assert.deepEqual(REGION_MIN_WAGE_2026, {
    1: 5_310_000,
    2: 4_730_000,
    3: 4_140_000,
    4: 3_700_000
  });

  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const below = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 5_000_000, insurance_salary: 5_000_000 },
    emp,
    { region: 1 },
    { month: 4, year: 2026 }
  );
  assert.equal(below.below_si_floor, true);

  const atFloor = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 5_310_000, insurance_salary: 5_310_000 },
    emp,
    { region: 1 },
    { month: 4, year: 2026 }
  );
  assert.equal(atFloor.below_si_floor, false);

  const r2Ok = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 4_800_000, insurance_salary: 4_800_000 },
    emp,
    { region: 2 },
    { month: 4, year: 2026 }
  );
  assert.equal(r2Ok.below_si_floor, false);
});

test('BHXH/BHYT caps: 46.8M (H1 2026) vs 50.6M (from 07/2026 NĐ 161/2026/NĐ-CP) & employer rates', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const item = {
    standard_work_days: 26,
    actual_work_days: 26,
    base_salary: 60_000_000,
    insurance_salary: 60_000_000
  };

  // June 2026 -> 46,800,000 cap
  const h1 = calculatePayrollItem(item, emp, DEFAULT_LEGAL_SETTINGS_2026, { month: 6, year: 2026 });
  assert.equal(h1.social_insurance_employee, 3_744_000);   // 46.8M * 8%
  assert.equal(h1.health_insurance_employee, 702_000);     // 46.8M * 1.5%
  assert.equal(h1.unemployment_insurance_employee, 600_000); // 60M * 1% (below 106.2M BHTN cap)
  assert.equal(h1.employer_social_insurance, 8_190_000);   // 46.8M * 17.5%
  assert.equal(h1.employer_health_insurance, 1_404_000);   // 46.8M * 3%
  assert.equal(h1.employer_unemployment_insurance, 600_000); // 60M * 1%

  // July 2026 -> 50,600,000 cap
  const h2 = calculatePayrollItem(item, emp, DEFAULT_LEGAL_SETTINGS_2026, { month: 7, year: 2026 });
  assert.equal(h2.social_insurance_employee, 4_048_000);   // 50.6M * 8%
  assert.equal(h2.health_insurance_employee, 759_000);     // 50.6M * 1.5%
  assert.equal(h2.unemployment_insurance_employee, 600_000);
  assert.equal(h2.employer_social_insurance, 8_855_000);   // 50.6M * 17.5%
  assert.equal(h2.employer_health_insurance, 1_518_000);   // 50.6M * 3%

  // 2027 -> still 50,600,000 cap
  assert.equal(resolveStatutoryCaps(1, 2027, 1).si_bhxh_bhyt_cap, 50_600_000);
});

test('BHTN 20×LTT regional caps (Vùng I–IV)', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const item = {
    standard_work_days: 26,
    actual_work_days: 26,
    base_salary: 150_000_000,
    insurance_salary: 150_000_000
  };

  for (const [region, expectedCap] of [
    [1, 106_200_000],
    [2, 94_600_000],
    [3, 82_800_000],
    [4, 74_000_000]
  ]) {
    const caps = resolveStatutoryCaps(7, 2026, region);
    assert.equal(caps.si_bhtn_cap, expectedCap);
    const res = calculatePayrollItem(item, emp, { region }, { month: 7, year: 2026 });
    assert.equal(res.unemployment_insurance_employee, Math.round(expectedCap * 0.01));
    assert.equal(res.employer_unemployment_insurance, Math.round(expectedCap * 0.01));
  }
});

test('14-day unpaid/absent SI exemption (K5 Đ33 Luật BHXH 41/2024)', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };

  // 26 - 12 = 14 unpaid days -> EXEMPT
  const exempt = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 12, base_salary: 20_000_000, insurance_salary: 20_000_000 },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(exempt.si_exempt_reason, 'unpaid_14_days');
  assert.equal(exempt.social_insurance_employee, 0);
  assert.equal(exempt.health_insurance_employee, 0);
  assert.equal(exempt.unemployment_insurance_employee, 0);
  assert.equal(exempt.employer_insurance_total, 0);

  // 26 - 12.5 = 13.5 unpaid days -> NOT exempt
  const notExempt = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 12.5, base_salary: 20_000_000, insurance_salary: 20_000_000 },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(notExempt.si_exempt_reason, null);
  assert.equal(notExempt.social_insurance_employee, 1_600_000);
  assert.equal(notExempt.health_insurance_employee, 300_000);
  assert.equal(notExempt.unemployment_insurance_employee, 200_000);
});

test('External SI / not_yet status exempts SI/HI/UI', () => {
  for (const status of ['not_yet', 'external_company']) {
    const res = calculatePayrollItem(
      { standard_work_days: 26, actual_work_days: 26, base_salary: 15_000_000, insurance_salary: 15_000_000 },
      { employment_status: 'active', social_insurance_status: status },
      DEFAULT_LEGAL_SETTINGS_2026,
      { month: 5, year: 2026 }
    );
    assert.equal(res.si_exempt_reason, 'external_si');
    assert.equal(res.social_insurance_employee, 0);
    assert.equal(res.employer_insurance_total, 0);
  }
});

test('Probation: 0% SI + 10% flat PIT (>= 2M) vs < 2M vs Cam kết 08', () => {
  // Case 1: Probation earning 10M without Cam kết 08 -> 0% SI, 10% flat PIT = 1,000,000
  const prob = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 12_000_000, probation_salary: 10_000_000 },
    { employment_status: 'probation', has_tax_commitment_08: false },
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(prob.applied_salary, 10_000_000);
  assert.equal(prob.si_exempt_reason, 'probation');
  assert.equal(prob.social_insurance_employee, 0);
  assert.equal(prob.health_insurance_employee, 0);
  assert.equal(prob.unemployment_insurance_employee, 0);
  assert.equal(prob.pit_mode, 'flat_10_probation');
  assert.equal(prob.personal_income_tax, 1_000_000);

  // Case 2: Probation earning < 2M -> 0 PIT
  const probLow = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 4, base_salary: 12_000_000, probation_salary: 10_000_000 },
    { employment_status: 'probation', has_tax_commitment_08: false },
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.ok(probLow.gross_salary < 2_000_000);
  assert.equal(probLow.pit_mode, 'flat_10_probation');
  assert.equal(probLow.personal_income_tax, 0);

  // Case 3: Probation WITH Cam kết 08 -> progressive mode -> 0 PIT for 10M (< 15.5M personal deduction)
  const probCk08 = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 12_000_000, probation_salary: 10_000_000 },
    { employment_status: 'probation', has_tax_commitment_08: true },
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(probCk08.si_exempt_reason, 'probation');
  assert.equal(probCk08.pit_mode, 'progressive');
  assert.equal(probCk08.personal_income_tax, 0);
});

test('Explicit insurance_salary = 0 stays 0 (no fallback to base_salary)', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };

  const zeroIns = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 26, base_salary: 20_000_000, insurance_salary: 0 },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(zeroIns.insurance_salary, 0);
  assert.equal(zeroIns.si_exempt_reason, 'zero_base');
  assert.equal(zeroIns.social_insurance_employee, 0);
  assert.equal(zeroIns.health_insurance_employee, 0);
  assert.equal(zeroIns.unemployment_insurance_employee, 0);

  // Null/undefined/empty falls back to base_salary
  for (const blank of [null, undefined, '']) {
    const fallback = calculatePayrollItem(
      { standard_work_days: 26, actual_work_days: 26, base_salary: 20_000_000, insurance_salary: blank },
      emp,
      DEFAULT_LEGAL_SETTINGS_2026,
      { month: 5, year: 2026 }
    );
    assert.equal(fallback.insurance_salary, 20_000_000);
    assert.equal(fallback.si_exempt_reason, null);
    assert.equal(fallback.social_insurance_employee, 1_600_000);
  }
});

test('0-work-day allowance = 0 (no ghost gross) and prorate_allowances toggle', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };

  // 0 work days -> effective_allowance MUST be 0 (fixes 4M ghost gross)
  const zeroWork = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 0, base_salary: 15_000_000, allowance_total: 4_000_000 },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(zeroWork.effective_allowance, 0);
  assert.equal(zeroWork.gross_salary, 0);
  assert.equal(zeroWork.si_exempt_reason, 'no_work');
  assert.equal(zeroWork.net_salary, 0);

  // Half month with prorate_allowances = true -> 2M
  const prorated = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 13, base_salary: 15_000_000, allowance_total: 4_000_000 },
    emp,
    { ...DEFAULT_LEGAL_SETTINGS_2026, prorate_allowances: true },
    { month: 5, year: 2026 }
  );
  assert.equal(prorated.effective_allowance, 2_000_000);

  // Half month with prorate_allowances = false -> full 4M
  const fixed = calculatePayrollItem(
    { standard_work_days: 26, actual_work_days: 13, base_salary: 15_000_000, allowance_total: 4_000_000 },
    emp,
    { ...DEFAULT_LEGAL_SETTINGS_2026, prorate_allowances: false },
    { month: 5, year: 2026 }
  );
  assert.equal(fixed.effective_allowance, 4_000_000);
});

test('100% OT PIT exemption (K8 Đ4 Luật 109/2025/QH15)', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const item = {
    standard_work_days: 26,
    actual_work_days: 26,
    base_salary: 20_000_000,
    insurance_salary: 20_000_000,
    overtime_pay: 10_000_000
  };

  // full_2026: gross = 30M, exempt OT = 10M, SI = 2.1M, taxable = 20M - 2.1M - 15.5M = 2.4M -> PIT = 120,000
  const exemptMode = calculatePayrollItem(item, emp, { ot_tax_exempt_mode: 'full_2026' }, { month: 5, year: 2026 });
  assert.equal(exemptMode.gross_salary, 30_000_000);
  assert.equal(exemptMode.exempt_ot_pay, 10_000_000);
  assert.equal(exemptMode.taxable_income, 2_400_000);
  assert.equal(exemptMode.personal_income_tax, 120_000);

  // none: gross = 30M, exempt OT = 0, taxable = 30M - 2.1M - 15.5M = 12.4M -> PIT = 500k + 2.4M*10% = 740,000
  const taxedMode = calculatePayrollItem(item, emp, { ot_tax_exempt_mode: 'none' }, { month: 5, year: 2026 });
  assert.equal(taxedMode.exempt_ot_pay, 0);
  assert.equal(taxedMode.taxable_income, 12_400_000);
  assert.equal(taxedMode.personal_income_tax, 740_000);
});

test('Calendar standard work days (Mon-Fri = 1.0, Sat = 0.5, Sun = 0)', () => {
  assert.equal(computeCalendarStandardWorkDays(2, 2026), 22);
  assert.equal(computeCalendarStandardWorkDays(2, 2028), 23);   // leap year
  assert.equal(computeCalendarStandardWorkDays(4, 2026), 24);
  assert.equal(computeCalendarStandardWorkDays(5, 2026), 23.5);
  assert.equal(computeCalendarStandardWorkDays(12, 2026), 25);
});

test('Negative net salary clamped to 0 with negative_net_deficit & late_penalty is not deducted from payroll', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'external_company' };
  const res = calculatePayrollItem(
    {
      standard_work_days: 26,
      actual_work_days: 13,
      base_salary: 10_000_000,
      advance_deduction: 4_000_000,
      late_penalty: 500_000,
      other_deduction: 2_000_000
    },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  // Gross = 5,000,000; Total deduction = 4,000,000 + 2,000,000 = 6,000,000 (late_penalty ignored) -> Net = 0, deficit = 1,000,000
  assert.equal(res.gross_salary, 5_000_000);
  assert.equal(res.advance_deduction, 4_000_000);
  assert.equal(res.late_penalty, undefined);
  assert.equal(res.total_deduction, 6_000_000);
  assert.equal(res.net_salary, 0);
  assert.equal(res.negative_net_deficit, 1_000_000);

  // Also verify net_salary = gross - insurance - pit - other remaining deductions (no late_penalty)
  const resPositive = calculatePayrollItem(
    {
      standard_work_days: 26,
      actual_work_days: 26,
      base_salary: 10_000_000,
      advance_deduction: 1_000_000,
      late_penalty: 300_000,
      other_deduction: 500_000
    },
    emp,
    DEFAULT_LEGAL_SETTINGS_2026,
    { month: 5, year: 2026 }
  );
  assert.equal(resPositive.gross_salary, 10_000_000);
  assert.equal(resPositive.total_deduction, 1_500_000);
  assert.equal(resPositive.net_salary, 8_500_000);
});

test('Manual deduction preservation when manual_deductions=true vs forceAuto=true', () => {
  const emp = { employment_status: 'active', social_insurance_status: 'has_number' };
  const item = {
    standard_work_days: 26,
    actual_work_days: 26,
    base_salary: 20_000_000,
    insurance_salary: 20_000_000,
    manual_deductions: true,
    social_insurance_employee: 999_000,
    health_insurance_employee: 111_000,
    unemployment_insurance_employee: 55_000,
    personal_income_tax: 222_000
  };

  const kept = calculatePayrollItem(item, emp, DEFAULT_LEGAL_SETTINGS_2026, { forceAuto: false, month: 5, year: 2026 });
  assert.equal(kept.manual_deductions, true);
  assert.equal(kept.social_insurance_employee, 999_000);
  assert.equal(kept.health_insurance_employee, 111_000);
  assert.equal(kept.unemployment_insurance_employee, 55_000);
  assert.equal(kept.personal_income_tax, 222_000);

  const forced = calculatePayrollItem(item, emp, DEFAULT_LEGAL_SETTINGS_2026, { forceAuto: true, month: 5, year: 2026 });
  assert.equal(forced.manual_deductions, false);
  assert.equal(forced.social_insurance_employee, 1_600_000);
  assert.equal(forced.health_insurance_employee, 300_000);
  assert.equal(forced.unemployment_insurance_employee, 200_000);
  assert.equal(forced.personal_income_tax, 120_000);
});

test('normalizePayrollSettings preserves version, effective_from, and resolves H2 2026 cap', () => {
  const s = normalizePayrollSettings(
    { version: 'LEGAL-2026-v2', effective_from: '2026-07-01', region: 2 },
    { month: 7, year: 2026 }
  );
  assert.equal(s.version, 'LEGAL-2026-v2');
  assert.equal(s.effective_from, '2026-07-01');
  assert.equal(s.region, 2);
  assert.equal(s.si_floor, 4_730_000);
  assert.equal(s.si_bhxh_bhyt_cap, 50_600_000);
  assert.equal(s.si_bhtn_cap, 94_600_000);
});

test('validateAndBuildAdjustmentLogs requires >= 5 char reason for manual adjustments and records actor/old/new/proof', () => {
  const beforeItem = { actual_work_days: 24, bonus: 0, advance_deduction: 0, note: 'Cũ' };

  const missingReason = validateAndBuildAdjustmentLogs({
    beforeItem,
    afterPatch: { ...beforeItem, bonus: 500_000 },
    body: { bonus: 500_000, reason: '' },
    actor: 'admin'
  });
  assert.equal(missingReason.ok, false);
  assert.equal(missingReason.status, 400);

  const shortReason = validateAndBuildAdjustmentLogs({
    beforeItem,
    afterPatch: { ...beforeItem, advance_deduction: 200_000 },
    body: { advance_deduction: 200_000, reason: 'tam' },
    actor: 'admin'
  });
  assert.equal(shortReason.ok, false);
  assert.equal(shortReason.status, 400);

  const valid = validateAndBuildAdjustmentLogs({
    beforeItem,
    afterPatch: { ...beforeItem, bonus: 500_000, advance_deduction: 200_000 },
    body: { bonus: 500_000, advance_deduction: 200_000, reason: 'Thưởng KPI tháng 12 và trừ tạm ứng' },
    actor: 'ketoan1',
    proofDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    proofFileName: 'quyet-dinh-thuong.png',
    now: new Date('2026-12-04T08:00:00.000Z')
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.entries.length, 2);
  assert.equal(valid.entries[0].field, 'bonus');
  assert.equal(valid.entries[0].old_value, 0);
  assert.equal(valid.entries[0].new_value, 500_000);
  assert.equal(valid.entries[0].actor, 'ketoan1');
  assert.equal(valid.entries[0].proof_file_name, 'quyet-dinh-thuong.png');
  assert.equal(valid.adjustmentReasons.advance_deduction.new_value, 200_000);

  // Note-only update without manual amount/day change does not require adjustment reason
  const noteOnly = validateAndBuildAdjustmentLogs({
    beforeItem,
    afterPatch: { ...beforeItem },
    body: { note: 'Đã kiểm tra' },
    actor: 'ketoan1'
  });
  assert.equal(noteOnly.ok, true);
  assert.equal(noteOnly.entries.length, 0);

  // force_auto recalculation is exempt from manual adjustment reason requirement
  const forceAuto = validateAndBuildAdjustmentLogs({
    beforeItem,
    afterPatch: { ...beforeItem, personal_income_tax: 150_000 },
    body: { personal_income_tax: 150_000, force_auto: true },
    actor: 'admin'
  });
  assert.equal(forceAuto.ok, true);
});
