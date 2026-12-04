export const PUBLISHED_PAYSLIP_STATUSES = Object.freeze(['approved', 'paid', 'closed']);

export const ALLOWED_PROFILE_FIELDS = Object.freeze([
  'phone',
  'email',
  'current_address',
  'permanent_address',
  'professional_qualification'
]);

export const MAX_PROOF_DATA_URL_LENGTH = 2_800_000;

const ALLOWED_PROOF_DATA_URL_RE = /^data:(image\/(png|jpeg|jpg|webp)|application\/pdf);base64,[A-Za-z0-9+/=\r\n]+$/;

export function isSuperAdminAuth(auth) {
  return Boolean(
    auth?.isSuperAdmin ||
    Number(auth?.user?.is_super_admin) === 1 ||
    auth?.user?.is_super_admin === true
  );
}

export function hasAuthPermission(auth, permission) {
  return Boolean(
    isSuperAdminAuth(auth) ||
    auth?.permissions?.includes('*') ||
    auth?.permissions?.includes(permission)
  );
}

export function maskIdentityNumber(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (raw.length <= 4) return '*'.repeat(raw.length);
  return `${'*'.repeat(raw.length - 4)}${raw.slice(-4)}`;
}

export function canAccessContractFile(auth, contract) {
  if (!auth?.user) return false;
  if (hasAuthPermission(auth, 'contract.view')) return true;
  if (!contract) return false;
  const actorEmpId = Number(auth.user.employee_id);
  const ownerEmpId = Number(contract.employee_id);
  return Number.isSafeInteger(actorEmpId) && actorEmpId > 0 && actorEmpId === ownerEmpId;
}

export function canCancelSelfRequest(auth, reqItem) {
  const actorEmpId = Number(auth?.user?.employee_id || 0);
  if (!Number.isSafeInteger(actorEmpId) || actorEmpId <= 0) {
    return { allowed: false, status: 403, message: 'Tài khoản chưa liên kết hồ sơ nhân viên.' };
  }
  if (!reqItem) {
    return { allowed: false, status: 404, message: 'Không tìm thấy yêu cầu.' };
  }
  if (Number(reqItem.employee_id) !== actorEmpId) {
    return { allowed: false, status: 403, message: 'Bạn chỉ được hủy yêu cầu của chính mình.' };
  }
  if (reqItem.status !== 'pending') {
    return { allowed: false, status: 400, message: 'Chỉ có thể hủy yêu cầu đang ở trạng thái chờ duyệt.' };
  }
  return { allowed: true, status: 200 };
}

export function canFeedbackPayslip(auth, item, period) {
  const actorEmpId = Number(auth?.user?.employee_id || 0);
  if (!Number.isSafeInteger(actorEmpId) || actorEmpId <= 0) {
    return { allowed: false, status: 403, message: 'Tài khoản chưa liên kết hồ sơ nhân viên.' };
  }
  if (!item) {
    return { allowed: false, status: 404, message: 'Không tìm thấy phiếu lương.' };
  }
  if (Number(item.employee_id) !== actorEmpId) {
    return { allowed: false, status: 403, message: 'Bạn chỉ được phản hồi phiếu lương của chính mình.' };
  }
  if (!period || !PUBLISHED_PAYSLIP_STATUSES.includes(period.status)) {
    return {
      allowed: false,
      status: 403,
      message: 'Chỉ được xác nhận hoặc thắc mắc phiếu lương của kỳ lương đã duyệt, đã chi hoặc đã khóa.'
    };
  }
  return { allowed: true, status: 200 };
}

export function canReviewAdjustment(auth, item, { requireManage = false } = {}) {
  if (!auth?.user) {
    return { allowed: false, status: 401, message: 'Vui lòng đăng nhập.' };
  }
  const hasPerm = hasAuthPermission(auth, 'attendance.manage') ||
    (!requireManage && hasAuthPermission(auth, 'employee.update'));
  if (!hasPerm) {
    return { allowed: false, status: 403, message: 'Bạn không có quyền duyệt đơn giải trình công.' };
  }
  if (!item) {
    return { allowed: false, status: 404, message: 'Đơn giải trình không tồn tại.' };
  }
  if (item.status !== 'pending') {
    return { allowed: false, status: 400, message: 'Đơn giải trình không còn chờ duyệt.' };
  }
  const actorEmpId = Number(auth.user.employee_id || 0);
  if (actorEmpId > 0 && actorEmpId === Number(item.employee_id) && !isSuperAdminAuth(auth)) {
    return { allowed: false, status: 403, message: 'Không thể tự duyệt đơn giải trình công của chính mình.' };
  }
  return { allowed: true, status: 200 };
}

export function validateDependentInfo(info, currentYear = new Date().getFullYear()) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    return { valid: false, message: 'Thiếu thông tin người phụ thuộc.' };
  }
  const full_name = String(info.full_name || '').trim();
  const relationship = String(info.relationship || '').trim();
  const id_number = String(info.id_number || '').trim();
  const hasBirthYear = info.birth_year !== undefined && info.birth_year !== null && info.birth_year !== '';
  const birth_year = hasBirthYear ? Number(info.birth_year) : null;

  if (full_name.length < 2 || full_name.length > 120) {
    return { valid: false, message: 'Họ và tên người phụ thuộc phải có từ 2 đến 120 ký tự.' };
  }
  if (relationship.length < 2 || relationship.length > 60) {
    return { valid: false, message: 'Mối quan hệ người phụ thuộc không hợp lệ.' };
  }
  if (birth_year === null || !Number.isInteger(birth_year) || birth_year < 1900 || birth_year > currentYear) {
    return { valid: false, message: `Năm sinh người phụ thuộc phải là số nguyên từ 1900 đến ${currentYear}.` };
  }
  if (id_number.length > 40) {
    return { valid: false, message: 'Số CCCD / Giấy khai sinh không được vượt quá 40 ký tự.' };
  }
  return {
    valid: true,
    value: {
      full_name,
      relationship,
      birth_year,
      id_number: id_number || null
    }
  };
}

export function validateProofDataUrl(dataUrl) {
  if (dataUrl === undefined || dataUrl === null || dataUrl === '') {
    return { valid: true, value: null };
  }
  if (typeof dataUrl !== 'string') {
    return { valid: false, message: 'Định dạng tệp minh chứng không hợp lệ.' };
  }
  const trimmed = dataUrl.trim();
  if (!trimmed) return { valid: true, value: null };
  if (trimmed.length > MAX_PROOF_DATA_URL_LENGTH) {
    return { valid: false, message: 'Tệp minh chứng vượt quá dung lượng tối đa 2MB.' };
  }
  if (!ALLOWED_PROOF_DATA_URL_RE.test(trimmed)) {
    return { valid: false, message: 'Minh chứng chỉ hỗ trợ ảnh PNG, JPG, WEBP hoặc PDF (dạng base64 data URL).' };
  }
  return { valid: true, value: trimmed };
}

export function escapeCsvCell(value, { isNumeric = false } = {}) {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  if (!isNumeric && /^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function formatBankTransferCsv(items = [], period = {}) {
  const headers = [
    'STT',
    'Mã NV',
    'Họ và tên',
    'Số tài khoản',
    'Ngân hàng',
    'Thực lãnh (VND)',
    'Nội dung chuyển khoản'
  ];
  const periodLabel = period?.salary_month && period?.salary_year
    ? `T${String(period.salary_month).padStart(2, '0')}/${period.salary_year}`
    : String(period?.salary_code || period?.id || '').trim();

  const payable = (Array.isArray(items) ? items : []).filter(item => Number(item?.net_salary || 0) > 0);
  const lines = [headers.map(h => escapeCsvCell(h)).join(',')];

  payable.forEach((item, index) => {
    const code = String(item.employee_code || item.employee?.employee_code || '').trim();
    const fullName = String(item.full_name || item.employee?.full_name || '').trim();
    const bankAccount = String(item.bank_account_number || item.employee?.bank_account_number || '').trim();
    const bankName = String(item.bank_name || item.employee?.bank_name || '').trim();
    const netAmount = Math.round(Number(item.net_salary || 0));
    const description = `Luong ${periodLabel} ${code} ${fullName}`.replace(/\s+/g, ' ').trim();

    lines.push([
      escapeCsvCell(index + 1, { isNumeric: true }),
      escapeCsvCell(code),
      escapeCsvCell(fullName),
      escapeCsvCell(bankAccount),
      escapeCsvCell(bankName),
      escapeCsvCell(netAmount, { isNumeric: true }),
      escapeCsvCell(description)
    ].join(','));
  });

  return `\uFEFF${lines.join('\r\n')}`;
}

function toTimestamp(value) {
  if (!value) return 0;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function buildSelfNotifications({
  employeeId,
  leaves = [],
  adjustments = [],
  profileRequests = [],
  payrollItems = [],
  periods = [],
  limit = 20
}) {
  const empId = Number(employeeId);
  if (!Number.isSafeInteger(empId) || empId <= 0) return [];

  const notifications = [];

  for (const r of leaves) {
    if (Number(r.employee_id) !== empId) continue;
    if (!['approved', 'rejected'].includes(r.status)) continue;
    const approved = r.status === 'approved';
    const label = r.request_kind === 'overtime' ? 'Đơn tăng ca (OT)' : (r.leave_name || 'Đơn nghỉ phép');
    const ts = r.reviewed_at || r.updated_at || r.created_at;
    notifications.push({
      id: `leave-${r.id ?? r._id}`,
      type: 'leave',
      status: r.status,
      severity: approved ? 'success' : 'danger',
      title: `${label} đã ${approved ? 'được duyệt' : 'bị từ chối'}`,
      detail: `${r.start_date || ''}${r.end_date && r.end_date !== r.start_date ? ` → ${r.end_date}` : ''}${r.review_note ? ` · ${r.review_note}` : ''}`.trim(),
      href: '/me',
      employee_id: empId,
      created_at: ts ? new Date(ts).toISOString() : null,
      _ts: toTimestamp(ts)
    });
  }

  for (const a of adjustments) {
    if (Number(a.employee_id) !== empId) continue;
    if (!['approved', 'rejected'].includes(a.status)) continue;
    const approved = a.status === 'approved';
    const ts = a.reviewed_at || a.updated_at || a.created_at;
    notifications.push({
      id: `adj-${a.id ?? a._id}`,
      type: 'attendance_adjustment',
      status: a.status,
      severity: approved ? 'success' : 'danger',
      title: `Giải trình công ${a.work_date || ''} đã ${approved ? 'được duyệt' : 'bị từ chối'}`,
      detail: `${a.requested_check_in || ''}–${a.requested_check_out || ''}${a.review_note ? ` · ${a.review_note}` : ''}`.trim(),
      href: '/me',
      employee_id: empId,
      created_at: ts ? new Date(ts).toISOString() : null,
      _ts: toTimestamp(ts)
    });
  }

  for (const p of profileRequests) {
    if (Number(p.employee_id) !== empId) continue;
    if (!['approved', 'rejected'].includes(p.status)) continue;
    const approved = p.status === 'approved';
    const isDep = p.field_code === 'dependent_registration';
    const ts = p.reviewed_at || p.updated_at || p.created_at;
    notifications.push({
      id: `profile-${p.id ?? p._id}`,
      type: 'profile_request',
      status: p.status,
      severity: approved ? 'success' : 'danger',
      title: `${isDep ? 'Đăng ký người phụ thuộc' : `Yêu cầu cập nhật ${p.field_code || 'hồ sơ'}`} đã ${approved ? 'được duyệt' : 'bị từ chối'}`,
      detail: `${p.new_value || ''}${p.review_note ? ` · ${p.review_note}` : ''}`.trim(),
      href: '/me',
      employee_id: empId,
      created_at: ts ? new Date(ts).toISOString() : null,
      _ts: toTimestamp(ts)
    });
  }

  const periodMap = new Map(
    (Array.isArray(periods) ? periods : [])
      .filter(p => PUBLISHED_PAYSLIP_STATUSES.includes(p.status))
      .map(p => [Number(p.id), p])
  );

  for (const item of payrollItems) {
    if (Number(item.employee_id) !== empId) continue;
    const period = periodMap.get(Number(item.payroll_period_id));
    if (!period) continue;
    const ts = period.paid_at || period.approved_at || period.updated_at || item.updated_at || item.created_at;
    const periodTitle = period.salary_name ||
      (period.salary_month && period.salary_year ? `Bảng lương ${period.salary_month}/${period.salary_year}` : `Kỳ lương #${period.id}`);
    const statusText = period.status === 'paid' ? 'đã chi trả' : period.status === 'closed' ? 'đã khóa sổ' : 'đã phát hành';
    notifications.push({
      id: `payslip-${item.id ?? item._id}`,
      type: 'payslip',
      status: period.status,
      severity: 'info',
      title: `Phiếu lương ${periodTitle} ${statusText}`,
      detail: `Thực lãnh: ${Math.round(Number(item.net_salary || 0)).toLocaleString('vi-VN')} đ`,
      href: '/me',
      employee_id: empId,
      created_at: ts ? new Date(ts).toISOString() : null,
      _ts: toTimestamp(ts)
    });
  }

  return notifications
    .sort((a, b) => b._ts - a._ts)
    .slice(0, limit)
    .map(({ _ts, ...clean }) => clean);
}
