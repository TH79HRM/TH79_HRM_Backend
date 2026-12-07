import {
  AttendanceAdjustments,
  AttendanceRecords,
  EmployeeBiometrics,
  Employees,
  LeaveRequests,
  LeaveTypes,
  PayrollPeriods,
  PayrollSettings,
  PublicHolidays,
  WorkShifts
} from '../models/raw.js';
import {
  DEFAULT_STANDARD_WORK_DAYS,
  computeCalendarStandardWorkDays,
  normalizePayrollSettings,
  resolveStandardWorkDays
} from './payrollEngine.js';
import { enrichEmployees, employeeById } from './employeeService.js';
import { nextId } from '../utils/id.js';
import { idVariants } from '../utils/legacyId.js';
import { hydrateLegacyIds } from '../utils/legacySeedIdentity.js';
import { assertValid, isValidNumber } from '../utils/validation.js';
import {
  DEFAULT_LEAVE_TYPES,
  DEFAULT_SHIFTS,
  LOCKED_PAYROLL_STATUSES,
  LUNAR_HOLIDAYS_BY_YEAR,
  STATUTORY_PAID_LEAVE_CODES,
  buildDefaultHolidaysForYear,
  computeLeavePricing,
  computeNightHours,
  computeNightOtWeight,
  computePunchMetrics,
  timeToMinutes,
  vnNowParts
} from './attendanceMath.js';

export {
  DEFAULT_LEAVE_TYPES,
  DEFAULT_SHIFTS,
  DEFAULT_STANDARD_WORK_DAYS,
  LOCKED_PAYROLL_STATUSES,
  LUNAR_HOLIDAYS_BY_YEAR,
  STATUTORY_PAID_LEAVE_CODES,
  buildDefaultHolidaysForYear,
  computeCalendarStandardWorkDays,
  computeLeavePricing,
  computeNightHours,
  computeNightOtWeight,
  computePunchMetrics,
  resolveStandardWorkDays,
  timeToMinutes,
  vnNowParts
};

export async function getConfiguredStandardWorkDays({ month = null, year = null, period = null } = {}) {
  const settingsRow = await PayrollSettings.findOne({ company_id: 1 }).lean();
  const settings = normalizePayrollSettings(settingsRow || {}, { month, year });
  return resolveStandardWorkDays({ settings, period, month, year });
}

export async function isAttendanceMonthLocked(month, year) {
  const m = Number(month);
  const y = Number(year);
  if (!Number.isSafeInteger(m) || m < 1 || m > 12 || !Number.isSafeInteger(y) || y < 2000 || y > 2200) {
    return false;
  }
  const locked = await PayrollPeriods.findOne({
    salary_month: m,
    salary_year: y,
    status: { $in: LOCKED_PAYROLL_STATUSES }
  }).lean();
  return Boolean(locked);
}

const ensuredHolidayYears = new Set();
const ensuringHolidayYears = new Map();

export async function ensureYearHolidays(year) {
  const yr = Number(year);
  if (!Number.isSafeInteger(yr) || yr < 2000 || yr > 2100) return;
  if (ensuredHolidayYears.has(yr)) return;
  if (ensuringHolidayYears.has(yr)) return ensuringHolidayYears.get(yr);

  const task = (async () => {
    const existingCount = await PublicHolidays.countDocuments({
      holiday_date: { $gte: `${yr}-01-01`, $lte: `${yr}-12-31` }
    });
    if (existingCount === 0) {
      for (const h of buildDefaultHolidaysForYear(yr)) {
        const dup = await PublicHolidays.findOne({ holiday_date: h.holiday_date }).lean();
        if (!dup) {
          await PublicHolidays.create({
            id: await nextId('public_holidays'),
            company_id: 1,
            ...h,
            created_at: new Date()
          });
        }
      }
    }
    ensuredHolidayYears.add(yr);
  })().finally(() => {
    ensuringHolidayYears.delete(yr);
  });

  ensuringHolidayYears.set(yr, task);
  return task;
}

let defaultsReadyPromise = null;
export async function ensureAttendanceDefaults() {
  if (!defaultsReadyPromise) {
    defaultsReadyPromise = (async () => {
      const [shiftCount, leaveCount] = await Promise.all([
        WorkShifts.countDocuments({}),
        LeaveTypes.countDocuments({})
      ]);

      if (shiftCount === 0) {
        for (const s of DEFAULT_SHIFTS) {
          await WorkShifts.create({ id: await nextId('work_shifts'), company_id: 1, ...s, created_at: new Date(), updated_at: new Date() });
        }
      } else {
        await WorkShifts.updateMany({ grace_minutes: { $gt: 10 } }, { $set: { grace_minutes: 10, updated_at: new Date() } });
      }

      if (leaveCount === 0) {
        for (const lt of DEFAULT_LEAVE_TYPES) {
          await LeaveTypes.create({ id: await nextId('leave_types'), company_id: 1, ...lt, created_at: new Date(), updated_at: new Date() });
        }
      } else {
        const existingTypes = await LeaveTypes.find({}).lean();
        for (const lt of existingTypes) {
          if (lt.id === undefined || lt.id === null) {
            await LeaveTypes.updateOne({ _id: lt._id }, { $set: { id: await nextId('leave_types') } });
          }
        }
        if (!existingTypes.some(lt => lt.leave_code === 'CHILD_MARRIAGE')) {
          await LeaveTypes.create({ id: await nextId('leave_types'), company_id: 1, leave_code: 'CHILD_MARRIAGE', leave_name: 'Nghỉ con kết hôn', is_paid: 1, annual_quota: 1, status: 'active', created_at: new Date(), updated_at: new Date() });
        }
      }
    })().catch(err => {
      defaultsReadyPromise = null;
      throw err;
    });
  }

  await defaultsReadyPromise;
  const currentYear = vnNowParts().year;
  await Promise.all([
    ensureYearHolidays(currentYear),
    ensureYearHolidays(currentYear + 1)
  ]);
}

export function buildBadgeCode(employee) {
  const code = String(employee?.employee_code || '').trim();
  const id = employee?.id;
  return code || `TH79-NV${String(id || 0).padStart(4, '0')}`;
}

export function buildQrPayload(employee) {
  const code = buildBadgeCode(employee);
  return `TH79|EMP|${employee?.id ?? ''}|${code}`;
}

export function parseBadgeInput(rawInput = '') {
  const raw = String(rawInput || '').trim();
  if (!raw) return { code: '', employeeId: null };
  if (raw.startsWith('TH79|EMP|')) {
    const parts = raw.split('|');
    const parsedId = Number(parts[2]);
    return {
      code: (parts[3] || '').trim(),
      employeeId: Number.isFinite(parsedId) && parsedId > 0 ? parsedId : null
    };
  }
  return { code: raw, employeeId: null };
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || !vecA.length || vecA.length !== vecB.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    magA += a * a;
    magB += b * b;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

export async function getActiveEmployeesEnriched() {
  const rows = await Employees.find({
    $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }],
    employment_status: { $nin: ['resigned', 'terminated', 'inactive'] }
  }).sort({ id: 1, employee_code: 1 }).lean();
  return enrichEmployees(rows);
}

export async function getBiometricMap() {
  const rows = await EmployeeBiometrics.find({}).lean();
  const map = new Map();
  for (const r of rows) {
    const empId = Number(r.employee_id);
    if (Number.isFinite(empId)) map.set(empId, r);
  }
  return map;
}

export async function enrollEmployeeBiometric({ employeeId, method, payload = {}, actorUserId = null }) {
  await ensureAttendanceDefaults();
  assertValid(isValidNumber(employeeId, { min: 1, integer: true }), 'Mã nhân viên không hợp lệ.');
  const employee = await employeeById(employeeId);
  if (!employee) {
    const err = new Error('Không tìm thấy nhân viên.');
    err.status = 404;
    throw err;
  }
  const empId = Number(employee.id);
  const existing = await EmployeeBiometrics.findOne({ employee_id: { $in: idVariants(empId) } }).lean();
  const now = new Date();
  const patch = { employee_id: empId, updated_at: now, updated_by: actorUserId };

  if (method === 'face') {
    assertValid(payload.descriptor === undefined || Array.isArray(payload.descriptor), 'Dữ liệu khuôn mặt không đúng định dạng.');
    const descriptor = Array.isArray(payload.descriptor) ? payload.descriptor : [];
    assertValid(descriptor.length <= 4096 && descriptor.every(value => typeof value === 'number' && Number.isFinite(value)), 'Vector khuôn mặt vượt giới hạn hoặc chứa dữ liệu không hợp lệ.');
    assertValid(descriptor.length >= 16 || Boolean(payload.face_image), 'Chưa thu được dữ liệu khuôn mặt hợp lệ.');
    if (payload.face_image !== undefined) assertValid(typeof payload.face_image === 'string' && payload.face_image.length <= 350000, 'Ảnh khuôn mặt vượt quá dung lượng cho phép.');
    if (payload.quality !== undefined) assertValid(isValidNumber(payload.quality, { min: 0, max: 100 }), 'Chất lượng ảnh khuôn mặt phải từ 0 đến 100.');
    patch.face_enrolled = true;
    patch.face_descriptor = descriptor;
    patch.face_image = payload.face_image ? String(payload.face_image).slice(0, 350000) : existing?.face_image || null;
    patch.face_quality = payload.quality === undefined ? 95 : Number(payload.quality);
    patch.face_enrolled_at = now;
  } else if (method === 'badge') {
    const badgeCode = String(payload.badge_code || buildBadgeCode(employee)).trim().toUpperCase();
    assertValid(/^[A-Z0-9._-]{3,40}$/.test(badgeCode), 'Mã thẻ phải có 3–40 ký tự chữ, số, dấu chấm, gạch ngang hoặc gạch dưới.');
    const duplicate = await EmployeeBiometrics.findOne({
      badge_code: badgeCode,
      employee_id: { $nin: idVariants(empId) }
    }).lean();
    if (duplicate) {
      const err = new Error(`Mã thẻ "${badgeCode}" đang được gán cho nhân viên khác.`);
      err.status = 409;
      throw err;
    }
    patch.badge_enrolled = true;
    patch.badge_code = badgeCode;
    patch.qr_payload = buildQrPayload({ ...employee, employee_code: badgeCode });
    if (payload.pin_code) {
      const pin = String(payload.pin_code).trim();
      assertValid(/^\d{4,12}$/.test(pin), 'Mã PIN phải gồm 4–12 chữ số.');
      patch.pin_code = pin;
    }
    patch.badge_enrolled_at = now;
  } else if (method === 'fingerprint') {
    const fingerLabel = String(payload.finger_label || 'Ngón trỏ phải').trim();
    const templateHash = String(payload.template_hash || `FP-${employee.employee_code}-${Date.now().toString(36)}`).trim();
    assertValid(['Ngón trỏ phải', 'Ngón cái phải', 'Ngón trỏ trái', 'Ngón cái trái'].includes(fingerLabel), 'Vị trí ngón tay không hợp lệ.');
    assertValid(templateHash.length >= 3 && templateHash.length <= 500, 'Mẫu vân tay không đúng định dạng.');
    if (payload.credential_id !== undefined) assertValid(typeof payload.credential_id === 'string' && payload.credential_id.length <= 2048, 'Mã xác thực vân tay không hợp lệ.');
    if (payload.public_key !== undefined) assertValid(typeof payload.public_key === 'string' && payload.public_key.length <= 8192, 'Khóa công khai vân tay không hợp lệ.');
    patch.fingerprint_enrolled = true;
    patch.fingerprint_label = fingerLabel;
    patch.fingerprint_template = templateHash;
    if (payload.credential_id) patch.webauthn_credential_id = String(payload.credential_id);
    if (payload.public_key) patch.webauthn_public_key = String(payload.public_key);
    patch.fingerprint_enrolled_at = now;
  } else {
    const err = new Error('Phương thức sinh trắc học không hợp lệ.');
    err.status = 400;
    throw err;
  }

  if (existing) {
    await EmployeeBiometrics.updateOne({ _id: existing._id }, { $set: patch });
  } else {
    await EmployeeBiometrics.create({
      id: await nextId('employee_biometrics'),
      badge_code: buildBadgeCode(employee),
      qr_payload: buildQrPayload(employee),
      badge_enrolled: true,
      face_enrolled: false,
      fingerprint_enrolled: false,
      ...patch,
      created_at: now
    });
  }

  return EmployeeBiometrics.findOne({ employee_id: { $in: idVariants(empId) } }).lean();
}

export async function verifyAndIdentify({ method, descriptor, badge_code, employee_id, fingerprint_token, credential_id, pin_code }) {
  await ensureAttendanceDefaults();
  assertValid(['face', 'badge', 'fingerprint', 'manual'].includes(method), 'Phương thức chấm công không hợp lệ.');
  if (employee_id !== undefined && employee_id !== null && employee_id !== '') {
    assertValid(isValidNumber(employee_id, { min: 1, integer: true }), 'Mã nhân viên không hợp lệ.');
  }
  const employees = await getActiveEmployeesEnriched();
  const empById = new Map(employees.map(e => [Number(e.id), e]));
  const bioRows = await EmployeeBiometrics.find({}).lean();
  const bioByEmpId = new Map(bioRows.map(b => [Number(b.employee_id), b]));

  if (method === 'face') {
    const enrolled = bioRows.filter(b => b.face_enrolled && Array.isArray(b.face_descriptor) && b.face_descriptor.length >= 16);
    assertValid(Array.isArray(descriptor) && descriptor.length >= 16 && descriptor.length <= 4096, 'Thiếu dữ liệu khuôn mặt hợp lệ từ camera.');
    assertValid(descriptor.every(value => typeof value === 'number' && Number.isFinite(value)), 'Vector khuôn mặt chứa giá trị không hợp lệ.');

    const compatibleTemplates = enrolled.filter(b => b.face_descriptor.length === descriptor.length);
    if (!compatibleTemplates.length) {
      const err = new Error(enrolled.length
        ? 'Mẫu khuôn mặt hiện có không tương thích. Vui lòng đăng ký lại mẫu khuôn mặt.'
        : 'Chưa có nhân viên nào đăng ký mẫu khuôn mặt. Vui lòng đăng ký mẫu khuôn mặt trước khi quét.');
      err.status = 400;
      throw err;
    }

    const targetPool = employee_id
      ? compatibleTemplates.filter(b => Number(b.employee_id) === Number(employee_id))
      : compatibleTemplates;

    let best = null;
    let bestScore = -1;
    for (const b of targetPool) {
      const sim = cosineSimilarity(descriptor, b.face_descriptor);
      if (sim > bestScore) {
        bestScore = sim;
        best = b;
      }
    }
    if (best && bestScore >= 0.78) {
      const emp = empById.get(Number(best.employee_id));
      if (emp) return { employee: emp, confidence: Math.round(Math.min(99.9, bestScore * 100) * 10) / 10, biometric: best };
    }

    const err = new Error(`Không nhận diện được khuôn mặt khớp (độ tương đồng cao nhất ${Math.max(0, Math.round(bestScore * 100))}%). Hãy thử điều chỉnh ánh sáng hoặc đăng ký lại mẫu.`);
    err.status = 404;
    throw err;
  }

  if (method === 'badge') {
    if (badge_code !== undefined && badge_code !== null) assertValid(typeof badge_code === 'string' && badge_code.length <= 250, 'Mã thẻ vượt quá độ dài cho phép.');
    if (pin_code) assertValid(/^\d{4,12}$/.test(String(pin_code)), 'Mã PIN phải gồm 4–12 chữ số.');
    const parsed = parseBadgeInput(badge_code);
    const searchCode = parsed.code.toUpperCase();
    let matchedEmp = parsed.employeeId ? empById.get(parsed.employeeId) : null;

    if (!matchedEmp && searchCode) {
      const bioMatch = bioRows.find(b =>
        String(b.badge_code || '').trim().toUpperCase() === searchCode ||
        String(b.qr_payload || '').trim().toUpperCase() === String(badge_code || '').trim().toUpperCase()
      );
      if (bioMatch) matchedEmp = empById.get(Number(bioMatch.employee_id));
    }

    if (!matchedEmp && searchCode) {
      matchedEmp = employees.find(e =>
        String(e.employee_code || '').trim().toUpperCase() === searchCode ||
        String(e.identity_number || '').trim().toUpperCase() === searchCode ||
        String(e.id) === searchCode
      );
    }

    if (!matchedEmp && employee_id) {
      matchedEmp = empById.get(Number(employee_id));
    }

    if (!matchedEmp) {
      const err = new Error('Không tìm thấy thẻ / bảng tên phù hợp trong hệ thống.');
      err.status = 404;
      throw err;
    }
    const bio = bioByEmpId.get(Number(matchedEmp.id)) || null;
    if (bio?.pin_code && pin_code && String(bio.pin_code) !== String(pin_code)) {
      const err = new Error('Mã PIN xác thực thẻ không đúng.');
      err.status = 401;
      throw err;
    }
    return { employee: matchedEmp, confidence: 100, biometric: bio };
  }

  if (method === 'fingerprint') {
    let matchedBio = null;
    if (credential_id) {
      matchedBio = bioRows.find(b => b.fingerprint_enrolled && b.webauthn_credential_id === String(credential_id));
    }
    if (!matchedBio && fingerprint_token) {
      matchedBio = bioRows.find(b => b.fingerprint_enrolled && b.fingerprint_template === String(fingerprint_token));
    }
    if (!matchedBio && employee_id) {
      matchedBio = bioRows.find(b => Number(b.employee_id) === Number(employee_id));
      if (!matchedBio || !matchedBio.fingerprint_enrolled) {
        const emp = empById.get(Number(employee_id));
        const err = new Error(`${emp?.full_name || 'Nhân viên'} chưa đăng ký mẫu dấu vân tay.`);
        err.status = 400;
        throw err;
      }
    }
    if (!matchedBio) {
      const err = new Error('Không nhận diện được dấu vân tay. Vui lòng chọn nhân viên hoặc đăng ký mẫu vân tay trước.');
      err.status = 404;
      throw err;
    }
    const emp = empById.get(Number(matchedBio.employee_id));
    if (!emp) {
      const err = new Error('Nhân viên không còn hoạt động.');
      err.status = 404;
      throw err;
    }
    return { employee: emp, confidence: 98.7, biometric: matchedBio };
  }

  if (method === 'manual') {
    const emp = empById.get(Number(employee_id));
    if (!emp) {
      const err = new Error('Không tìm thấy nhân viên.');
      err.status = 404;
      throw err;
    }
    return { employee: emp, confidence: 100, biometric: bioByEmpId.get(Number(emp.id)) || null };
  }

  const err = new Error('Phương thức chấm công không được hỗ trợ.');
  err.status = 400;
  throw err;
}

export async function resolveShift(shiftId = null) {
  await ensureAttendanceDefaults();
  const shifts = hydrateLegacyIds('work_shifts', await WorkShifts.find({ status: 'active' }).sort({ id: 1 }).lean());
  if (shiftId) {
    const found = shifts.find(s => Number(s.id) === Number(shiftId));
    if (found) return found;
  }
  return shifts.find(s => Number(s.is_default) === 1) || shifts[0];
}

export async function recordAttendancePunch({
  employee,
  method,
  confidence = 100,
  shiftId = null,
  action = 'auto',
  location = 'Văn phòng T&H 79',
  device = 'Web Kiosk',
  note = null,
  timestamp = new Date(),
  force = false
}) {
  assertValid(['auto', 'check_in', 'check_out'].includes(action), 'Thao tác chấm công không hợp lệ.');
  assertValid(['face', 'badge', 'fingerprint', 'manual'].includes(method), 'Phương thức chấm công không hợp lệ.');
  assertValid(typeof location === 'string' && location.length <= 160, 'Địa điểm chấm công không hợp lệ.');
  assertValid(typeof device === 'string' && device.length <= 120, 'Tên thiết bị chấm công không hợp lệ.');
  assertValid(note === null || typeof note === 'string' && note.length <= 1000, 'Ghi chú chấm công không được vượt quá 1.000 ký tự.');
  const shift = await resolveShift(shiftId);
  const punchDate = new Date(timestamp);
  const vn = vnNowParts(punchDate);
  const empId = Number(employee.id);

  let existing = await AttendanceRecords.findOne({
    employee_id: { $in: idVariants(empId) },
    work_date: vn.dateStr
  }).lean();

  // Overnight check-out support: if today has no record and an open check-in exists yesterday, close it.
  if (!existing && (action === 'check_out' || action === 'auto')) {
    const yesterdayStr = vnNowParts(new Date(punchDate.getTime() - 86400000)).dateStr;
    const yesterdayOpen = await AttendanceRecords.findOne({
      employee_id: { $in: idVariants(empId) },
      work_date: yesterdayStr,
      check_in_time: { $ne: null },
      check_out_time: null
    }).lean();
    if (yesterdayOpen) existing = yesterdayOpen;
  }

  if (!existing && action !== 'check_out') {
    const metrics = computePunchMetrics({ checkInDate: punchDate, checkOutDate: null, shift });
    const id = await nextId('attendance_records');
    const row = {
      id,
      company_id: 1,
      employee_id: empId,
      shift_id: Number(shift.id),
      shift_name: shift.shift_name,
      work_date: vn.dateStr,
      check_in_time: punchDate,
      check_in_label: vn.timeStr.slice(0, 5),
      check_in_method: method,
      check_in_confidence: confidence,
      check_out_time: null,
      check_out_label: null,
      check_out_method: null,
      check_out_confidence: null,
      late_minutes: metrics.lateMinutes,
      early_leave_minutes: 0,
      worked_hours: 0,
      overtime_hours: 0,
      night_hours: 0,
      night_ot_hours: 0,
      work_unit: 0.5,
      status: metrics.status,
      location,
      device,
      note,
      created_at: new Date(),
      updated_at: new Date()
    };
    await AttendanceRecords.create(row);
    return { action: 'check_in', record: row, shift, employee, confidence };
  }

  if (!existing && action === 'check_out') {
    const err = new Error(`${employee.full_name} chưa có lượt Check-in hôm nay.`);
    err.status = 400;
    throw err;
  }

  if (action === 'check_in' && existing.check_in_time && !force) {
    const err = new Error(`${employee.full_name} đã Check-in lúc ${existing.check_in_label || vnNowParts(existing.check_in_time).timeStr.slice(0, 5)}.`);
    err.status = 409;
    throw err;
  }

  const lastPunch = existing.check_out_time || existing.check_in_time;
  if (!force && lastPunch && Math.abs(punchDate.getTime() - new Date(lastPunch).getTime()) < 30 * 1000) {
    const err = new Error(`${employee.full_name} vừa chấm công cách đây ít giây (${vnNowParts(lastPunch).timeStr.slice(0, 5)}).`);
    err.status = 409;
    throw err;
  }

  const checkInDate = existing.check_in_time ? new Date(existing.check_in_time) : punchDate;
  const checkInShift = existing.shift_id ? await resolveShift(existing.shift_id) : shift;
  const metrics = computePunchMetrics({ checkInDate, checkOutDate: punchDate, shift: checkInShift });

  const patch = {
    check_out_time: punchDate,
    check_out_label: vn.timeStr.slice(0, 5),
    check_out_method: method,
    check_out_confidence: confidence,
    early_leave_minutes: metrics.earlyLeaveMinutes,
    worked_hours: metrics.workedHours,
    overtime_hours: metrics.overtimeHours,
    night_hours: metrics.nightHours,
    night_ot_hours: metrics.nightOtHours,
    work_unit: metrics.workUnit,
    status: metrics.status,
    location,
    device,
    note: note || existing.note || null,
    updated_at: new Date()
  };

  await AttendanceRecords.updateOne({ _id: existing._id }, { $set: patch });
  const updated = { ...existing, ...patch };
  return { action: 'check_out', record: updated, shift: checkInShift, employee, confidence };
}

export async function buildMonthlyTimesheet({ month, year, branch_id = '', department_id = '', employee_id = '', employeeId = '', q = '' }) {
  await ensureAttendanceDefaults();
  const m = Math.max(1, Math.min(12, Number(month || vnNowParts().month)));
  const y = Number(year || vnNowParts().year);
  await ensureYearHolidays(y);
  const daysInMonth = new Date(y, m, 0).getDate();
  const prefix = `${y}-${String(m).padStart(2, '0')}`;
  const startDateStr = `${prefix}-01`;
  const endDateStr = `${prefix}-${String(daysInMonth).padStart(2, '0')}`;

  const targetEmployeeId = employeeId || employee_id || '';
  let employees;
  if (targetEmployeeId) {
    const singleEmp = await employeeById(targetEmployeeId);
    employees = singleEmp ? [singleEmp] : [];
  } else {
    employees = await getActiveEmployeesEnriched();
  }
  if (branch_id) employees = employees.filter(e => Number(e.branch_id) === Number(branch_id));
  if (department_id) employees = employees.filter(e => Number(e.department_id) === Number(department_id));
  if (q) {
    const needle = String(q).trim().toLowerCase();
    employees = employees.filter(e =>
      String(e.full_name || '').toLowerCase().includes(needle) ||
      String(e.employee_code || '').toLowerCase().includes(needle)
    );
  }

  const recordFilter = { work_date: { $gte: startDateStr, $lte: endDateStr } };
  const leaveFilter = {
    status: 'approved',
    start_date: { $lte: endDateStr },
    end_date: { $gte: startDateStr }
  };
  if (targetEmployeeId) {
    const variants = idVariants(targetEmployeeId);
    recordFilter.employee_id = { $in: variants };
    leaveFilter.employee_id = { $in: variants };
  }

  const [initialRecords, approvedLeaves, holidays, leaveTypes] = await Promise.all([
    AttendanceRecords.find(recordFilter).lean(),
    LeaveRequests.find(leaveFilter).lean(),
    PublicHolidays.find({ holiday_date: { $gte: startDateStr, $lte: endDateStr } }).lean(),
    LeaveTypes.find({}).lean()
  ]);

  let syncedAny = 0;
  for (const leave of approvedLeaves) {
    if (leave.request_kind !== 'overtime') {
      syncedAny += await syncApprovedLeaveToAttendance(leave, leave.reviewed_by || null);
    }
  }
  const records = syncedAny > 0
    ? await AttendanceRecords.find(recordFilter).lean()
    : initialRecords;

  // Group records and leaves by employee_id in O(R + L) so timesheet assembly is O(N + R + L)
  const recordsByEmployee = new Map();
  for (const r of records) {
    const empId = Number(r.employee_id);
    if (!Number.isFinite(empId)) continue;
    let list = recordsByEmployee.get(empId);
    if (!list) {
      list = [];
      recordsByEmployee.set(empId, list);
    }
    list.push(r);
  }

  const leavesByEmployee = new Map();
  for (const l of approvedLeaves) {
    const empId = Number(l.employee_id);
    if (!Number.isFinite(empId)) continue;
    let list = leavesByEmployee.get(empId);
    if (!list) {
      list = [];
      leavesByEmployee.set(empId, list);
    }
    list.push(l);
  }

  const leaveTypeMap = new Map(hydrateLegacyIds('leave_types', leaveTypes).map(t => [Number(t.id), t]));
  const holidayMap = new Map(holidays.map(h => [h.holiday_date, h]));
  const todayStr = vnNowParts().dateStr;

  const stdInfo = await getConfiguredStandardWorkDays({ month: m, year: y });
  const standardWorkDays = stdInfo.standardWorkDays;
  const calendarWorkDays = stdInfo.calendarWorkDays;

  const rows = employees.map(emp => {
    const empId = Number(emp.id);
    const empRecords = recordsByEmployee.get(empId) || [];
    const recByDate = new Map(empRecords.map(r => [r.work_date, r]));
    const empLeaves = leavesByEmployee.get(empId) || [];
    const joinDateStr = emp.join_date ? vnNowParts(emp.join_date).dateStr : null;

    const days = {};
    let presentDays = 0;
    let paidLeaveDays = 0;
    let unpaidLeaveDays = 0;
    let holidayDays = 0;
    let lateCount = 0;
    let lateMinutesTotal = 0;
    let totalWorkUnits = 0;
    let overtimeHours = 0;
    let unapprovedOtHours = 0;
    let overtimeWeightedHours = 0;
    let nightHoursTotal = 0;
    let workedHoursTotal = 0;

    // Map approved OT requests by date
    const approvedOtByDate = new Map();
    for (const l of empLeaves) {
      if (l.request_kind === 'overtime') {
        const dt = String(l.start_date || '').slice(0, 10);
        approvedOtByDate.set(dt, (approvedOtByDate.get(dt) || 0) + (Number(l.hours) || 0));
      }
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${prefix}-${String(d).padStart(2, '0')}`;
      const dow = new Date(y, m - 1, d).getDay();
      const dayScale = dow === 6 ? 0.5 : 1;
      const rec = recByDate.get(dateStr);
      const holiday = holidayMap.get(dateStr);
      const isHoliday = Boolean(holiday && Number(holiday.is_paid ?? 1) === 1);
      const dayType = isHoliday ? 'holiday' : dow === 0 ? 'sunday' : 'regular';
      const reqOtHours = approvedOtByDate.get(dateStr) || 0;
      const leave = empLeaves.find(l => l.request_kind !== 'overtime' && l.start_date <= dateStr && l.end_date >= dateStr);

      if (rec) {
        if (rec.status === 'paid_leave' || rec.status === 'unpaid_leave') {
          const isPaid = rec.status === 'paid_leave';
          const unit = isPaid ? Math.min(dayScale, Number(rec.work_unit ?? dayScale)) : 0;
          if (isPaid) {
            paidLeaveDays += unit;
            totalWorkUnits += unit;
            if (unit < dayScale) {
              unpaidLeaveDays += Math.round((dayScale - unit) * 100) / 100;
            }
          } else {
            unpaidLeaveDays += dayScale;
          }
          days[d] = { type: rec.status, label: rec.check_out_label || (isPaid ? 'Nghỉ phép hưởng lương' : 'Nghỉ không lương'), unit };
        } else if (isHoliday) {
          // Paid holiday with actual punch: preserve paid holiday unit (100%) AND add holiday OT (300% day / 390% night)
          const holidayUnit = dow !== 0 ? dayScale : 0;
          if (holidayUnit > 0) {
            holidayDays += holidayUnit;
            totalWorkUnits += holidayUnit;
          }
          const worked = Number(rec.worked_hours || 0);
          const punchOt = Number(rec.overtime_hours || 0);
          const holidayOtHours = reqOtHours > 0 ? reqOtHours : Math.max(worked, punchOt);
          const dayNight = Number(rec.night_hours || 0);
          const nightOtHours = Math.min(holidayOtHours, dayNight);
          const otCalc = computeNightOtWeight({
            otHours: holidayOtHours,
            nightOtHours,
            normalNightHours: 0,
            dayType: 'holiday'
          });
          workedHoursTotal += worked;
          overtimeHours += holidayOtHours;
          overtimeWeightedHours += otCalc.weightedHours;
          nightHoursTotal += dayNight;
          presentDays++;
          days[d] = {
            type: rec.status || 'present',
            is_holiday: true,
            label: holiday.holiday_name,
            unit: holidayUnit,
            check_in: rec.check_in_label,
            check_out: rec.check_out_label,
            late_minutes: 0,
            overtime_hours: holidayOtHours,
            method: rec.check_in_method
          };
        } else if (dow === 0) {
          // Sunday actual punch: weekly rest day (0 regular unit) + Sunday OT (200% day / 270% night)
          const worked = Number(rec.worked_hours || 0);
          const punchOt = Number(rec.overtime_hours || 0);
          const sundayOtHours = reqOtHours > 0 ? reqOtHours : Math.max(worked, punchOt);
          const dayNight = Number(rec.night_hours || 0);
          const nightOtHours = Math.min(sundayOtHours, dayNight);
          const otCalc = computeNightOtWeight({
            otHours: sundayOtHours,
            nightOtHours,
            normalNightHours: 0,
            dayType: 'sunday'
          });
          workedHoursTotal += worked;
          overtimeHours += sundayOtHours;
          overtimeWeightedHours += otCalc.weightedHours;
          nightHoursTotal += dayNight;
          presentDays++;
          days[d] = {
            type: rec.status || 'present',
            is_sunday: true,
            unit: 0,
            check_in: rec.check_in_label,
            check_out: rec.check_out_label,
            late_minutes: 0,
            overtime_hours: sundayOtHours,
            method: rec.check_in_method
          };
        } else {
          // Regular weekday / Saturday punch: only approved OT counts toward payable overtime_weighted_hours;
          // unapproved raw punch OT is tracked separately in unapproved_ot_hours.
          const unit = Number(rec.work_unit ?? (rec.check_out_time ? dayScale : 0.5));
          totalWorkUnits += unit;
          workedHoursTotal += Number(rec.worked_hours || 0);
          const punchOt = Number(rec.overtime_hours || 0);
          const dayOt = reqOtHours;
          const dayUnapprovedOt = Math.max(0, Math.round((punchOt - reqOtHours) * 100) / 100);
          const dayNight = Number(rec.night_hours || 0);
          const recNightOt = Number(rec.night_ot_hours || 0);
          const paidNightOt = Math.min(dayOt, recNightOt);
          const normalNight = Math.max(0, Math.round((dayNight - recNightOt) * 100) / 100);
          const otCalc = computeNightOtWeight({
            otHours: dayOt,
            nightOtHours: paidNightOt,
            normalNightHours: normalNight,
            dayType: 'regular'
          });
          overtimeHours += dayOt;
          unapprovedOtHours += dayUnapprovedOt;
          overtimeWeightedHours += otCalc.weightedHours;
          nightHoursTotal += dayNight;
          if (rec.status === 'late' || rec.status === 'late_and_early' || Number(rec.late_minutes || 0) > 0) {
            lateCount++;
            lateMinutesTotal += Number(rec.late_minutes || 0);
          }
          presentDays++;
          days[d] = {
            type: rec.status || 'present',
            unit,
            check_in: rec.check_in_label,
            check_out: rec.check_out_label,
            late_minutes: rec.late_minutes || 0,
            overtime_hours: dayOt,
            unapproved_ot_hours: dayUnapprovedOt,
            method: rec.check_in_method
          };
        }
      } else if (isHoliday && dow !== 0) {
        holidayDays += dayScale;
        totalWorkUnits += dayScale;
        if (reqOtHours > 0) {
          overtimeHours += reqOtHours;
          overtimeWeightedHours += computeNightOtWeight({ otHours: reqOtHours, dayType: 'holiday' }).weightedHours;
        }
        days[d] = { type: 'holiday', label: holiday.holiday_name, unit: dayScale };
      } else if (leave && dow !== 0) {
        const lt = leaveTypeMap.get(Number(leave.leave_type_id));
        const rawPaid = (leave.is_paid !== undefined && leave.is_paid !== null) ? leave.is_paid : (lt?.is_paid ?? 0);
        const isPaid = rawPaid === true || Number(rawPaid) === 1;
        if (isPaid) {
          paidLeaveDays += dayScale;
          totalWorkUnits += dayScale;
        } else {
          unpaidLeaveDays += dayScale;
        }
        const label = isPaid
          ? (leave.leave_name || lt?.leave_name || 'Nghỉ phép')
          : (leave.leave_name || 'Nghỉ không phép (không lương)');
        days[d] = { type: isPaid ? 'paid_leave' : 'unpaid_leave', label, unit: isPaid ? dayScale : 0 };
      } else if (dow === 0) {
        if (reqOtHours > 0) {
          overtimeHours += reqOtHours;
          overtimeWeightedHours += computeNightOtWeight({ otHours: reqOtHours, dayType: 'sunday' }).weightedHours;
        }
        days[d] = { type: 'weekend', unit: 0, overtime_hours: reqOtHours };
      } else if (dateStr < todayStr && (!joinDateStr || dateStr >= joinDateStr)) {
        if (reqOtHours > 0) {
          overtimeHours += reqOtHours;
          overtimeWeightedHours += computeNightOtWeight({ otHours: reqOtHours, dayType }).weightedHours;
        }
        unpaidLeaveDays += dayScale;
        days[d] = { type: 'unpaid_leave', label: 'Nghỉ không phép (không lương)', unit: 0 };
      } else {
        if (reqOtHours > 0) {
          overtimeHours += reqOtHours;
          overtimeWeightedHours += computeNightOtWeight({ otHours: reqOtHours, dayType }).weightedHours;
        }
        days[d] = { type: 'empty', unit: 0 };
      }
    }

    const totalOt = Math.round(overtimeHours * 100) / 100;
    const totalUnapprovedOt = Math.round(unapprovedOtHours * 100) / 100;
    const totalOtWeighted = Math.round(overtimeWeightedHours * 100) / 100;
    return {
      employee_id: empId,
      employee_code: emp.employee_code,
      full_name: emp.full_name,
      branch_name: emp.branch_name,
      department_name: emp.department_name,
      position_name: emp.position_name,
      employment_status: emp.employment_status,
      present_days: presentDays,
      paid_leave_days: Math.round(paidLeaveDays * 100) / 100,
      unpaid_leave_days: Math.round(unpaidLeaveDays * 100) / 100,
      holiday_days: Math.round(holidayDays * 100) / 100,
      late_count: lateCount,
      late_minutes_total: lateMinutesTotal,
      worked_hours: Math.round(workedHoursTotal * 100) / 100,
      night_hours: Math.round(nightHoursTotal * 100) / 100,
      overtime_hours: totalOt,
      unapproved_ot_hours: totalUnapprovedOt,
      overtime_weighted_hours: totalOtWeighted,
      payable_work_days: Math.round(totalWorkUnits * 100) / 100,
      days
    };
  });

  return {
    month: m,
    year: y,
    daysInMonth,
    standardWorkDays,
    calendarWorkDays,
    differsFromCalendar: stdInfo.differsFromCalendar,
    standardWorkDaysDiff: stdInfo.difference,
    standardWorkDaysSource: 'payroll_settings',
    items: rows
  };
}

export async function countWorkingLeaveDays(startDateStr, endDateStr) {
  const start = new Date(`${String(startDateStr || '').slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${String(endDateStr || '').slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  const startYear = start.getUTCFullYear();
  const endYear = end.getUTCFullYear();
  for (let y = startYear; y <= endYear; y++) await ensureYearHolidays(y);
  const holidays = await PublicHolidays.find({
    holiday_date: { $gte: start.toISOString().slice(0, 10), $lte: end.toISOString().slice(0, 10) }
  }).lean();
  const paidHolidaySet = new Set(holidays.filter(h => Number(h.is_paid ?? 1) === 1).map(h => h.holiday_date));
  let total = 0;
  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const dow = cur.getUTCDay();
    if (dow === 0) continue; // Sunday
    const dateStr = cur.toISOString().slice(0, 10);
    if (paidHolidaySet.has(dateStr)) continue; // Paid holiday
    total += dow === 6 ? 0.5 : 1; // Saturday half-day
  }
  return total;
}

export async function getEmployeeLeaveBalance(employeeId, year = vnNowParts().year) {
  await ensureAttendanceDefaults();
  const types = hydrateLegacyIds('leave_types', await LeaveTypes.find({ status: 'active' }).lean());
  const annualType = types.find(t => t.leave_code === 'ANNUAL') || types[0];
  const baseQuota = Number(annualType?.annual_quota || 12);
  const employee = await employeeById(employeeId);

  let accruedMonths = baseQuota;
  let seniorityBonus = 0;
  if (employee?.join_date) {
    const jd = new Date(employee.join_date);
    if (!Number.isNaN(jd.getTime())) {
      const jy = jd.getUTCFullYear();
      const jm = jd.getUTCMonth() + 1;
      if (jy < year) {
        accruedMonths = baseQuota;
        seniorityBonus = Math.floor(Math.max(0, year - jy) / 5); // +1 day per 5 years (Art. 114 Labor Code 2019)
      } else if (jy === year) {
        accruedMonths = Math.max(1, Math.min(baseQuota, 12 - jm + 1));
      } else {
        accruedMonths = 0;
      }
    }
  }

  const isProbation = employee?.employment_status === 'probation';
  const quota = isProbation ? 0 : Math.min(baseQuota, accruedMonths) + seniorityBonus;

  const start = `${year}-01-01`;
  const end = `${year}-12-31`;
  const approved = await LeaveRequests.find({
    employee_id: { $in: idVariants(employee?.id ?? employeeId) },
    request_kind: { $ne: 'overtime' },
    status: 'approved',
    start_date: { $lte: end },
    end_date: { $gte: start }
  }).lean();

  // Only ANNUAL paid leave deducts from the annual leave quota (marriage/bereavement/sick do not).
  let usedAnnual = 0;
  for (const r of approved) {
    if (r.leave_code === 'ANNUAL' && Number(r.is_paid ?? 0) === 1) {
      const s = String(r.start_date || '').slice(0, 10);
      const e = String(r.end_date || '').slice(0, 10);
      if (s >= start && e <= end) {
        const paidUsed = (r.paid_days !== undefined && r.paid_days !== null)
          ? Number(r.paid_days)
          : Number(r.total_days);
        usedAnnual += Math.max(0, paidUsed || 0);
      } else {
        const clampedStart = s < start ? start : s;
        const clampedEnd = e > end ? end : e;
        const clampedDays = await countWorkingLeaveDays(clampedStart, clampedEnd);
        const paidCap = (r.paid_days !== undefined && r.paid_days !== null) ? Number(r.paid_days) : clampedDays;
        usedAnnual += Math.max(0, Math.min(clampedDays, paidCap));
      }
    }
  }

  return {
    year,
    is_probation: isProbation,
    employment_status: employee?.employment_status || 'active',
    accrued_during_probation: 0,
    seniority_bonus: isProbation ? 0 : seniorityBonus,
    annual_quota: quota,
    used_annual: usedAnnual,
    remaining_annual: Math.max(0, quota - usedAnnual),
    total_approved_requests: approved.length
  };
}

export async function syncApprovedLeaveToAttendance(leaveRequest, reviewerUserId = null) {
  if (!leaveRequest || leaveRequest.request_kind === 'overtime') return 0;
  await ensureAttendanceDefaults();
  const types = hydrateLegacyIds('leave_types', await LeaveTypes.find({}).lean());
  const lt = types.find(t => Number(t.id) === Number(leaveRequest.leave_type_id));
  const rawPaid = (leaveRequest.is_paid !== undefined && leaveRequest.is_paid !== null)
    ? leaveRequest.is_paid
    : (lt?.is_paid ?? 0);
  const isPaid = rawPaid === true || Number(rawPaid) === 1;

  const empId = Number(leaveRequest.employee_id);
  const toYmd = v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
  const startStr = toYmd(leaveRequest.start_date);
  const endStr = toYmd(leaveRequest.end_date);
  const start = new Date(`${startStr}T00:00:00Z`);
  const end = new Date(`${endStr}T00:00:00Z`);
  if (!empId || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;

  const holidays = await PublicHolidays.find({
    holiday_date: { $gte: startStr, $lte: endStr }
  }).lean();
  const paidHolidaySet = new Set(holidays.filter(h => Number(h.is_paid ?? 1) === 1).map(h => h.holiday_date));

  const paidLabel = leaveRequest.leave_name || lt?.leave_name || 'Nghỉ phép hưởng lương';
  const unpaidLabel = 'Nghỉ không phép (không lương)';
  const hasExplicitSplit = leaveRequest.paid_days !== undefined && leaveRequest.paid_days !== null && Number(leaveRequest.unpaid_days || 0) > 0;
  let remainingPaidDays = hasExplicitSplit ? Math.max(0, Number(leaveRequest.paid_days) || 0) : null;
  let synced = 0;

  for (let cur = new Date(start); cur <= end; cur.setUTCDate(cur.getUTCDate() + 1)) {
    const dow = cur.getUTCDay();
    if (dow === 0) continue; // Skip Sunday
    const dateStr = cur.toISOString().slice(0, 10);
    if (paidHolidaySet.has(dateStr)) continue; // Skip paid holidays
    const existing = await AttendanceRecords.findOne({
      employee_id: { $in: idVariants(empId) },
      work_date: dateStr
    }).lean();
    if (existing) continue;

    const dayScale = dow === 6 ? 0.5 : 1;
    let dayIsPaid = isPaid;
    let unit = isPaid ? dayScale : 0;
    if (hasExplicitSplit) {
      if (remainingPaidDays >= dayScale) {
        dayIsPaid = true;
        unit = dayScale;
        remainingPaidDays = Math.round((remainingPaidDays - dayScale) * 100) / 100;
      } else if (remainingPaidDays > 0) {
        dayIsPaid = true;
        unit = remainingPaidDays;
        remainingPaidDays = 0;
      } else {
        dayIsPaid = false;
        unit = 0;
      }
    }

    const leaveLabel = dayIsPaid ? paidLabel : unpaidLabel;
    await AttendanceRecords.create({
      id: await nextId('attendance_records'),
      company_id: 1,
      employee_id: empId,
      work_date: dateStr,
      shift_id: null,
      check_in_time: null,
      check_out_time: null,
      check_in_label: 'Nghỉ phép',
      check_out_label: leaveLabel,
      check_in_method: 'leave',
      check_out_method: 'leave',
      check_in_confidence: null,
      worked_hours: dayIsPaid ? Math.round(unit * 8 * 100) / 100 : 0,
      work_unit: unit,
      late_minutes: 0,
      early_leave_minutes: 0,
      overtime_hours: 0,
      status: dayIsPaid ? 'paid_leave' : 'unpaid_leave',
      leave_request_id: Number(leaveRequest.id),
      notes: `Đơn nghỉ phép đã duyệt (#${leaveRequest.id}): ${leaveLabel}`,
      created_by: reviewerUserId || null,
      created_at: new Date(),
      updated_at: new Date()
    });
    synced++;
  }

  return synced;
}

export const syncApprovedPaidLeaveToAttendance = syncApprovedLeaveToAttendance;
