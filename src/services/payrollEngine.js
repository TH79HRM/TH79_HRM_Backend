/**
 * Standalone Payroll Calculation Engine (Vietnam 2026 Statutory Rules).
 *
 * Pure JS module with ZERO mongoose/npm imports so `node --test` runs directly
 * without database or external dependencies.
 *
 * Legal references:
 * - NĐ 293/2025/NĐ-CP: Regional minimum wages 2026 (Vùng I–IV) & BHTN cap (20 × LTT vùng)
 * - NĐ 161/2026/NĐ-CP: Base salary adjustment from 01/07/2026 (BHXH/BHYT cap 46.8M -> 50.6M)
 * - Luật BHXH 41/2024/QH15 (K5 Đ33): SI exemption when unpaid/absent working days >= 14/month
 * - Luật Thuế TNCN 109/2025/QH15 (K8 Đ4): 100% PIT exemption for OT/night-shift pay;
 *   personal deduction 15.5M, dependent deduction 6.2M, 5-bracket schedule (5/10/20/30/35%).
 */

export const DEFAULT_STANDARD_WORK_DAYS = 26;

export const REGION_MIN_WAGE_2026 = Object.freeze({
  1: 5_310_000,
  2: 4_730_000,
  3: 4_140_000,
  4: 3_700_000
});

export const BHXH_BHYT_CAP_H1_2026 = 46_800_000;
export const BHXH_BHYT_CAP_H2_2026 = 50_600_000;

export const DEFAULT_PIT_BRACKETS_2026 = Object.freeze([
  Object.freeze({ up_to: 10_000_000, rate: 5 }),
  Object.freeze({ up_to: 30_000_000, rate: 10 }),
  Object.freeze({ up_to: 60_000_000, rate: 20 }),
  Object.freeze({ up_to: 100_000_000, rate: 30 }),
  Object.freeze({ up_to: null, rate: 35 })
]);

export const DEFAULT_LEGAL_SETTINGS_2026 = Object.freeze({
  company_id: 1,
  version: 'LEGAL-2026-v1',
  effective_year: 2026,
  effective_from: '2026-01-01',
  standard_work_days: DEFAULT_STANDARD_WORK_DAYS,
  region: 1,
  si_floor: REGION_MIN_WAGE_2026[1],
  si_bhxh_bhyt_cap: BHXH_BHYT_CAP_H1_2026,
  si_bhtn_cap: 20 * REGION_MIN_WAGE_2026[1],
  bhxh_employee_rate: 8,
  bhyt_employee_rate: 1.5,
  bhtn_employee_rate: 1,
  bhxh_employer_rate: 17.5,
  bhyt_employer_rate: 3,
  bhtn_employer_rate: 1,
  personal_deduction: 15_500_000,
  dependent_deduction: 6_200_000,
  pit_brackets: DEFAULT_PIT_BRACKETS_2026,
  prorate_allowances: true,
  ot_tax_exempt_mode: 'full_2026',
  probation_pit_rate: 10,
  probation_pit_threshold: 2_000_000,
  source_note:
    'Mặc định pháp lý 2026: BHXH 8%, BHYT 1,5%, BHTN 1% (NSDLĐ 17,5%/3%/1%); trần BHXH/BHYT 46,8tr (H1) / 50,6tr (từ 01/07/2026); trần BHTN 20×LTT vùng; giảm trừ 15,5tr / 6,2tr; biểu thuế 5 bậc; miễn thuế 100% lương OT/đêm theo Luật 109/2025/QH15.'
});

export function nonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function positive(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function roundMoney(value) {
  return Math.round(Number(value || 0));
}

function normalizeRegion(region) {
  const r = Number(region);
  return Number.isInteger(r) && REGION_MIN_WAGE_2026[r] ? r : 1;
}

/**
 * Resolve statutory SI/HI/UI caps and minimum wage floor for a given month, year, and region.
 * - BHXH/BHYT cap: 46,800,000 before 07/2026; 50,600,000 from 07/2026 onward (NĐ 161/2026/NĐ-CP).
 * - BHTN cap: 20 × Regional Minimum Wage (NĐ 293/2025/NĐ-CP).
 * - SI floor: Regional Minimum Wage.
 */
export function resolveStatutoryCaps(month, year, region = 1) {
  const reg = normalizeRegion(region);
  const minWage = REGION_MIN_WAGE_2026[reg];
  const m = Number(month);
  const y = Number(year);
  const isPostJuly2026 = Number.isFinite(y) && (y > 2026 || (y === 2026 && Number.isFinite(m) && m >= 7));
  return {
    region: reg,
    si_floor: minWage,
    si_bhxh_bhyt_cap: isPostJuly2026 ? BHXH_BHYT_CAP_H2_2026 : BHXH_BHYT_CAP_H1_2026,
    si_bhtn_cap: 20 * minWage
  };
}

/**
 * Compute calendar standard working days for a given month/year.
 * Policy: Mon–Fri = 1.0, Sat = 0.5, Sun = 0.0.
 * Paid public holidays are retained inside standard work days.
 * Examples: 02/2026 = 22, 12/2026 = 25, 02/2028 = 23.
 */
export function computeCalendarStandardWorkDays(month, year) {
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 1900 || y > 2200) {
    return 26;
  }
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  let total = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const dow = new Date(Date.UTC(y, m - 1, day)).getUTCDay();
    if (dow >= 1 && dow <= 5) total += 1;
    else if (dow === 6) total += 0.5;
  }
  return total;
}

function hasValue(value) {
  return value !== undefined && value !== null && value !== '';
}

function sanitizeBrackets(input) {
  const list = Array.isArray(input) && input.length ? input : DEFAULT_PIT_BRACKETS_2026;
  return list.slice(0, 10).map((b, index, arr) => ({
    up_to:
      b?.up_to === null || b?.up_to === undefined || b?.up_to === '' || index === arr.length - 1
        ? null
        : nonNegative(b.up_to),
    rate: nonNegative(b?.rate)
  }));
}

function sanitizeStandardWorkDays(value, fallback = DEFAULT_STANDARD_WORK_DAYS) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 1 && n <= 31 && Math.abs(n * 2 - Math.round(n * 2)) < 1e-6) {
    return n;
  }
  return fallback;
}

/**
 * Resolve configured standard monthly working days vs calendar working days (Mon-Fri = 1, Sat = 0.5).
 * Single source of truth used across /payroll, /attendance, /me, and reports.
 */
export function resolveStandardWorkDays({ settings = null, period = null, month = null, year = null } = {}) {
  const configuredFromSettings = sanitizeStandardWorkDays(settings?.standard_work_days, DEFAULT_STANDARD_WORK_DAYS);
  const configuredStandardWorkDays = hasValue(period?.standard_work_days)
    ? sanitizeStandardWorkDays(period.standard_work_days, configuredFromSettings)
    : configuredFromSettings;
  const m = Number(month);
  const y = Number(year);
  const hasMonthYear = Number.isInteger(m) && m >= 1 && m <= 12 && Number.isInteger(y) && y >= 1900 && y <= 2200;
  const calendarWorkDays = hasMonthYear ? computeCalendarStandardWorkDays(m, y) : null;
  const diff = calendarWorkDays !== null
    ? Math.round((configuredStandardWorkDays - calendarWorkDays) * 100) / 100
    : 0;
  return {
    standardWorkDays: configuredStandardWorkDays,
    configuredStandardWorkDays,
    calendarWorkDays,
    differsFromCalendar: calendarWorkDays !== null && Math.abs(diff) > 1e-6,
    difference: diff
  };
}

/**
 * Normalize payroll legal settings with defaults and month/year statutory cap resolution.
 */
export function normalizePayrollSettings(raw = {}, { month, year } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = DEFAULT_LEGAL_SETTINGS_2026;
  const standardWorkDays = hasValue(src.standard_work_days)
    ? sanitizeStandardWorkDays(src.standard_work_days, DEFAULT_STANDARD_WORK_DAYS)
    : DEFAULT_STANDARD_WORK_DAYS;
  const region = normalizeRegion(hasValue(src.region) ? src.region : base.region);
  const effectiveYear = Number(src.effective_year || year || base.effective_year || 2026);
  const hasPeriod = Number.isFinite(Number(month)) && Number.isFinite(Number(year));
  const caps = resolveStatutoryCaps(hasPeriod ? month : 1, hasPeriod ? year : effectiveYear, region);

  let siBhxhBhytCap = hasValue(src.si_bhxh_bhyt_cap) ? nonNegative(src.si_bhxh_bhyt_cap) : caps.si_bhxh_bhyt_cap;
  // Auto-step default H1 2026 cap (46.8M) up to H2 2026 statutory cap (50.6M) when calculating >= 07/2026
  // unless an explicit non-default cap was configured.
  if (
    hasPeriod &&
    caps.si_bhxh_bhyt_cap === BHXH_BHYT_CAP_H2_2026 &&
    siBhxhBhytCap === BHXH_BHYT_CAP_H1_2026 &&
    !src.si_cap_locked
  ) {
    siBhxhBhytCap = BHXH_BHYT_CAP_H2_2026;
  }

  const siFloor = hasValue(src.si_floor) ? nonNegative(src.si_floor) : caps.si_floor;
  const siBhtnCap = hasValue(src.si_bhtn_cap) ? nonNegative(src.si_bhtn_cap) : caps.si_bhtn_cap;

  const effectiveFromRaw = src.effective_from || base.effective_from;
  const effectiveFrom =
    effectiveFromRaw instanceof Date && !Number.isNaN(effectiveFromRaw.getTime())
      ? effectiveFromRaw.toISOString().slice(0, 10)
      : String(effectiveFromRaw || base.effective_from).slice(0, 10);

  return {
    company_id: 1,
    version: String(src.version || base.version).trim().slice(0, 60) || base.version,
    effective_year: effectiveYear,
    effective_from: effectiveFrom,
    standard_work_days: standardWorkDays,
    region,
    si_floor: siFloor,
    si_bhxh_bhyt_cap: siBhxhBhytCap,
    si_bhtn_cap: siBhtnCap,
    bhxh_employee_rate: hasValue(src.bhxh_employee_rate) ? nonNegative(src.bhxh_employee_rate) : base.bhxh_employee_rate,
    bhyt_employee_rate: hasValue(src.bhyt_employee_rate) ? nonNegative(src.bhyt_employee_rate) : base.bhyt_employee_rate,
    bhtn_employee_rate: hasValue(src.bhtn_employee_rate) ? nonNegative(src.bhtn_employee_rate) : base.bhtn_employee_rate,
    bhxh_employer_rate: hasValue(src.bhxh_employer_rate) ? nonNegative(src.bhxh_employer_rate) : base.bhxh_employer_rate,
    bhyt_employer_rate: hasValue(src.bhyt_employer_rate) ? nonNegative(src.bhyt_employer_rate) : base.bhyt_employer_rate,
    bhtn_employer_rate: hasValue(src.bhtn_employer_rate) ? nonNegative(src.bhtn_employer_rate) : base.bhtn_employer_rate,
    personal_deduction: hasValue(src.personal_deduction) ? nonNegative(src.personal_deduction) : base.personal_deduction,
    dependent_deduction: hasValue(src.dependent_deduction) ? nonNegative(src.dependent_deduction) : base.dependent_deduction,
    pit_brackets: sanitizeBrackets(src.pit_brackets),
    prorate_allowances: src.prorate_allowances !== undefined ? Boolean(src.prorate_allowances) : base.prorate_allowances,
    ot_tax_exempt_mode: ['full_2026', 'none'].includes(src.ot_tax_exempt_mode)
      ? src.ot_tax_exempt_mode
      : base.ot_tax_exempt_mode,
    probation_pit_rate: hasValue(src.probation_pit_rate) ? nonNegative(src.probation_pit_rate) : base.probation_pit_rate,
    probation_pit_threshold: hasValue(src.probation_pit_threshold)
      ? nonNegative(src.probation_pit_threshold)
      : base.probation_pit_threshold,
    source_note: String(src.source_note || base.source_note || '').slice(0, 1000),
    settings_versions: Array.isArray(src.settings_versions) ? src.settings_versions.slice(-20) : []
  };
}

/**
 * Progressive PIT calculation across configured brackets.
 */
export function calculatePit(taxableIncome, brackets = DEFAULT_PIT_BRACKETS_2026) {
  const taxable = nonNegative(taxableIncome);
  if (taxable <= 0) return 0;

  let tax = 0;
  let previous = 0;
  for (const b of brackets || []) {
    const upper =
      b.up_to === null || b.up_to === undefined || b.up_to === '' ? Infinity : nonNegative(b.up_to);
    const portion = Math.max(0, Math.min(taxable, upper) - previous);
    tax += (portion * nonNegative(b.rate)) / 100;
    if (taxable <= upper) break;
    previous = upper;
  }
  return roundMoney(tax);
}

function isShortTermEmployee(employee) {
  if (!employee || typeof employee !== 'object') return false;
  if (employee.is_short_term_under_3_months) return true;
  const duration = Number(employee.contract_duration_months);
  if (Number.isFinite(duration) && duration > 0 && duration < 3) return true;
  const code = String(employee.contract_type_code || '').trim().toLowerCase();
  return ['short_term', 'seasonal', 'under_3_months', 'collaborator', 'ctv'].includes(code);
}

/**
 * Calculate a single employee payroll item according to Vietnam 2026 statutory rules.
 */
export function calculatePayrollItem(item = {}, employee = null, settings = null, options = {}) {
  const { forceAuto = false, month, year } = options || {};
  const cfg = normalizePayrollSettings(settings || {}, { month, year });

  const standard = positive(item.standard_work_days) || cfg.standard_work_days || DEFAULT_STANDARD_WORK_DAYS;
  const rawActual = nonNegative(item.actual_work_days);
  const actual = Math.min(rawActual, standard * 2);

  const base = nonNegative(item.base_salary);
  const probation = nonNegative(item.probation_salary);
  const isProbation = employee?.employment_status === 'probation';
  const applied =
    (isProbation ? probation || base : base) || nonNegative(item.applied_salary);

  const salaryByWorkDays = roundMoney((applied * actual) / standard);
  const allowanceTotal = nonNegative(item.allowance_total);
  const effectiveAllowance =
    actual <= 0
      ? 0
      : cfg.prorate_allowances !== false
        ? roundMoney(allowanceTotal * Math.min(1, actual / standard))
        : allowanceTotal;

  const overtimePay = nonNegative(item.overtime_pay);
  const bonus = nonNegative(item.bonus);
  const otherIncome = nonNegative(item.other_income);
  const grossSalary = roundMoney(salaryByWorkDays + effectiveAllowance + overtimePay + bonus + otherIncome);

  // Explicit insurance_salary === 0 MUST stay 0 (do NOT fallback 0 to base_salary).
  // Only fallback when insurance_salary is null, undefined, or empty string.
  const hasExplicitInsurance =
    item.insurance_salary !== null && item.insurance_salary !== undefined && item.insurance_salary !== '';
  const insBase = hasExplicitInsurance ? nonNegative(item.insurance_salary) : base || applied;

  // Determine SI/HI/UI exemption in priority order
  let siExemptReason = null;
  if (actual <= 0) {
    siExemptReason = 'no_work';
  } else if (isProbation) {
    siExemptReason = 'probation';
  } else if (['not_yet', 'external_company'].includes(employee?.social_insurance_status)) {
    siExemptReason = 'external_si';
  } else if (insBase <= 0) {
    siExemptReason = 'zero_base';
  } else if (standard - actual >= 14) {
    // K5 Đ33 Luật BHXH 41/2024/QH15: >= 14 unpaid/absent working days in month -> exempt from SI
    siExemptReason = 'unpaid_14_days';
  }

  const belowSiFloor = !siExemptReason && insBase < cfg.si_floor;
  const bhxhBhytBase = siExemptReason ? 0 : Math.min(insBase, cfg.si_bhxh_bhyt_cap);
  const bhtnBase = siExemptReason ? 0 : Math.min(insBase, cfg.si_bhtn_cap);

  const employerBhxh = siExemptReason ? 0 : roundMoney((bhxhBhytBase * cfg.bhxh_employer_rate) / 100);
  const employerBhyt = siExemptReason ? 0 : roundMoney((bhxhBhytBase * cfg.bhyt_employer_rate) / 100);
  const employerBhtn = siExemptReason ? 0 : roundMoney((bhtnBase * cfg.bhtn_employer_rate) / 100);
  const employerInsuranceTotal = roundMoney(employerBhxh + employerBhyt + employerBhtn);

  const preserveManual = Boolean(item.manual_deductions) && !forceAuto;
  let bhxh = nonNegative(item.social_insurance_employee);
  let bhyt = nonNegative(item.health_insurance_employee);
  let bhtn = nonNegative(item.unemployment_insurance_employee);
  let pit = nonNegative(item.personal_income_tax);

  const dependents = Math.floor(nonNegative(item.tax_dependents ?? employee?.tax_dependents));
  const exemptOtPay = cfg.ot_tax_exempt_mode === 'full_2026' ? overtimePay : 0;
  const pitBaseIncome = Math.max(0, roundMoney(grossSalary - exemptOtPay));
  const shortTermOrProbation = isProbation || isShortTermEmployee(employee);
  const hasCommitment08 = Boolean(employee?.has_tax_commitment_08);

  let pitMode = 'progressive';
  let taxableIncome = 0;

  if (!preserveManual) {
    if (siExemptReason) {
      bhxh = 0;
      bhyt = 0;
      bhtn = 0;
    } else {
      bhxh = roundMoney((bhxhBhytBase * cfg.bhxh_employee_rate) / 100);
      bhyt = roundMoney((bhxhBhytBase * cfg.bhyt_employee_rate) / 100);
      bhtn = roundMoney((bhtnBase * cfg.bhtn_employee_rate) / 100);
    }

    if (shortTermOrProbation && !hasCommitment08) {
      pitMode = 'flat_10_probation';
      taxableIncome = pitBaseIncome >= cfg.probation_pit_threshold ? pitBaseIncome : 0;
      pit =
        pitBaseIncome >= cfg.probation_pit_threshold
          ? roundMoney((pitBaseIncome * cfg.probation_pit_rate) / 100)
          : 0;
    } else {
      pitMode = 'progressive';
      taxableIncome = Math.max(
        0,
        roundMoney(
          pitBaseIncome -
            bhxh -
            bhyt -
            bhtn -
            cfg.personal_deduction -
            dependents * cfg.dependent_deduction
        )
      );
      pit = calculatePit(taxableIncome, cfg.pit_brackets);
    }
  } else {
    pitMode = shortTermOrProbation && !hasCommitment08 ? 'flat_10_probation' : 'progressive';
    taxableIncome =
      pitMode === 'flat_10_probation'
        ? pitBaseIncome >= cfg.probation_pit_threshold
          ? pitBaseIncome
          : 0
        : Math.max(
            0,
            roundMoney(
              pitBaseIncome -
                bhxh -
                bhyt -
                bhtn -
                cfg.personal_deduction -
                dependents * cfg.dependent_deduction
            )
          );
  }

  const advanceDeduction = nonNegative(item.advance_deduction);
  const otherDeduction = nonNegative(item.other_deduction);
  const totalDeduction = roundMoney(
    bhxh + bhyt + bhtn + pit + advanceDeduction + otherDeduction
  );
  const netSalary = Math.max(0, roundMoney(grossSalary - totalDeduction));
  const negativeNetDeficit = Math.max(0, roundMoney(totalDeduction - grossSalary));

  return {
    standard_work_days: standard,
    actual_work_days: actual,
    base_salary: base,
    probation_salary: probation,
    applied_salary: applied,
    insurance_salary: insBase,
    salary_by_work_days: salaryByWorkDays,
    allowance_total: allowanceTotal,
    effective_allowance: effectiveAllowance,
    overtime_pay: overtimePay,
    exempt_ot_pay: exemptOtPay,
    bonus,
    other_income: otherIncome,
    gross_salary: grossSalary,
    si_exempt_reason: siExemptReason,
    below_si_floor: belowSiFloor,
    social_insurance_employee: bhxh,
    health_insurance_employee: bhyt,
    unemployment_insurance_employee: bhtn,
    employer_social_insurance: employerBhxh,
    employer_health_insurance: employerBhyt,
    employer_unemployment_insurance: employerBhtn,
    employer_insurance_total: employerInsuranceTotal,
    pit_mode: pitMode,
    taxable_income: taxableIncome,
    personal_income_tax: pit,
    advance_deduction: advanceDeduction,
    other_deduction: otherDeduction,
    total_deduction: totalDeduction,
    net_salary: netSalary,
    negative_net_deficit: negativeNetDeficit,
    tax_dependents: dependents,
    manual_deductions: preserveManual
  };
}

export const ADJUSTMENT_FIELD_LABELS = {
  actual_work_days: 'Ngày công thực tế',
  overtime_hours: 'Giờ tăng ca (OT)',
  overtime_pay: 'Tiền tăng ca (OT)',
  allowance_total: 'Phụ cấp kỳ này',
  bonus: 'Thưởng',
  other_income: 'Thu nhập khác',
  tax_dependents: 'Số người phụ thuộc',
  social_insurance_employee: 'BHXH NLĐ',
  health_insurance_employee: 'BHYT NLĐ',
  unemployment_insurance_employee: 'BHTN NLĐ',
  personal_income_tax: 'Thuế TNCN',
  advance_deduction: 'Tạm ứng',
  other_deduction: 'Khấu trừ khác'
};

export const MIN_ADJUSTMENT_REASON_LENGTH = 5;

function valuesDifferForField(field, beforeVal, afterVal) {
  const prev = Number(beforeVal) || 0;
  const next = Number(afterVal) || 0;
  if (field === 'actual_work_days' || field === 'overtime_hours') {
    return Math.abs(prev - next) > 1e-6;
  }
  return roundMoney(prev) !== roundMoney(next);
}

/**
 * Requires an accounting reason (>= 5 chars) whenever any manual payroll adjustment field changes
 * outside force_auto recalculation, and appends structured audit entries (capped at 50).
 */
export function validateAndBuildAdjustmentLogs({
  beforeItem = {},
  afterPatch = {},
  body = {},
  actor = 'system',
  proofDataUrl = null,
  proofFileName = null,
  now = new Date()
}) {
  const existingLogs = Array.isArray(beforeItem.adjustment_logs) ? beforeItem.adjustment_logs : [];
  const existingReasons =
    beforeItem.adjustment_reasons && typeof beforeItem.adjustment_reasons === 'object'
      ? { ...beforeItem.adjustment_reasons }
      : {};

  const forceAuto = Boolean(body?.force_auto);
  const changedFields = Object.keys(ADJUSTMENT_FIELD_LABELS).filter(
    k => Object.prototype.hasOwnProperty.call(body || {}, k) && valuesDifferForField(k, beforeItem[k], afterPatch[k])
  );

  const sharedReason = String(body?.reason ?? '').trim().slice(0, 500);
  if (forceAuto) {
    return {
      ok: true,
      changedFields,
      entries: [],
      adjustmentLogs: existingLogs,
      adjustmentReasons: existingReasons,
      reason: sharedReason || 'Khôi phục tính tự động BH/TNCN'
    };
  }

  if (changedFields.length === 0) {
    return {
      ok: true,
      changedFields: [],
      entries: [],
      adjustmentLogs: existingLogs,
      adjustmentReasons: existingReasons,
      reason: sharedReason || 'Cập nhật ghi chú dòng lương'
    };
  }

  const perField = body?.field_reasons && typeof body.field_reasons === 'object' ? body.field_reasons : {};
  const cleanFileName = proofFileName ? String(proofFileName).trim().slice(0, 120) : null;
  const nowIso = now instanceof Date ? now.toISOString() : String(now);
  const actorText = String(actor || 'system').trim() || 'system';

  const entries = [];
  for (const field of changedFields) {
    const fieldReason = String(perField[field] ?? sharedReason).trim().slice(0, 500);
    if (fieldReason.length < MIN_ADJUSTMENT_REASON_LENGTH) {
      return {
        ok: false,
        status: 400,
        message: `Vui lòng nhập lý do điều chỉnh "${ADJUSTMENT_FIELD_LABELS[field]}" cho kế toán (tối thiểu ${MIN_ADJUSTMENT_REASON_LENGTH} ký tự).`
      };
    }
    const oldValue = Number(beforeItem[field]) || 0;
    const newValue = Number(afterPatch[field]) || 0;
    const entry = {
      field,
      label: ADJUSTMENT_FIELD_LABELS[field] || field,
      old_value: oldValue,
      new_value: newValue,
      reason: fieldReason,
      proof_data_url: proofDataUrl || null,
      proof_file_name: cleanFileName,
      actor: actorText,
      at: nowIso
    };
    entries.push(entry);
    existingReasons[field] = {
      reason: fieldReason,
      actor: actorText,
      at: nowIso,
      old_value: oldValue,
      new_value: newValue,
      proof_file_name: cleanFileName
    };
  }

  return {
    ok: true,
    changedFields,
    entries,
    adjustmentLogs: [...existingLogs, ...entries].slice(-50),
    adjustmentReasons: existingReasons,
    reason: entries[0]?.reason || sharedReason
  };
}

/**
 * Dry-run comparison helper for verifying standard_work_days changes (e.g. 25 vs 26)
 * without altering payroll formulas or mutating stored records.
 */
export function compareStandardWorkDaysImpact(
  items = [],
  { beforeStandardDays, afterStandardDays = DEFAULT_STANDARD_WORK_DAYS, settings = null, month, year } = {}
) {
  const afterStd = sanitizeStandardWorkDays(afterStandardDays, DEFAULT_STANDARD_WORK_DAYS);
  const calendarStd = Number.isFinite(Number(month)) && Number.isFinite(Number(year))
    ? computeCalendarStandardWorkDays(month, year)
    : afterStd;
  return (Array.isArray(items) ? items : []).map(item => {
    const beforeStd = sanitizeStandardWorkDays(beforeStandardDays ?? item?.standard_work_days, calendarStd);
    const emp = item?.employee || null;
    const beforeCalc = calculatePayrollItem({ ...item, standard_work_days: beforeStd }, emp, settings, { month, year });
    const afterCalc = calculatePayrollItem({ ...item, standard_work_days: afterStd }, emp, settings, { month, year });
    return {
      employee_id: item?.employee_id ?? null,
      employee_code: item?.employee_code || emp?.employee_code || null,
      employee_name: item?.employee_name || emp?.full_name || null,
      actual_work_days: afterCalc.actual_work_days,
      before_standard_work_days: beforeStd,
      after_standard_work_days: afterStd,
      before_gross: beforeCalc.gross_salary,
      after_gross: afterCalc.gross_salary,
      before_net: beforeCalc.net_salary,
      after_net: afterCalc.net_salary,
      diff_gross: afterCalc.gross_salary - beforeCalc.gross_salary,
      diff_net: afterCalc.net_salary - beforeCalc.net_salary
    };
  });
}

/**
 * Compute unused annual leave payout for a resigned/terminated employee.
 * Legal basis:
 * - Art. 113 clause 3 Labor Code 2019
 * - Clause 3 Art. 67 Decree 145/2020/NĐ-CP: salary base is the contract salary of
 *   the month immediately preceding termination.
 * Informational calculation only; does NOT alter existing salary/tax/SI formulas.
 */
export function computeResignationUnusedLeavePayout({
  employee = null,
  remainingUnusedDays = 0,
  precedingMonthContractSalary = 0,
  standardWorkDays = DEFAULT_STANDARD_WORK_DAYS,
  terminationDate = null
} = {}) {
  const unused = Math.max(0, Math.round((Number(remainingUnusedDays) || 0) * 100) / 100);
  const salaryBase = nonNegative(precedingMonthContractSalary);
  const stdDays = sanitizeStandardWorkDays(standardWorkDays, DEFAULT_STANDARD_WORK_DAYS);
  const dailyWage = stdDays > 0 ? salaryBase / stdDays : 0;
  const payoutAmount = roundMoney(unused * dailyWage);

  let precedingMonthLabel = null;
  const rawTerm = terminationDate || employee?.termination_date || employee?.resignation_date || null;
  if (rawTerm) {
    const dt = new Date(rawTerm);
    if (!Number.isNaN(dt.getTime())) {
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth() + 1;
      const prevM = m === 1 ? 12 : m - 1;
      const prevY = m === 1 ? y - 1 : y;
      precedingMonthLabel = `${String(prevM).padStart(2, '0')}/${prevY}`;
    }
  }

  return {
    employee_id: employee?.id ?? null,
    employee_code: employee?.employee_code || null,
    full_name: employee?.full_name || null,
    employment_status: employee?.employment_status || null,
    termination_date: rawTerm ? String(rawTerm).slice(0, 10) : null,
    preceding_month: precedingMonthLabel,
    remaining_unused_days: unused,
    preceding_contract_salary: roundMoney(salaryBase),
    standard_work_days: stdDays,
    daily_wage: roundMoney(dailyWage),
    payout_amount: payoutAmount,
    legal_basis: 'Khoản 3 Điều 113 BLLĐ 2019 · Khoản 3 Điều 67 NĐ 145/2020/NĐ-CP'
  };
}

/* ---------- Khóa/mở kỳ lương: ngày chốt công & trạng thái hai bảng ---------- */

export function getLastDayOfMonth(month, year) {
  const m = Number(month);
  const y = Number(year);
  const day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function formatDmy(dateStr) {
  const [y, m, d] = String(dateStr).split('-');
  return `${d}/${m}/${y}`;
}

/** Chỉ cho chốt công khi đã tới (hoặc qua) ngày cuối cùng của tháng lương. */
export function canLockAttendanceForPeriod(period = {}, todayDateStr = '') {
  const lastDay = getLastDayOfMonth(period.salary_month, period.salary_year);
  const allowed = String(todayDateStr || '') >= lastDay;
  return {
    allowed,
    last_day_of_month: lastDay,
    today: todayDateStr,
    reason: allowed
      ? null
      : `Chưa đến ngày cuối tháng ${String(period.salary_month).padStart(2, '0')}/${period.salary_year}. Chỉ được chốt công từ ngày ${formatDmy(lastDay)} trở đi.`
  };
}

/** Mở lại chỉ được lùi về trạng thái trước, không nhảy tới hoặc giữ nguyên. */
export const ALLOWED_UNLOCK_TARGETS = Object.freeze({
  attendance_locked: ['draft'],
  calculated: ['attendance_locked', 'draft'],
  approved: ['calculated', 'attendance_locked', 'draft'],
  paid: ['calculated', 'attendance_locked', 'draft'],
  closed: ['calculated', 'attendance_locked', 'draft']
});

export function buildUnlockStateReset(period = {}, targetStatus, { now = new Date(), actor = null, reason = null } = {}) {
  const currentStatus = period.status || 'draft';
  const valid = ALLOWED_UNLOCK_TARGETS[currentStatus] || [];
  if (!valid.includes(targetStatus)) {
    const err = new Error(
      valid.length
        ? `Không thể mở lại từ "${currentStatus}" về "${targetStatus}". Chỉ được lùi về: ${valid.join(', ')}.`
        : `Kỳ lương đang ở trạng thái "${currentStatus}", không có gì để mở lại.`
    );
    err.status = 409;
    throw err;
  }
  const clear = ['approved', 'paid', 'closed'];
  if (targetStatus !== 'calculated') clear.push('calculated');
  if (targetStatus === 'draft') clear.push('attendance_locked');
  const clearedFields = [];
  const updateSet = {
    status: targetStatus,
    reopen_count: Number(period.reopen_count || 0) + 1,
    reopened_from_status: currentStatus,
    last_unlocked_at: now,
    last_unlocked_by: actor,
    last_unlock_reason: reason,
    updated_at: now
  };
  for (const key of clear) {
    updateSet[`${key}_at`] = null;
    updateSet[`${key}_by`] = null;
    clearedFields.push(`${key}_at`, `${key}_by`);
  }
  return { updateSet, previousStatus: currentStatus, targetStatus, clearedFields };
}

const PAYROLL_BOARD_STAGE_LABEL = Object.freeze({
  draft: 'Nháp',
  attendance_locked: 'Chờ tính lương',
  calculated: 'Đã tính, chờ duyệt'
});

/** Trạng thái rõ ràng của Bảng công và Bảng lương cho một kỳ lương (period có thể null). */
export function describePeriodBoardStatus(period) {
  if (!period) {
    return {
      period_status: 'none',
      attendance_board_status: 'open',
      attendance_board_label: 'Bảng công: Đang mở',
      payroll_board_status: 'none',
      payroll_board_label: 'Bảng lương: Chưa tạo kỳ',
      is_reopened: false,
      reopen_count: 0,
      reopened_from_status: null,
      last_unlocked_at: null,
      last_unlocked_by: null,
      last_unlock_reason: null,
      allowed_unlock_targets: []
    };
  }
  const status = period.status || 'draft';
  const openStage = Object.prototype.hasOwnProperty.call(PAYROLL_BOARD_STAGE_LABEL, status);
  const isReopened = Boolean(period.last_unlocked_at) && openStage;
  const openState = isReopened ? 'reopened' : 'open';
  const openWord = isReopened ? 'Đang mở lại' : 'Đang mở';
  const lockedPayroll = {
    approved: 'Bảng lương: Đã duyệt & khóa',
    paid: 'Bảng lương: Đã chi trả & khóa',
    closed: 'Bảng lương: Đã đóng kỳ'
  };
  return {
    period_status: status,
    attendance_board_status: status === 'draft' ? openState : 'locked',
    attendance_board_label: status === 'draft' ? `Bảng công: ${openWord}` : 'Bảng công: Đã chốt & khóa',
    payroll_board_status: openStage ? openState : 'locked',
    payroll_board_label: openStage ? `Bảng lương: ${openWord} (${PAYROLL_BOARD_STAGE_LABEL[status]})` : (lockedPayroll[status] || 'Bảng lương: Đã khóa'),
    is_reopened: isReopened,
    reopen_count: Number(period.reopen_count || 0),
    reopened_from_status: period.reopened_from_status || null,
    last_unlocked_at: period.last_unlocked_at || null,
    last_unlocked_by: period.last_unlocked_by || null,
    last_unlock_reason: period.last_unlock_reason || null,
    allowed_unlock_targets: ALLOWED_UNLOCK_TARGETS[status] ? [...ALLOWED_UNLOCK_TARGETS[status]] : []
  };
}
