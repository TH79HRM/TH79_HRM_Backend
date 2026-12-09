export const TZ_OFFSET_MS = 7 * 60 * 60 * 1000;

export const LOCKED_PAYROLL_STATUSES = Object.freeze([
  'attendance_locked',
  'calculated',
  'approved',
  'paid',
  'closed'
]);

export const STATUTORY_PAID_LEAVE_CODES = new Set([
  'MARRIAGE',
  'CHILD_MARRIAGE',
  'BEREAVEMENT'
]);

export const DEFAULT_SHIFTS = [
  {
    shift_code: 'HC',
    shift_name: 'Ca hành chính',
    start_time: '08:00',
    end_time: '17:30',
    break_start: '12:00',
    break_end: '13:30',
    work_hours: 8,
    grace_minutes: 10,
    overtime_multiplier: 1.5,
    is_default: 1,
    status: 'active'
  },
  {
    shift_code: 'SANG',
    shift_name: 'Ca sáng',
    start_time: '07:30',
    end_time: '11:30',
    break_start: null,
    break_end: null,
    work_hours: 4,
    grace_minutes: 10,
    overtime_multiplier: 1.5,
    is_default: 0,
    status: 'active'
  },
  {
    shift_code: 'CHIEU',
    shift_name: 'Ca chiều',
    start_time: '13:30',
    end_time: '17:30',
    break_start: null,
    break_end: null,
    work_hours: 4,
    grace_minutes: 10,
    overtime_multiplier: 1.5,
    is_default: 0,
    status: 'active'
  }
];

export const DEFAULT_LEAVE_TYPES = [
  { leave_code: 'ANNUAL', leave_name: 'Nghỉ phép năm', is_paid: 1, annual_quota: 12, status: 'active' },
  { leave_code: 'SICK', leave_name: 'Nghỉ ốm', is_paid: 0, annual_quota: null, status: 'active' },
  { leave_code: 'UNPAID', leave_name: 'Nghỉ không lương', is_paid: 0, annual_quota: null, status: 'active' },
  { leave_code: 'MARRIAGE', leave_name: 'Nghỉ kết hôn', is_paid: 1, annual_quota: 3, status: 'active' },
  { leave_code: 'CHILD_MARRIAGE', leave_name: 'Nghỉ con kết hôn', is_paid: 1, annual_quota: 1, status: 'active' },
  { leave_code: 'BEREAVEMENT', leave_name: 'Nghỉ tang', is_paid: 1, annual_quota: 3, status: 'active' },
  { leave_code: 'MATERNITY', leave_name: 'Nghỉ thai sản', is_paid: 0, annual_quota: null, status: 'active' }
];

export const LUNAR_HOLIDAYS_BY_YEAR = {
  2026: [
    { holiday_date: '2026-02-16', holiday_name: 'Nghỉ Tết Nguyên Đán (29 Tết)', is_paid: 1 },
    { holiday_date: '2026-02-17', holiday_name: 'Mùng 1 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2026-02-18', holiday_name: 'Mùng 2 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2026-02-19', holiday_name: 'Mùng 3 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2026-02-20', holiday_name: 'Mùng 4 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2026-04-26', holiday_name: 'Giỗ Tổ Hùng Vương (10/3 Âm lịch)', is_paid: 1 },
    { holiday_date: '2026-04-27', holiday_name: 'Nghỉ bù Giỗ Tổ Hùng Vương', is_paid: 1 }
  ],
  2027: [
    { holiday_date: '2027-02-05', holiday_name: 'Nghỉ Tết Nguyên Đán (29 Tết)', is_paid: 1 },
    { holiday_date: '2027-02-06', holiday_name: 'Mùng 1 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2027-02-07', holiday_name: 'Mùng 2 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2027-02-08', holiday_name: 'Mùng 3 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2027-02-09', holiday_name: 'Mùng 4 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2027-02-10', holiday_name: 'Nghỉ bù Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2027-04-16', holiday_name: 'Giỗ Tổ Hùng Vương (10/3 Âm lịch)', is_paid: 1 }
  ],
  2028: [
    { holiday_date: '2028-01-25', holiday_name: 'Nghỉ Tết Nguyên Đán (30 Tết)', is_paid: 1 },
    { holiday_date: '2028-01-26', holiday_name: 'Mùng 1 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2028-01-27', holiday_name: 'Mùng 2 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2028-01-28', holiday_name: 'Mùng 3 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2028-01-29', holiday_name: 'Mùng 4 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2028-04-04', holiday_name: 'Giỗ Tổ Hùng Vương (10/3 Âm lịch)', is_paid: 1 }
  ],
  2029: [
    { holiday_date: '2029-02-12', holiday_name: 'Nghỉ Tết Nguyên Đán (29 Tết)', is_paid: 1 },
    { holiday_date: '2029-02-13', holiday_name: 'Mùng 1 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2029-02-14', holiday_name: 'Mùng 2 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2029-02-15', holiday_name: 'Mùng 3 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2029-02-16', holiday_name: 'Mùng 4 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2029-04-23', holiday_name: 'Giỗ Tổ Hùng Vương (10/3 Âm lịch)', is_paid: 1 }
  ],
  2030: [
    { holiday_date: '2030-02-02', holiday_name: 'Nghỉ Tết Nguyên Đán (30 Tết)', is_paid: 1 },
    { holiday_date: '2030-02-03', holiday_name: 'Mùng 1 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2030-02-04', holiday_name: 'Mùng 2 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2030-02-05', holiday_name: 'Mùng 3 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2030-02-06', holiday_name: 'Mùng 4 Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2030-02-07', holiday_name: 'Nghỉ bù Tết Nguyên Đán', is_paid: 1 },
    { holiday_date: '2030-04-12', holiday_name: 'Giỗ Tổ Hùng Vương (10/3 Âm lịch)', is_paid: 1 }
  ]
};

export function buildDefaultHolidaysForYear(year) {
  const yr = Number(year);
  const fixed = [
    { holiday_date: `${yr}-01-01`, holiday_name: 'Tết Dương lịch', is_paid: 1 },
    { holiday_date: `${yr}-04-30`, holiday_name: 'Ngày Giải phóng miền Nam', is_paid: 1 },
    { holiday_date: `${yr}-05-01`, holiday_name: 'Ngày Quốc tế Lao động', is_paid: 1 },
    { holiday_date: `${yr}-09-02`, holiday_name: 'Ngày Quốc khánh', is_paid: 1 },
    { holiday_date: `${yr}-09-03`, holiday_name: 'Nghỉ Quốc khánh (liền kề)', is_paid: 1 }
  ];
  const lunar = LUNAR_HOLIDAYS_BY_YEAR[yr] || [];
  return [...fixed, ...lunar].sort((a, b) => a.holiday_date.localeCompare(b.holiday_date));
}

export function vnNowParts(dateInput = new Date()) {
  const d = new Date(dateInput);
  const shifted = new Date(d.getTime() + TZ_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const timeStr = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return { year, month, day, hours, minutes, seconds, dateStr, timeStr, minutesOfDay: hours * 60 + minutes };
}

/** Chuẩn hóa ngày bất kỳ (Date, YYYY-MM-DD, DD/MM/YYYY, ISO) sang YYYY-MM-DD hoặc null nếu không hợp lệ. */
export function normalizeDateStr(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
      const y = Number(iso[1]), m = Number(iso[2]), d = Number(iso[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      return null;
    }
    const dmy = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
    if (dmy) {
      const d = Number(dmy[1]), m = Number(dmy[2]), y = Number(dmy[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      return null;
    }
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  return vnNowParts(dt).dateStr;
}

export function timeToMinutes(hhmm = '08:00') {
  const [h, m] = String(hhmm || '08:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 8) * 60 + (Number.isFinite(m) ? m : 0);
}

export function computeNightHours(checkInDate, checkOutDate) {
  if (!checkInDate || !checkOutDate) return 0;
  const startMs = new Date(checkInDate).getTime();
  const endMs = new Date(checkOutDate).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  // VN night hours: 22:00 to 06:00 next day in UTC+7. Step in 1-min slices capped at 24h.
  const totalMins = Math.min(24 * 60, Math.round((endMs - startMs) / 60000));
  let nightMins = 0;
  for (let i = 0; i < totalMins; i++) {
    const vnMod = Math.floor((startMs + i * 60000 + TZ_OFFSET_MS) / 60000) % (24 * 60);
    const mod = vnMod < 0 ? vnMod + 24 * 60 : vnMod;
    if (mod >= 22 * 60 || mod < 6 * 60) nightMins++;
  }
  return Math.round((nightMins / 60) * 100) / 100;
}

/**
 * Compute statutory OT & night-work weighted hours under Art. 98 Labor Code 2019:
 * - Normal night work (22:00-06:00 within regular shift): +30% (0.3x)
 * - Daytime OT: 1.5x (regular) / 2.0x (sunday) / 3.0x (holiday)
 * - Nighttime OT (22:00-06:00): dayOtRate + 0.3 (night) + 0.2 * dayOtRate
 *   => regular: 2.1x, sunday: 2.7x, holiday: 3.9x
 */
export function computeNightOtWeight({
  otHours = 0,
  nightOtHours = 0,
  normalNightHours = 0,
  dayType = 'regular'
} = {}) {
  const dayOtRate = dayType === 'holiday' ? 3.0 : dayType === 'sunday' ? 2.0 : 1.5;
  const nightOtRate = Math.round((dayOtRate + 0.3 + 0.2 * dayOtRate) * 100) / 100;

  const safeOt = Math.max(0, Number(otHours) || 0);
  const safeNightOt = Math.min(safeOt, Math.max(0, Number(nightOtHours) || 0));
  const dayOtHours = Math.max(0, Math.round((safeOt - safeNightOt) * 100) / 100);
  const safeNormalNight = Math.max(0, Number(normalNightHours) || 0);

  const weightedHours = Math.round(
    (dayOtHours * dayOtRate + safeNightOt * nightOtRate + safeNormalNight * 0.3) * 100
  ) / 100;

  return {
    dayType: dayType === 'holiday' || dayType === 'sunday' ? dayType : 'regular',
    dayOtRate,
    nightOtRate,
    dayOtHours,
    nightOtHours: Math.round(safeNightOt * 100) / 100,
    normalNightHours: Math.round(safeNormalNight * 100) / 100,
    weightedHours
  };
}

export function computePunchMetrics({ checkInDate, checkOutDate = null, shift }) {
  const shiftStartMin = timeToMinutes(shift?.start_time || '08:00');
  let shiftEndMin = timeToMinutes(shift?.end_time || '17:30');
  if (shiftEndMin <= shiftStartMin) shiftEndMin += 24 * 60;
  const shiftWorkHours = Number(shift?.work_hours || 8);
  const grace = Math.min(10, Math.max(0, Number(shift?.grace_minutes ?? 10)));

  const inVn = vnNowParts(checkInDate);
  const lateMinutes = Math.max(0, inVn.minutesOfDay - (shiftStartMin + grace));
  if (!checkOutDate) {
    return {
      lateMinutes,
      earlyLeaveMinutes: 0,
      workedHours: 0,
      overtimeHours: 0,
      nightHours: 0,
      nightOtHours: 0,
      normalNightHours: 0,
      workUnit: 0.5,
      status: lateMinutes > 0 ? 'late' : 'present'
    };
  }

  const outVn = vnNowParts(checkOutDate);
  const inTimeMs = new Date(checkInDate).getTime();
  const outTimeMs = new Date(checkOutDate).getTime();
  const grossMins = Math.max(0, Math.round((outTimeMs - inTimeMs) / 60000));
  const breakMins = (shift?.break_start && shift?.break_end)
    ? Math.max(0, timeToMinutes(shift.break_end) - timeToMinutes(shift.break_start))
    : 0;
  const netMins = Math.max(0, grossMins - (grossMins > 300 ? breakMins : 0));
  const workedHours = Math.round((netMins / 60) * 100) / 100;
  const nightHours = computeNightHours(checkInDate, checkOutDate);

  // Company policy: Saturday works morning half-day only (until break_start / 12:00) on daytime full-day shifts.
  const isDaytimeFullShift = shiftStartMin < 12 * 60 && shiftEndMin <= 24 * 60 && shiftWorkHours >= 7;
  const isSaturdayHalfDay = new Date(`${inVn.dateStr}T00:00:00Z`).getUTCDay() === 6 && isDaytimeFullShift;
  const effectiveEndMin = isSaturdayHalfDay
    ? timeToMinutes(shift?.break_start || '12:00')
    : shiftEndMin;

  // Elapsed minutes relative to check-in date for overnight shifts
  let outMinRelative = outVn.minutesOfDay;
  if (outTimeMs > inTimeMs && outVn.dateStr !== inVn.dateStr) {
    outMinRelative += 24 * 60;
  }
  const earlyLeaveMinutes = Math.max(0, effectiveEndMin - outMinRelative);
  const overtimeHours = outMinRelative > effectiveEndMin + 30
    ? Math.round(((outMinRelative - effectiveEndMin) / 60) * 100) / 100
    : 0;

  let nightOtHours = 0;
  if (overtimeHours > 0 && nightHours > 0) {
    const checkInMidnightUtcMs = Date.UTC(inVn.year, inVn.month - 1, inVn.day) - TZ_OFFSET_MS;
    const otStartMs = Math.max(inTimeMs, checkInMidnightUtcMs + effectiveEndMin * 60000);
    nightOtHours = Math.min(overtimeHours, computeNightHours(new Date(otStartMs), checkOutDate));
  }
  const normalNightHours = Math.max(0, Math.round((nightHours - nightOtHours) * 100) / 100);

  const expectedUnit = isSaturdayHalfDay ? 0.5 : 1;
  let workUnit = 0;
  if (lateMinutes > 0 || earlyLeaveMinutes > 0) {
    // Deduct strictly for actual unworked time beyond grace period (not a punitive fine)
    workUnit = Math.min(expectedUnit, Math.max(0, Math.round((workedHours / shiftWorkHours) * 100) / 100));
  } else if (workedHours >= shiftWorkHours * 0.75) {
    workUnit = expectedUnit;
  } else if (workedHours >= shiftWorkHours * 0.35) {
    workUnit = 0.5;
  } else if (workedHours > 0) {
    workUnit = 0.25;
  }

  let status = 'present';
  if (lateMinutes > 0 && earlyLeaveMinutes > 0) status = 'late_and_early';
  else if (lateMinutes > 0) status = 'late';
  else if (earlyLeaveMinutes > 0) status = 'early_leave';

  return {
    lateMinutes,
    earlyLeaveMinutes,
    workedHours,
    overtimeHours,
    nightHours,
    nightOtHours,
    normalNightHours,
    workUnit,
    status
  };
}

/**
 * Pure pricing resolver for leave & OT requests.
 * - Statutory personal paid leave (MARRIAGE, CHILD_MARRIAGE, BEREAVEMENT) ALWAYS stays paid
 *   even if remaining_annual === 0 (Art. 115 Labor Code 2019).
 * - Only ANNUAL checks/deducts remaining_annual; if remaining_annual > 0 and < totalDays,
 *   splits into paid_days = remaining_annual and unpaid_days = totalDays - remaining_annual.
 */
export function computeLeavePricing({ kind, leaveType, employee, totalDays = 0, remainingAnnual = 0 }) {
  if (kind === 'overtime') {
    return {
      isPaid: 1,
      is_paid: 1,
      paid_days: 0,
      unpaid_days: 0,
      leaveName: 'Tăng ca (OT)',
      pricing_note: null
    };
  }

  const days = Math.max(0, Math.round((Number(totalDays) || 0) * 100) / 100);
  const code = String(leaveType?.leave_code || '').toUpperCase();
  const baseName = leaveType?.leave_name || 'Nghỉ không phép (không hưởng lương)';

  if (code === 'MATERNITY') {
    return {
      isPaid: 0,
      is_paid: 0,
      paid_days: 0,
      unpaid_days: days,
      leaveName: baseName,
      pricing_note: 'Nghỉ thai sản hưởng chế độ BHXH theo quy định.'
    };
  }

  if (STATUTORY_PAID_LEAVE_CODES.has(code)) {
    return {
      isPaid: 1,
      is_paid: 1,
      paid_days: days,
      unpaid_days: 0,
      leaveName: baseName,
      pricing_note: 'Nghỉ việc riêng hưởng nguyên lương theo Điều 115 BLLĐ 2019 (không trừ phép năm).'
    };
  }

  if (employee?.employment_status === 'probation') {
    return {
      isPaid: 0,
      is_paid: 0,
      paid_days: 0,
      unpaid_days: days,
      leaveName: `${baseName} (Thử việc)`,
      pricing_note: 'Nhân viên đang thử việc chưa có quỹ phép năm hưởng lương.'
    };
  }

  if (code === 'ANNUAL' && Number(leaveType?.is_paid ?? 0) === 1) {
    const rem = Math.max(0, Math.round((Number(remainingAnnual) || 0) * 100) / 100);
    if (rem >= days) {
      return {
        isPaid: 1,
        is_paid: 1,
        paid_days: days,
        unpaid_days: 0,
        leaveName: baseName,
        pricing_note: null
      };
    }
    if (rem > 0) {
      const paidDays = rem;
      const unpaidDays = Math.round((days - paidDays) * 100) / 100;
      return {
        isPaid: 1,
        is_paid: 1,
        paid_days: paidDays,
        unpaid_days: unpaidDays,
        leaveName: `${baseName} (${paidDays} ngày hưởng lương, ${unpaidDays} ngày không lương)`,
        pricing_note: `Quỹ phép năm còn ${paidDays} ngày: tách ${paidDays} ngày nghỉ phép hưởng lương và ${unpaidDays} ngày nghỉ không lương.`
      };
    }
    return {
      isPaid: 0,
      is_paid: 0,
      paid_days: 0,
      unpaid_days: days,
      leaveName: 'Nghỉ không phép (không hưởng lương)',
      pricing_note: 'Quỹ phép năm đã hết (0 ngày), toàn bộ số ngày nghỉ được tính là nghỉ không hưởng lương.'
    };
  }

  if (Number(leaveType?.is_paid ?? 0) === 1) {
    return {
      isPaid: 1,
      is_paid: 1,
      paid_days: days,
      unpaid_days: 0,
      leaveName: baseName,
      pricing_note: null
    };
  }

  return {
    isPaid: 0,
    is_paid: 0,
    paid_days: 0,
    unpaid_days: days,
    leaveName: baseName,
    pricing_note: code === 'SICK'
      ? 'Nghỉ ốm hưởng chế độ BHXH theo quy định (doanh nghiệp không trả lương).'
      : null
  };
}
