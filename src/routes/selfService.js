import { Router } from 'express';
import mongoose from 'mongoose';
import {
  AttendanceAdjustments,
  ContractTypes,
  DocumentTypes,
  EmployeeChangeRequests,
  EmployeeContractFiles,
  EmployeeContracts,
  EmployeeDocuments,
  Employees,
  LeaveRequests,
  PayrollItems,
  PayrollPeriods
} from '../models/raw.js';
import { nextId } from '../utils/id.js';
import { idVariants } from '../utils/legacyId.js';
import { audit } from '../services/auditService.js';
import { can } from '../middleware/auth.js';
import { employeeById } from '../services/employeeService.js';
import { assertValid, isValidEmail, isValidPhone } from '../utils/validation.js';
import {
  ALLOWED_PROFILE_FIELDS,
  PUBLISHED_PAYSLIP_STATUSES,
  buildSelfNotifications,
  canCancelSelfRequest,
  isSuperAdminAuth,
  maskIdentityNumber,
  validateDependentInfo,
  validateProofDataUrl
} from '../services/essHelpers.js';

const router = Router();

async function findChangeRequestById(rawId, extraFilter = {}) {
  if (mongoose.isValidObjectId(String(rawId))) {
    const byMongo = await EmployeeChangeRequests.findOne({ _id: rawId, ...extraFilter }).lean();
    if (byMongo) return byMongo;
  }
  const variants = idVariants(rawId);
  if (!variants.length) return null;
  return EmployeeChangeRequests.findOne({ id: { $in: variants }, ...extraFilter }).lean();
}

router.get('/me', async (req, res, next) => {
  try {
    const id = Number(req.auth?.user?.employee_id || 0);
    if (!id) return res.status(404).json({ message: 'Tài khoản chưa liên kết hồ sơ nhân viên.' });

    const employee = await employeeById(id);
    if (!employee) return res.status(404).json({ message: 'Không tìm thấy hồ sơ nhân viên.' });

    const empVariants = idVariants(id);
    const [requests, contracts, documents, types, contractTypes] = await Promise.all([
      EmployeeChangeRequests.find({ employee_id: { $in: empVariants } }).sort({ id: -1 }).lean(),
      EmployeeContracts.find({ employee_id: { $in: empVariants } }).sort({ id: -1 }).lean(),
      EmployeeDocuments.find({ employee_id: { $in: empVariants } }).lean(),
      DocumentTypes.find({}).lean(),
      ContractTypes.find({}).lean()
    ]);

    const contractIds = [...new Set(contracts.map(c => Number(c.id)).filter(Number.isFinite))];
    const contractFiles = contractIds.length
      ? await EmployeeContractFiles.find({
          employee_contract_id: { $in: contractIds.flatMap(idVariants) }
        }).sort({ id: -1 }).lean()
      : [];

    const filesByContract = new Map();
    for (const f of contractFiles) {
      const key = Number(f.employee_contract_id);
      if (!filesByContract.has(key)) filesByContract.set(key, []);
      filesByContract.get(key).push({
        id: f.id,
        _id: f._id,
        employee_contract_id: f.employee_contract_id,
        original_name: f.original_name,
        mime_type: f.mime_type,
        file_size: f.file_size,
        created_at: f.created_at
      });
    }

    const contractTypeMap = new Map(contractTypes.map(t => [Number(t.id), t.contract_type_name]));
    const contractsWithFiles = contracts.map(c => ({
      ...c,
      contract_type_name: c.contract_type_name || contractTypeMap.get(Number(c.contract_type_id)) || null,
      files: filesByContract.get(Number(c.id)) || []
    }));

    const { identity_number, ...employeeRest } = employee;
    const safeEmployee = {
      ...employeeRest,
      identity_number_masked: maskIdentityNumber(identity_number),
      tax_code: employee.tax_code || null,
      social_insurance_number: employee.social_insurance_number || null,
      bank_account_number: employee.bank_account_number || null,
      bank_name: employee.bank_name || null,
      tax_dependents: Number(employee.tax_dependents || 0),
      dependents: Array.isArray(employee.dependents) ? employee.dependents : []
    };

    res.json({
      employee: safeEmployee,
      requests,
      contracts: contractsWithFiles,
      documents,
      documentTypes: types
    });
  } catch (error) { next(error); }
});

router.post('/requests', async (req, res, next) => {
  try {
    const employeeId = Number(req.auth?.user?.employee_id || 0);
    assertValid(Number.isSafeInteger(employeeId) && employeeId > 0, 'Tài khoản chưa liên kết nhân viên.');

    const fieldName = String(req.body?.field_name || '').trim();
    const isDependentRegistration = fieldName === 'dependent_registration';
    assertValid(
      isDependentRegistration || ALLOWED_PROFILE_FIELDS.includes(fieldName),
      'Trường dữ liệu không hỗ trợ yêu cầu tự cập nhật.'
    );

    const employee = await Employees.findOne({ id: { $in: idVariants(employeeId) } }).lean();
    assertValid(employee, 'Không tìm thấy hồ sơ nhân viên.');

    const now = new Date();
    const id = await nextId('employee_change_requests');
    const requestNote = String(req.body?.reason || '').trim().slice(0, 1000) || null;

    if (isDependentRegistration) {
      const depCheck = validateDependentInfo(req.body?.dependent_info);
      assertValid(depCheck.valid, depCheck.message);

      const proofCheck = validateProofDataUrl(req.body?.proof_data_url);
      assertValid(proofCheck.valid, proofCheck.message);

      const dep = depCheck.value;
      const proofFileName = String(req.body?.proof_file_name || '').trim().slice(0, 200) || null;
      const rawSummary = String(req.body?.new_value || '').trim();
      const summary = rawSummary.length >= 2 && rawSummary.length <= 500
        ? rawSummary
        : `${dep.full_name} (${dep.relationship}, sinh năm ${dep.birth_year}${dep.id_number ? `, CCCD/GKS: ${dep.id_number}` : ''})`;

      await EmployeeChangeRequests.create({
        id,
        employee_id: employeeId,
        user_id: req.auth.user.id,
        field_code: 'dependent_registration',
        old_value: String(Number(employee.tax_dependents || 0)),
        new_value: summary,
        dependent_info: dep,
        proof_data_url: proofCheck.value,
        proof_file_name: proofFileName,
        request_note: requestNote,
        status: 'pending',
        reviewed_by: null,
        reviewed_at: null,
        review_note: null,
        created_at: now,
        updated_at: now
      });

      await audit(req, {
        module: 'self_service',
        action: 'request',
        recordType: 'employee_change_request',
        recordId: id,
        employeeId,
        description: `Yêu cầu đăng ký người phụ thuộc: ${dep.full_name} (${dep.relationship})`
      });
      return res.status(201).json({ id });
    }

    const value = String(req.body?.new_value || '').trim();
    assertValid(value.length >= 2 && value.length <= 500, 'Giá trị mới phải có từ 2 đến 500 ký tự.');
    if (fieldName === 'email') assertValid(isValidEmail(value), 'Email không đúng định dạng.');
    if (fieldName === 'phone') assertValid(isValidPhone(value), 'Số điện thoại không đúng định dạng.');

    await EmployeeChangeRequests.create({
      id,
      employee_id: employeeId,
      user_id: req.auth.user.id,
      field_code: fieldName,
      old_value: employee[fieldName] ?? null,
      new_value: value,
      request_note: requestNote,
      status: 'pending',
      reviewed_by: null,
      reviewed_at: null,
      review_note: null,
      created_at: now,
      updated_at: now
    });

    await audit(req, {
      module: 'self_service',
      action: 'request',
      recordType: 'employee_change_request',
      recordId: id,
      employeeId,
      description: `Yêu cầu cập nhật ${fieldName}`
    });
    res.status(201).json({ id });
  } catch (error) { next(error); }
});

router.delete('/requests/:id', async (req, res, next) => {
  try {
    const reqItem = await findChangeRequestById(req.params.id);
    const check = canCancelSelfRequest(req.auth, reqItem);
    if (!check.allowed) {
      return res.status(check.status).json({ message: check.message });
    }

    await EmployeeChangeRequests.deleteOne({ _id: reqItem._id });
    await audit(req, {
      module: 'self_service',
      action: 'cancel_request',
      recordType: 'employee_change_request',
      recordId: reqItem.id,
      employeeId: Number(reqItem.employee_id),
      description: `Nhân viên hủy yêu cầu cập nhật ${reqItem.field_code}`
    });
    res.json({ ok: true, id: reqItem.id });
  } catch (error) { next(error); }
});

router.get('/requests', can('employee.update'), async (req, res, next) => {
  try {
    const items = await EmployeeChangeRequests.find({}).sort({ id: -1 }).lean();
    const empIds = [...new Set(items.map(x => Number(x.employee_id)).filter(Number.isFinite))];
    const emps = empIds.length
      ? await Employees.find({ id: { $in: empIds.flatMap(idVariants) } }).lean()
      : [];
    const em = new Map(emps.map(x => [Number(x.id), x]));
    res.json({
      items: items.map(x => ({
        ...x,
        employee_name: em.get(Number(x.employee_id))?.full_name || '',
        employee_code: em.get(Number(x.employee_id))?.employee_code || ''
      }))
    });
  } catch (error) { next(error); }
});

router.post('/requests/:id/review', can('employee.update'), async (req, res, next) => {
  try {
    assertValid(['approved', 'rejected'].includes(req.body?.status), 'Trạng thái duyệt không hợp lệ.');
    const r = await findChangeRequestById(req.params.id, { status: 'pending' });
    if (!r) return res.status(404).json({ message: 'Yêu cầu không còn chờ duyệt.' });

    const isSuperAdmin = isSuperAdminAuth(req.auth);
    if (req.auth?.user?.employee_id && Number(req.auth.user.employee_id) === Number(r.employee_id) && !isSuperAdmin) {
      return res.status(403).json({ message: 'Không thể tự duyệt yêu cầu cập nhật hồ sơ của chính mình.' });
    }

    const status = req.body.status;
    const now = new Date();

    if (status === 'approved') {
      if (r.field_code === 'dependent_registration') {
        const emp = await Employees.findOne({ id: { $in: idVariants(r.employee_id) } }).lean();
        if (emp) {
          const currentDeps = Array.isArray(emp.dependents) ? emp.dependents : [];
          const depInfo = r.dependent_info && typeof r.dependent_info === 'object'
            ? r.dependent_info
            : { full_name: String(r.new_value || '').trim(), relationship: 'Người phụ thuộc', birth_year: null, id_number: null };
          const depEntry = {
            ...depInfo,
            id: `dep-${r.id}-${now.getTime()}`,
            request_id: r.id,
            registered_at: now.toISOString()
          };
          await Employees.updateOne(
            { _id: emp._id },
            {
              $set: {
                dependents: [...currentDeps, depEntry],
                tax_dependents: Number(emp.tax_dependents || 0) + 1,
                updated_at: now
              }
            }
          );
        }
      } else if (ALLOWED_PROFILE_FIELDS.includes(r.field_code)) {
        await Employees.updateOne(
          { id: { $in: idVariants(r.employee_id) } },
          { $set: { [r.field_code]: r.new_value, updated_at: now } }
        );
      }
    }

    await EmployeeChangeRequests.updateOne(
      { _id: r._id },
      {
        $set: {
          status,
          reviewed_by: req.auth.user.id,
          reviewed_at: now,
          review_note: String(req.body?.review_note || '').trim().slice(0, 1000) || null,
          updated_at: now
        }
      }
    );

    await audit(req, {
      module: 'self_service',
      action: 'review',
      recordType: 'employee_change_request',
      recordId: r.id,
      employeeId: r.employee_id,
      description: `${status === 'approved' ? 'Duyệt' : 'Từ chối'} yêu cầu cập nhật ${r.field_code}`
    });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.get('/notifications', async (req, res, next) => {
  try {
    const empId = Number(req.auth?.user?.employee_id || 0);
    if (!Number.isSafeInteger(empId) || empId <= 0) {
      return res.json({ items: [], alerts: [] });
    }

    const empVariants = idVariants(empId);
    const [leaves, adjustments, profileRequests, payrollItems] = await Promise.all([
      LeaveRequests.find({
        employee_id: { $in: empVariants },
        status: { $in: ['approved', 'rejected'] }
      }).sort({ reviewed_at: -1, updated_at: -1, id: -1 }).limit(20).lean(),
      AttendanceAdjustments.find({
        employee_id: { $in: empVariants },
        status: { $in: ['approved', 'rejected'] }
      }).sort({ reviewed_at: -1, updated_at: -1, id: -1 }).limit(20).lean(),
      EmployeeChangeRequests.find({
        employee_id: { $in: empVariants },
        status: { $in: ['approved', 'rejected'] }
      }).sort({ reviewed_at: -1, updated_at: -1, id: -1 }).limit(20).lean(),
      PayrollItems.find({
        employee_id: { $in: empVariants }
      }).sort({ updated_at: -1, id: -1 }).limit(20).lean()
    ]);

    const periodIds = [...new Set(payrollItems.map(x => Number(x.payroll_period_id)).filter(Number.isFinite))];
    const periods = periodIds.length
      ? await PayrollPeriods.find({
          id: { $in: periodIds.flatMap(idVariants) },
          status: { $in: PUBLISHED_PAYSLIP_STATUSES }
        }).lean()
      : [];

    const items = buildSelfNotifications({
      employeeId: empId,
      leaves,
      adjustments,
      profileRequests,
      payrollItems,
      periods,
      limit: 20
    });

    res.json({ items, alerts: items });
  } catch (error) { next(error); }
});

export default router;
