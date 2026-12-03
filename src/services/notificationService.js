import { Employees, EmployeeContracts, EmployeeChangeRequests, LeaveRequests, AttendanceAdjustments } from '../models/raw.js';
import { enrichEmployees } from './employeeService.js';
import { getDigitalDocumentCoverage, getRequiredDocumentTypes } from './documentCoverageService.js';

export async function notificationFeed(limit = 30, context = {}) {
  const today = new Date();
  const in10 = new Date(today); in10.setDate(in10.getDate() + 10);
  const in30 = new Date(today); in30.setDate(in30.getDate() + 30);

  const [rawEmployees, allContracts, required, pending, pendingLeaves, pendingAdjustments] = await Promise.all([
    context.employees
      ? Promise.resolve(context.employees)
      : Employees.find({ deleted_at: null, employment_status: { $in: ['probation', 'active'] } }).lean(),
    context.contracts
      ? Promise.resolve(context.contracts)
      : EmployeeContracts.find({ status: { $in: ['active', 'signed'] }, end_date: { $ne: null } }).lean(),
    context.requiredTypes
      ? Promise.resolve(context.requiredTypes)
      : getRequiredDocumentTypes(),
    context.pendingCounts
      ? Promise.resolve(context.pendingCounts.pending)
      : EmployeeChangeRequests.countDocuments({ status: 'pending' }),
    context.pendingCounts
      ? Promise.resolve(context.pendingCounts.pendingLeaves)
      : LeaveRequests.countDocuments({ status: 'pending' }),
    context.pendingCounts
      ? Promise.resolve(context.pendingCounts.pendingAdjustments)
      : AttendanceAdjustments.countDocuments({ status: 'pending' })
  ]);

  const employees = rawEmployees.filter(e => ['probation', 'active'].includes(e.employment_status));
  const contracts = allContracts.filter(c => ['active', 'signed'].includes(c.status) && c.end_date != null);

  const [enriched, coverage] = await Promise.all([
    context.enrichedEmployees
      ? Promise.resolve(context.enrichedEmployees.filter(e => ['probation', 'active'].includes(e.employment_status)))
      : enrichEmployees(employees),
    !required.length
      ? Promise.resolve(null)
      : context.documentCoverage
        ? Promise.resolve(context.documentCoverage)
        : getDigitalDocumentCoverage(employees, required)
  ]);

  const enrichedById = new Map(enriched.map(x => [Number(x.id), x]));
  const items = [];
  const empKey = e => e?._id?.toString?.() || e?.id;
  for (const e of enriched) {
    if (e.probation_end_date) {
      const d = new Date(e.probation_end_date);
      if (d <= in10) items.push({ type: 'probation', severity: d < today ? 'danger' : 'warning', employee_id: e.id, title: `${e.full_name} sắp hết thử việc`, detail: `Hạn: ${d.toLocaleDateString('vi-VN')}`, href: `/employees/${empKey(e)}` });
    }
  }
  for (const c of contracts) {
    const d = new Date(c.end_date);
    if (d <= in30) {
      const e = enrichedById.get(Number(c.employee_id));
      items.push({ type: 'contract', severity: d < today ? 'danger' : 'warning', employee_id: c.employee_id, title: `Hợp đồng ${e?.full_name || '#' + c.employee_id} sắp hết hạn`, detail: `Hạn: ${d.toLocaleDateString('vi-VN')}`, href: `/employees/${empKey(e) || c.employee_id}` });
    }
  }
  if (required.length && coverage) {
    for (const e of enriched) {
      const present = coverage.presentByEmployee.get(String(Number(e.id)))?.size || 0;
      const count = Math.max(0, required.length - present);
      if (count) items.push({ type: 'document', severity: count >= 3 ? 'warning' : 'info', employee_id: e.id, title: `${e.full_name} thiếu ${count} hồ sơ số bắt buộc`, detail: e.employee_code, href: `/employees/${empKey(e)}` });
    }
  }
  if (pendingLeaves) items.unshift({ type: 'approval', severity: 'warning', title: `${pendingLeaves} đơn nghỉ phép / OT chờ duyệt`, detail: 'Nghỉ phép & Tăng ca', href: '/self-service/requests' });
  if (pendingAdjustments) items.unshift({ type: 'approval', severity: 'warning', title: `${pendingAdjustments} đơn giải trình công chờ duyệt`, detail: 'Chấm công', href: '/self-service/requests' });
  if (pending) items.unshift({ type: 'approval', severity: 'info', title: `${pending} yêu cầu thay đổi thông tin chờ duyệt`, detail: 'Employee Self-Service', href: '/self-service/requests' });
  const rank = { danger: 0, warning: 1, info: 2 };
  return items.sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3)).slice(0, limit);
}
