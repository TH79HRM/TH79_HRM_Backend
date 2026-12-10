import { Router } from 'express';
import { AttendanceRecords, Employees, LeaveRequests, LeaveTypes, PublicHolidays, Users } from '../models/raw.js';
import { anyPermission } from '../middleware/auth.js';
import { hasPermission } from '../services/permissionService.js';
import { nextId } from '../utils/id.js';
import { audit } from '../services/auditService.js';
import { employeeById, enrichEmployees } from '../services/employeeService.js';
import { idVariants } from '../utils/legacyId.js';
import { hydrateLegacyIds } from '../utils/legacySeedIdentity.js';
import { ensureAttendanceDefaults, ensureYearHolidays, getEmployeeLeaveBalance, isAttendanceMonthLocked, syncApprovedPaidLeaveToAttendance, vnNowParts } from '../services/attendanceService.js';
import {
  WORK_CONDITION_PRESETS,
  addManualLedgerAdjustment,
  cancelLeaveRequestWithLock,
  createLeaveRequestWithLock,
  getEmployeeLeaveBalanceFromLedger,
  getEmployeeLeaveLedger,
  getLeavePolicy,
  listYearEndReviews,
  resolveYearEndReview,
  reviewLeaveRequestWithLock,
  runYearEndCarryoverEvaluation,
  updateLeavePolicy,
  updateLeaveRequestWithLock
} from '../services/leavePolicyService.js';
import { assertValid, isValidDate, isValidNumber } from '../utils/validation.js';

const router = Router();

function actorName(req) {
  return req.auth?.user?.username || req.auth?.user?.full_name || req.auth?.user?.email || 'system';
}

router.get('/policy', async (req, res, next) => {
  try {
    const policy = await getLeavePolicy();
    res.json({ policy, presets: WORK_CONDITION_PRESETS });
  } catch (error) { next(error); }
});

router.put('/policy', anyPermission('attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const policy = await updateLeavePolicy(req.body || {}, {
      actor: actorName(req),
      userId: req.auth?.user?.id || null
    });
    res.json({ ok: true, policy, message: 'Đã cập nhật chính sách nghỉ phép.' });
  } catch (error) { next(error); }
});

router.get('/ledger', async (req, res, next) => {
  try {
    const canViewOthers = hasPermission(req.auth, 'attendance.view') || hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const empId = Number((canViewOthers && req.query.employee_id) ? req.query.employee_id : (req.auth?.user?.employee_id || 0));
    const year = Number(req.query.year || vnNowParts().year);
    if (!empId) return res.json({ year, items: [] });
    const items = await getEmployeeLeaveLedger(empId, year);
    res.json({ year, employee_id: empId, items });
  } catch (error) { next(error); }
});

router.post('/ledger/adjust', anyPermission('attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const empId = Number(req.body?.employee_id || 0);
    assertValid(isValidNumber(empId, { min: 1, integer: true }), 'Vui lòng chọn nhân viên hợp lệ.');
    const year = Number(req.body?.year || vnNowParts().year);
    assertValid(isValidNumber(year, { min: 2000, max: 2200, integer: true }), 'Năm không hợp lệ.');
    const row = await addManualLedgerAdjustment({
      employeeId: empId,
      year,
      delta: req.body?.delta,
      reason: req.body?.reason,
      actor: actorName(req),
      userId: req.auth?.user?.id || null
    });
    const balance = await getEmployeeLeaveBalanceFromLedger(empId, year);
    res.status(201).json({ ok: true, entry: row, balance, message: 'Đã ghi nhận điều chỉnh vào sổ cái phép.' });
  } catch (error) { next(error); }
});

router.get('/year-end-reviews', anyPermission('attendance.view', 'attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const items = await listYearEndReviews({
      from_year: req.query.from_year ? Number(req.query.from_year) : undefined,
      to_year: req.query.to_year ? Number(req.query.to_year) : undefined,
      status: req.query.status || undefined,
      employee_id: req.query.employee_id || undefined
    });
    res.json({ items });
  } catch (error) { next(error); }
});

router.post('/year-end-reviews/evaluate', anyPermission('attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const fromYear = Number(req.body?.from_year || (vnNowParts().year - 1));
    assertValid(isValidNumber(fromYear, { min: 2000, max: 2200, integer: true }), 'Năm đánh giá không hợp lệ.');
    const result = await runYearEndCarryoverEvaluation({
      fromYear,
      asOfDate: req.body?.as_of_date || null,
      actor: actorName(req),
      userId: req.auth?.user?.id || null
    });
    res.json({ ok: true, ...result, message: `Đã tổng hợp phép tồn ${fromYear} → ${fromYear + 1} (${result.reviews.length} hồ sơ chờ HR xử lý).` });
  } catch (error) { next(error); }
});

router.post('/year-end-reviews/:id/resolve', anyPermission('attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const updated = await resolveYearEndReview({
      reviewId: Number(req.params.id),
      action: req.body?.action,
      reason: req.body?.reason,
      extendedUntil: req.body?.extended_until || null,
      actor: actorName(req),
      userId: req.auth?.user?.id || null
    });
    res.json({ ok: true, item: updated, message: `Đã xử lý phép tồn: ${updated.action}.` });
  } catch (error) { next(error); }
});

router.get('/types', async (req, res, next) => {
  try {
    await ensureAttendanceDefaults();
    const types = hydrateLegacyIds('leave_types', await LeaveTypes.find({ status: 'active' }).sort({ id: 1 }).lean());
    res.json({ items: types });
  } catch (error) { next(error); }
});

router.get('/balance', async (req, res, next) => {
  try {
    const canViewOthers = hasPermission(req.auth, 'attendance.view') || hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const empId = Number((canViewOthers && req.query.employee_id) ? req.query.employee_id : (req.auth?.user?.employee_id || 0));
    const policy = await getLeavePolicy();
    const yr = Number(req.query.year || vnNowParts().year);
    if (!empId) {
      return res.json({
        year: yr,
        annual_quota: policy.annual_entitlement_days,
        used_annual: 0,
        remaining_annual: policy.annual_entitlement_days,
        available_annual: policy.annual_entitlement_days,
        allow_advance: policy.allow_advance,
        policy
      });
    }
    const balance = await getEmployeeLeaveBalance(empId, yr);
    res.json({ ...balance, policy });
  } catch (error) { next(error); }
});

router.get('/requests', async (req, res, next) => {
  try {
    await ensureAttendanceDefaults();
    const canManageAll = hasPermission(req.auth, 'attendance.view') || hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const filter = {};
    if (!canManageAll) {
      const empId = Number(req.auth?.user?.employee_id || 0);
      if (!empId) return res.json({ items: [] });
      filter.employee_id = { $in: idVariants(empId) };
    } else if (req.query.employee_id) {
      filter.employee_id = { $in: idVariants(req.query.employee_id) };
    }
    if (req.query.status) filter.status = req.query.status;
    if (req.query.kind) filter.request_kind = req.query.kind;

    const [items, rawTypes, rawEmps, rawUsers] = await Promise.all([
      LeaveRequests.find(filter).sort({ id: -1, created_at: -1 }).lean(),
      LeaveTypes.find({}).lean(),
      Employees.find({ $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] }).lean(),
      Users.find({}, { id: 1, username: 1, full_name: 1 }).lean()
    ]);

    const types = hydrateLegacyIds('leave_types', rawTypes);
    const typeMap = new Map(types.map(t => [Number(t.id), t]));
    const emps = await enrichEmployees(rawEmps);
    const empMap = new Map(emps.map(e => [Number(e.id), e]));
    const userMap = new Map(rawUsers.map(u => [Number(u.id), u.full_name || u.username || '']));

    res.json({
      items: items.map(r => {
        const emp = empMap.get(Number(r.employee_id));
        const lt = typeMap.get(Number(r.leave_type_id));
        const reviewerName = r.reviewed_by_name
          || (r.reviewed_by != null ? (userMap.get(Number(r.reviewed_by)) || (typeof r.reviewed_by === 'string' ? r.reviewed_by : '')) : '');
        return {
          ...r,
          employee_name: emp?.full_name || '',
          employee_code: emp?.employee_code || '',
          branch_name: emp?.branch_name || '',
          reviewed_by_name: reviewerName,
          leave_name: r.request_kind === 'overtime' ? 'Đăng ký tăng ca (OT)' : (r.leave_name || lt?.leave_name || 'Nghỉ phép'),
          is_paid: r.request_kind === 'overtime' ? 1 : (r.is_paid ?? lt?.is_paid ?? 0)
        };
      })
    });
  } catch (error) { next(error); }
});

async function validateLeaveOrOtRules({ kind, employeeId, startDate, endDate, hours, excludeId = null }) {
  if (kind === 'leave') {
    const overlapFilter = {
      employee_id: { $in: idVariants(employeeId) },
      request_kind: 'leave',
      status: { $in: ['pending', 'approved'] },
      start_date: { $lte: endDate },
      end_date: { $gte: startDate }
    };
    if (excludeId !== null) overlapFilter.id = { $nin: idVariants(excludeId) };
    const overlap = await LeaveRequests.findOne(overlapFilter).lean();
    assertValid(!overlap, `Đã có đơn nghỉ phép trùng khoảng ngày (${overlap?.start_date} → ${overlap?.end_date}).`);
    return;
  }

  const yr = Number(startDate.slice(0, 4));
  await ensureYearHolidays(yr);
  const dow = new Date(`${startDate}T00:00:00Z`).getUTCDay();
  const isHoliday = Boolean(await PublicHolidays.findOne({ holiday_date: startDate, is_paid: { $ne: 0 } }).lean());
  const maxDailyOt = (dow === 0 || isHoliday) ? 12 : 4;
  assertValid(Number(hours) <= maxDailyOt, `Ngày ${isHoliday ? 'lễ' : dow === 0 ? 'Chủ nhật' : 'thường'} chỉ được đăng ký tối đa ${maxDailyOt} giờ OT (Bộ luật Lao động 2019).`);

  const monthPrefix = startDate.slice(0, 7);
  const yearFilter = {
    employee_id: { $in: idVariants(employeeId) },
    request_kind: 'overtime',
    status: { $in: ['pending', 'approved'] },
    start_date: { $gte: `${yr}-01-01`, $lte: `${yr}-12-31` }
  };
  if (excludeId !== null) yearFilter.id = { $nin: idVariants(excludeId) };
  const yearOtRows = await LeaveRequests.find(yearFilter).lean();
  const monthHours = yearOtRows.filter(r => String(r.start_date || '').startsWith(monthPrefix)).reduce((s, r) => s + (Number(r.hours) || 0), 0);
  const yearHours = yearOtRows.reduce((s, r) => s + (Number(r.hours) || 0), 0);
  assertValid(monthHours + Number(hours) <= 40, `Tổng giờ OT tháng ${monthPrefix} (${monthHours + Number(hours)}h) vượt giới hạn luật định 40 giờ/tháng.`);
  assertValid(yearHours + Number(hours) <= 300, `Tổng giờ OT năm ${yr} (${yearHours + Number(hours)}h) vượt giới hạn luật định 300 giờ/năm.`);
}

// Không cho tạo/sửa/duyệt/hủy đơn rơi vào tháng đã chốt công hoặc đã khóa cùng kỳ lương.
async function assertMonthsUnlocked(...ranges) {
  const months = new Set();
  for (const [from, to] of ranges) {
    if (!from) continue;
    let [y, m] = String(from).slice(0, 7).split('-').map(Number);
    const [endY, endM] = String(to || from).slice(0, 7).split('-').map(Number);
    while (y < endY || (y === endY && m <= endM)) {
      months.add(`${y}-${String(m).padStart(2, '0')}`);
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
  }
  for (const key of months) {
    const [y, m] = key.split('-').map(Number);
    if (await isAttendanceMonthLocked(m, y)) {
      const err = new Error(`Bảng công tháng ${String(m).padStart(2, '0')}/${y} đã chốt hoặc đã khóa cùng kỳ lương. Hãy mở lại kỳ lương về Nháp trước khi tạo, sửa, duyệt hoặc hủy đơn của tháng này.`);
      err.status = 409;
      throw err;
    }
  }
}

router.post('/requests', async (req, res, next) => {
  try {
    await ensureAttendanceDefaults();
    const canManage = hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const rawEmpTarget = (canManage && req.body.employee_id) ? req.body.employee_id : (req.auth?.user?.employee_id || 0);
    const employee = rawEmpTarget ? await employeeById(rawEmpTarget) : null;
    assertValid(employee && ['probation', 'active'].includes(employee.employment_status), 'Nhân viên không tồn tại hoặc không còn làm việc.');
    const employeeId = Number(employee.id);

    const kind = req.body.request_kind;
    assertValid(['leave', 'overtime'].includes(kind), 'Loại yêu cầu không hợp lệ.');
    const start_date = String(req.body.start_date || '');
    const end_date = kind === 'overtime' ? start_date : String(req.body.end_date || '');
    assertValid(isValidDate(start_date), 'Ngày bắt đầu không hợp lệ.');
    assertValid(isValidDate(end_date), 'Ngày kết thúc không hợp lệ.');
    assertValid(start_date >= vnNowParts().dateStr, 'Không thể tạo đơn cho ngày trong quá khứ.');
    assertValid(end_date >= start_date, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');

    const types = hydrateLegacyIds('leave_types', await LeaveTypes.find({}).lean());
    const leaveType = kind === 'leave'
      ? types.find(t => Number(t.id) === Number(req.body.leave_type_id))
      : null;
    if (kind === 'leave') assertValid(Boolean(leaveType), 'Vui lòng chọn loại nghỉ phép hợp lệ.');

    const reason = String(req.body.reason || '').trim();
    assertValid(reason.length >= 3 && reason.length <= 1000, 'Lý do phải có từ 3 đến 1.000 ký tự.');
    if (kind === 'overtime') {
      assertValid(isValidNumber(req.body.hours, { min: 0.5, max: 12 }), 'Số giờ OT phải từ 0,5 đến 12 giờ.');
      assertValid(Number(req.body.hours) * 2 % 1 === 0, 'Số giờ OT phải theo bước 0,5 giờ.');
      await validateLeaveOrOtRules({ kind, employeeId, startDate: start_date, endDate: end_date, hours: req.body.hours });
    }

    await assertMonthsUnlocked([start_date, end_date]);

    const row = await createLeaveRequestWithLock({
      employee,
      kind,
      leaveType,
      startDate: start_date,
      endDate: end_date,
      hours: req.body.hours,
      reason,
      userId: req.auth?.user?.id || null,
      actor: actorName(req)
    });

    res.status(201).json(row);
  } catch (error) { next(error); }
});

router.post('/requests/:id/review', anyPermission('attendance.manage', 'employee.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const target = await LeaveRequests.findOne({ id: { $in: idVariants(id) } }).lean();
    if (target) await assertMonthsUnlocked([target.start_date, target.end_date]);
    const isSuperAdmin = Boolean(req.auth?.isSuperAdmin || Number(req.auth?.user?.is_super_admin) === 1);
    const updated = await reviewLeaveRequestWithLock({
      requestId: id,
      status: req.body.status,
      reviewerUserId: req.auth?.user?.id || null,
      reviewerLabel: actorName(req),
      reviewNote: req.body.review_note || null,
      isSuperAdmin,
      reviewerEmployeeId: req.auth?.user?.employee_id || null
    });

    if (req.body.status === 'approved') {
      await syncApprovedPaidLeaveToAttendance(updated, req.auth?.user?.id || null);
    }

    res.json({ ok: true, item: updated });
  } catch (error) { next(error); }
});

router.post('/requests/:id/cancel', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await LeaveRequests.findOne({ id: { $in: idVariants(id) } }).lean();
    if (!existing) return res.status(404).json({ message: 'Đơn không tồn tại.' });

    const canManage = hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const currentEmpId = Number(req.auth?.user?.employee_id || 0);
    assertValid(
      canManage || (Number(existing.employee_id) === currentEmpId && ['pending', 'approved'].includes(existing.status)),
      'Bạn không có quyền hủy đơn này.'
    );
    assertValid(['pending', 'approved'].includes(existing.status), 'Chỉ có thể hủy đơn đang chờ duyệt hoặc đã duyệt.');
    await assertMonthsUnlocked([existing.start_date, existing.end_date]);

    await cancelLeaveRequestWithLock({
      requestId: id,
      actor: actorName(req),
      userId: req.auth?.user?.id || null,
      reason: String(req.body?.reason || 'Hủy đơn nghỉ phép').trim(),
      deleteRecord: false
    });
    res.json({ ok: true, message: 'Đã hủy đơn và hoàn phép năm vào sổ cái (nếu có).' });
  } catch (error) { next(error); }
});

router.put('/requests/:id', async (req, res, next) => {
  try {
    await ensureAttendanceDefaults();
    const id = Number(req.params.id);
    const existing = await LeaveRequests.findOne({ id: { $in: idVariants(id) } }).lean();
    if (!existing) return res.status(404).json({ message: 'Đơn không tồn tại.' });
    assertValid(existing.status === 'pending', 'Chỉ có thể chỉnh sửa đơn đang chờ duyệt.');

    const canManage = hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const currentEmpId = Number(req.auth?.user?.employee_id || 0);
    assertValid(canManage || Number(existing.employee_id) === currentEmpId, 'Bạn không có quyền sửa đơn này.');

    const employee = await employeeById(existing.employee_id);
    assertValid(employee && ['probation', 'active'].includes(employee.employment_status), 'Nhân viên không tồn tại hoặc không còn làm việc.');

    const kind = req.body.request_kind || existing.request_kind;
    assertValid(['leave', 'overtime'].includes(kind), 'Loại yêu cầu không hợp lệ.');
    const start_date = String(req.body.start_date || existing.start_date);
    const end_date = kind === 'overtime' ? start_date : String(req.body.end_date || existing.end_date);
    assertValid(isValidDate(start_date), 'Ngày bắt đầu không hợp lệ.');
    assertValid(isValidDate(end_date), 'Ngày kết thúc không hợp lệ.');
    assertValid(start_date >= vnNowParts().dateStr, 'Không thể chọn ngày trong quá khứ.');
    await assertMonthsUnlocked([existing.start_date, existing.end_date], [start_date, end_date]);
    assertValid(end_date >= start_date, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');

    const types = hydrateLegacyIds('leave_types', await LeaveTypes.find({}).lean());
    const leaveType = kind === 'leave'
      ? types.find(t => Number(t.id) === Number(req.body.leave_type_id ?? existing.leave_type_id))
      : null;
    if (kind === 'leave') assertValid(Boolean(leaveType), 'Vui lòng chọn loại nghỉ phép hợp lệ.');

    const reason = String(req.body.reason ?? existing.reason ?? '').trim();
    assertValid(reason.length >= 3 && reason.length <= 1000, 'Lý do phải có từ 3 đến 1.000 ký tự.');
    if (kind === 'overtime') {
      assertValid(isValidNumber(req.body.hours, { min: 0.5, max: 12 }), 'Số giờ OT phải từ 0,5 đến 12 giờ.');
      assertValid(Number(req.body.hours) * 2 % 1 === 0, 'Số giờ OT phải theo bước 0,5 giờ.');
      await validateLeaveOrOtRules({ kind, employeeId: existing.employee_id, startDate: start_date, endDate: end_date, hours: req.body.hours ?? existing.hours, excludeId: id });
    }

    const updated = await updateLeaveRequestWithLock({
      requestId: id,
      employee,
      kind,
      leaveType,
      startDate: start_date,
      endDate: end_date,
      hours: req.body.hours ?? existing.hours,
      reason,
      userId: req.auth?.user?.id || null
    });

    res.json({ ok: true, item: updated });
  } catch (error) { next(error); }
});

router.delete('/requests/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await LeaveRequests.findOne({ id: { $in: idVariants(id) } }).lean();
    if (!existing) return res.status(404).json({ message: 'Đơn không tồn tại.' });

    const canManage = hasPermission(req.auth, 'attendance.manage') || hasPermission(req.auth, 'employee.update');
    const currentEmpId = Number(req.auth?.user?.employee_id || 0);
    assertValid(canManage || (Number(existing.employee_id) === currentEmpId && existing.status === 'pending'), 'Bạn không có quyền xóa đơn này.');
    await assertMonthsUnlocked([existing.start_date, existing.end_date]);

    await cancelLeaveRequestWithLock({
      requestId: id,
      actor: actorName(req),
      userId: req.auth?.user?.id || null,
      reason: String(req.body?.reason || 'Xóa đơn nghỉ phép').trim(),
      deleteRecord: true
    });

    res.json({ ok: true });
  } catch (error) { next(error); }
});

export default router;
