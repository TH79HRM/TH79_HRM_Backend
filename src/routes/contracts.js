import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { EmployeeContracts, EmployeeContractFiles, EmployeeStatusHistory, ContractTypes, Employees } from '../models/raw.js';
import { vnNowParts } from '../services/attendanceService.js';
import { can } from '../middleware/auth.js';
import { nextId } from '../utils/id.js';
import { idVariants } from '../utils/legacyId.js';
import { hydrateLegacyIds } from '../utils/legacySeedIdentity.js';
import { audit } from '../services/auditService.js';
import { env } from '../config/env.js';
import { enrichEmployees, employeeById } from '../services/employeeService.js';
import { canAccessContractFile } from '../services/essHelpers.js';
import { assertValid, isValidDate, isValidNumber } from '../utils/validation.js';
import {
  privateAssetUrl,
  sanitizeAssetPart
} from '../services/cloudinaryService.js';
import {
  deleteStoredAsset,
  isAllowedUploadFile,
  streamGridFsFile,
  uploadBufferToStorage
} from '../services/gridfsStorage.js';

const router = Router();
const legacyDir = path.resolve(process.cwd(), env.uploadDir);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, isAllowedUploadFile(file, { allowPdf: true }))
});

async function getHydratedContractTypes(activeOnly = false) {
  const filter = activeOnly ? { status: 'active' } : {};
  const raw = await ContractTypes.find(filter).sort({ id: 1 }).lean();
  return hydrateLegacyIds('contract_types', raw);
}

async function resolveContractType(rawId) {
  const types = await getHydratedContractTypes(true);
  const num = Number(rawId);
  return types.find(t => (Number.isSafeInteger(num) && Number(t.id) === num) || String(t._id) === String(rawId)) || null;
}

async function findContract(rawId) {
  const num = Number(rawId);
  const or = [];
  if (Number.isSafeInteger(num) && num > 0) or.push({ id: { $in: idVariants(num) } });
  if (mongoose.isValidObjectId(rawId)) or.push({ _id: new mongoose.Types.ObjectId(rawId) });
  if (!or.length) return null;
  return EmployeeContracts.findOne({ $or: or }).lean();
}

async function validateContractPayload(body, { existing = null } = {}) {
  const ct = await resolveContractType(body.contract_type_id ?? existing?.contract_type_id);
  assertValid(Boolean(ct), 'Vui lòng chọn loại hợp đồng hợp lệ.');
  const startDate = String(body.start_date ?? existing?.start_date ?? '').trim();
  const endDate = body.end_date !== undefined ? String(body.end_date || '').trim() : String(existing?.end_date || '').trim();
  const signedDate = body.signed_date !== undefined ? String(body.signed_date || '').trim() : String(existing?.signed_date || '').trim();
  assertValid(isValidDate(startDate), 'Ngày bắt đầu hợp đồng không hợp lệ.');
  if (endDate) {
    assertValid(isValidDate(endDate), 'Ngày kết thúc hợp đồng không hợp lệ.');
    assertValid(endDate >= startDate, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');
  }
  if (signedDate) {
    assertValid(isValidDate(signedDate), 'Ngày ký hợp đồng không hợp lệ.');
    assertValid(!endDate || signedDate <= endDate, 'Ngày ký không thể sau ngày kết thúc hợp đồng.');
  }
  for (const [field, label] of [['base_salary', 'Lương cơ bản'], ['allowance_amount', 'Phụ cấp']]) {
    if (body[field] !== undefined && body[field] !== '' && body[field] !== null) {
      assertValid(isValidNumber(body[field], { min: 0, max: 1_000_000_000_000 }), `${label} phải là số không âm hợp lệ.`);
    }
  }
  const status = String(body.status || existing?.status || 'active').trim();
  assertValid(['draft', 'active', 'expired', 'terminated', 'cancelled'].includes(status), 'Trạng thái hợp đồng không hợp lệ.');
  const contractNo = body.contract_no !== undefined ? String(body.contract_no || '').trim() : String(existing?.contract_no || '').trim();
  if (contractNo) {
    assertValid(contractNo.length <= 100, 'Số hợp đồng không được vượt quá 100 ký tự.');
    const dupFilter = { contract_no: contractNo };
    if (existing?._id) dupFilter._id = { $ne: existing._id };
    assertValid(!(await EmployeeContracts.findOne(dupFilter).lean()), 'Số hợp đồng đã tồn tại.', 409);
  }
  const note = body.note !== undefined ? String(body.note || '').trim() : String(existing?.note || '').trim();
  assertValid(note.length <= 2000, 'Ghi chú hợp đồng không được vượt quá 2.000 ký tự.');
  return {
    contract_type_id: Number(ct.id),
    contract_no: contractNo || null,
    start_date: startDate,
    end_date: endDate || null,
    signed_date: signedDate || null,
    base_salary: body.base_salary !== undefined ? Number(body.base_salary || 0) : Number(existing?.base_salary || 0),
    allowance_amount: body.allowance_amount !== undefined ? Number(body.allowance_amount || 0) : Number(existing?.allowance_amount || 0),
    status,
    note: note || null
  };
}

function isContractRenewable(contract, todayStr) {
  if (!contract || contract.renewed_to_contract_id) return false;
  if (contract.status === 'expired') return true;
  if (contract.status === 'active' && contract.end_date && todayStr >= String(contract.end_date).slice(0, 10)) return true;
  return false;
}

function isOfficialContractType(ct) {
  const hay = `${ct?.contract_type_code || ''} ${ct?.contract_type_name || ''}`.toLowerCase();
  return !/probation|thử việc|thu viec/.test(hay);
}

async function promoteEmployeeIfOfficialContract(employeeId, contract, ct, now) {
  if (!contract || contract.status !== 'active' || !isOfficialContractType(ct)) return;
  const emp = await employeeById(employeeId);
  if (!emp || emp.employment_status !== 'probation') return;
  await Employees.updateOne(
    { _id: emp._id },
    { $set: { employment_status: 'active', contract_status_id: 1, updated_at: now } }
  );
  await EmployeeStatusHistory.create({
    id: await nextId('employee_status_history'),
    employee_id: Number(emp.id),
    old_status: 'probation',
    new_status: 'active',
    effective_date: contract.start_date || vnNowParts(now).dateStr,
    reason: `Ký hợp đồng lao động chính thức (${contract.contract_no || '#' + contract.id})`
  });
}

router.get('/types', can('contract.view'), async (req, res, next) => {
  try {
    res.json({ items: await getHydratedContractTypes(true) });
  } catch (error) { next(error); }
});

router.get('/', can('contract.view'), async (req, res, next) => {
  try {
    const [rows, types] = await Promise.all([
      EmployeeContracts.find({}).sort({ id: -1 }).lean(),
      getHydratedContractTypes(false)
    ]);
    const emps = await enrichEmployees(await Employees.find({ id: { $in: rows.map(x => x.employee_id) } }).lean());
    const todayStr = vnNowParts().dateStr;
    const em = new Map(emps.map(x => [Number(x.id), x]));
    const tm = new Map(types.map(x => [Number(x.id), x]));
    res.json({
      items: rows.map(x => ({
        ...x,
        employee: em.get(Number(x.employee_id)),
        contract_type_name: tm.get(Number(x.contract_type_id))?.contract_type_name || '',
        can_renew: isContractRenewable(x, todayStr)
      }))
    });
  } catch (error) { next(error); }
});

router.post('/', can('contract.manage'), async (req, res, next) => {
  try {
    const employee = await employeeById(req.body.employee_id);
    assertValid(employee && Number.isSafeInteger(Number(employee.id)) && Number(employee.id) > 0, 'Không tìm thấy nhân viên.');
    const fields = await validateContractPayload(req.body);
    const id = await nextId('employee_contracts');
    const row = {
      id,
      company_id: 1,
      employee_id: Number(employee.id),
      ...fields,
      created_at: new Date(),
      updated_at: new Date()
    };
    await EmployeeContracts.create(row);
    const ct = await resolveContractType(row.contract_type_id);
    await promoteEmployeeIfOfficialContract(row.employee_id, row, ct, row.created_at);
    await audit(req, { module: 'contracts', action: 'create', recordType: 'contract', recordId: id, employeeId: row.employee_id, description: `Tạo hợp đồng ${row.contract_no || '#' + id}`, newValues: row });
    res.status(201).json({ id, item: row });
  } catch (error) { next(error); }
});

router.put('/:id', can('contract.manage'), async (req, res, next) => {
  try {
    const existing = await findContract(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Không tìm thấy hợp đồng.' });
    const fields = await validateContractPayload(req.body, { existing });
    const now = new Date();
    await EmployeeContracts.updateOne({ _id: existing._id }, { $set: { ...fields, updated_at: now } });
    const updated = await EmployeeContracts.findById(existing._id).lean();
    const ct = await resolveContractType(updated.contract_type_id);
    await promoteEmployeeIfOfficialContract(updated.employee_id, updated, ct, now);
    await audit(req, {
      module: 'contracts',
      action: 'update',
      recordType: 'contract',
      recordId: existing.id,
      employeeId: existing.employee_id,
      description: `Cập nhật hợp đồng ${fields.contract_no || '#' + existing.id}`,
      oldValues: { contract_type_id: existing.contract_type_id, contract_no: existing.contract_no, start_date: existing.start_date, end_date: existing.end_date, base_salary: existing.base_salary, allowance_amount: existing.allowance_amount, status: existing.status },
      newValues: fields
    });
    res.json({ ok: true, item: updated });
  } catch (error) { next(error); }
});

router.post('/:id/renew', can('contract.manage'), async (req, res, next) => {
  try {
    const existing = await findContract(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Không tìm thấy hợp đồng cần gia hạn.' });
    const todayStr = vnNowParts().dateStr;
    if (!isContractRenewable(existing, todayStr)) {
      return res.status(409).json({
        message: existing.renewed_to_contract_id
          ? 'Hợp đồng này đã được gia hạn trước đó.'
          : 'Chỉ được gia hạn khi hợp đồng đã hết hạn (hoặc đã tới ngày kết thúc).'
      });
    }
    const fields = await validateContractPayload(
      {
        ...req.body,
        contract_type_id: req.body.contract_type_id ?? existing.contract_type_id,
        base_salary: req.body.base_salary !== undefined ? req.body.base_salary : existing.base_salary,
        allowance_amount: req.body.allowance_amount !== undefined ? req.body.allowance_amount : existing.allowance_amount,
        status: req.body.status || 'active'
      },
      { existing: null }
    );
    const now = new Date();
    const newId = await nextId('employee_contracts');
    const renewedRow = {
      id: newId,
      company_id: existing.company_id || 1,
      employee_id: Number(existing.employee_id),
      ...fields,
      renewed_from_contract_id: existing.id,
      created_at: now,
      updated_at: now
    };
    await EmployeeContracts.create(renewedRow);
    const ct = await resolveContractType(renewedRow.contract_type_id);
    await promoteEmployeeIfOfficialContract(renewedRow.employee_id, renewedRow, ct, now);
    await EmployeeContracts.updateOne(
      { _id: existing._id },
      { $set: { status: 'expired', renewed_to_contract_id: newId, updated_at: now } }
    );
    if (false) {
      await EmployeeContracts.updateOne(
        { _id: existing._id },
        { $set: { status: 'expired', renewed_to_contract_id: newId, updated_at: now } }
      );
    }
    await audit(req, {
      module: 'contracts',
      action: 'renew',
      recordType: 'contract',
      recordId: newId,
      employeeId: renewedRow.employee_id,
      description: `Gia hạn hợp đồng #${existing.id} → ${renewedRow.contract_no || '#' + newId} (${renewedRow.start_date} → ${renewedRow.end_date || 'Không thời hạn'})`,
      oldValues: { previous_contract_id: existing.id, previous_end_date: existing.end_date, previous_status: existing.status },
      newValues: renewedRow
    });
    res.status(201).json({ ok: true, id: newId, item: renewedRow, message: 'Đã gia hạn hợp đồng thành công.' });
  } catch (error) { next(error); }
});

router.post('/:id/terminate', can('contract.manage'), async (req, res, next) => {
  try {
    const existing = await findContract(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Không tìm thấy hợp đồng.' });
    const reason = String(req.body.reason || '').trim();
    assertValid(reason.length >= 3 && reason.length <= 1000, 'Vui lòng nhập lý do chấm dứt hợp đồng (tối thiểu 3 ký tự).');
    const terminatedDate = String(req.body.terminated_date || new Date().toISOString().slice(0, 10)).trim();
    assertValid(isValidDate(terminatedDate), 'Ngày chấm dứt hợp đồng không hợp lệ.');
    if (existing.start_date) {
      assertValid(terminatedDate >= existing.start_date, 'Ngày chấm dứt không thể trước ngày bắt đầu hợp đồng.');
    }
    const now = new Date();
    const nextNote = [existing.note, `[Chấm dứt ${terminatedDate}]: ${reason}`].filter(Boolean).join('\n').slice(0, 2000);
    await EmployeeContracts.updateOne(
      { _id: existing._id },
      { $set: { status: 'terminated', end_date: terminatedDate, termination_reason: reason, terminated_at: now, note: nextNote, updated_at: now } }
    );
    const updated = await EmployeeContracts.findById(existing._id).lean();
    await audit(req, {
      module: 'contracts',
      action: 'terminate',
      recordType: 'contract',
      recordId: existing.id,
      employeeId: existing.employee_id,
      description: `Chấm dứt hợp đồng ${existing.contract_no || '#' + existing.id}: ${reason}`,
      oldValues: { status: existing.status, end_date: existing.end_date },
      newValues: { status: 'terminated', end_date: terminatedDate, reason }
    });
    res.json({ ok: true, item: updated, message: 'Đã chấm dứt hợp đồng.' });
  } catch (error) { next(error); }
});

router.delete('/:id', can('contract.manage'), async (req, res, next) => {
  try {
    const existing = await findContract(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Không tìm thấy hợp đồng.' });
    const files = await EmployeeContractFiles.find({ employee_contract_id: existing.id }).lean();
    for (const file of files) {
      await deleteStoredAsset(file).catch(() => {});
    }
    await EmployeeContractFiles.deleteMany({ employee_contract_id: existing.id });
    await EmployeeContracts.deleteOne({ _id: existing._id });
    await audit(req, {
      module: 'contracts',
      action: 'delete',
      recordType: 'contract',
      recordId: existing.id,
      employeeId: existing.employee_id,
      description: `Xóa hợp đồng ${existing.contract_no || '#' + existing.id}`,
      oldValues: existing
    });
    res.json({ ok: true, message: 'Đã xóa hợp đồng.' });
  } catch (error) { next(error); }
});

router.post('/:id/files', can('contract.upload'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Chưa chọn PDF hoặc ảnh hợp đồng.' });
    const contract = await EmployeeContracts.findOne({ id: Number(req.params.id) }).lean();
    if (!contract) return res.status(404).json({ message: 'Không tìm thấy hợp đồng.' });

    const id = await nextId('employee_contract_files');
    const originalBase = sanitizeAssetPart(path.parse(req.file.originalname).name, 'contract');
    const stored = await uploadBufferToStorage(req.file.buffer, {
      resourceType: 'image',
      deliveryType: 'authenticated',
      folder: `${env.cloudinaryFolder}/contracts/employee-${contract.employee_id}`,
      publicId: `contract-${contract.id}-${id}-${originalBase}-${Date.now()}`,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      context: `employee_id=${contract.employee_id}|contract_id=${contract.id}|file_id=${id}`,
      tags: ['th79-hrm', 'contract']
    });

    await EmployeeContractFiles.create({
      id,
      employee_contract_id: contract.id,
      original_name: req.file.originalname,
      file_path: null,
      mime_type: req.file.mimetype,
      file_size: req.file.size,
      ...stored.fields,
      uploaded_by: req.auth.user.id,
      created_at: new Date()
    });

    await audit(req, { module: 'contracts', action: 'upload', recordType: 'contract_file', recordId: id, employeeId: contract.employee_id, description: `Tải file hợp đồng: ${req.file.originalname}` });
    return res.status(201).json({ id, storageProvider: stored.provider, protected: true });
  } catch (error) { next(error); }
});

router.get('/files/:id', async (req, res, next) => {
  try {
    let file = null;
    if (mongoose.isValidObjectId(String(req.params.id))) {
      file = await EmployeeContractFiles.findById(req.params.id).lean();
    }
    if (!file) {
      const variants = idVariants(req.params.id);
      if (variants.length) {
        file = await EmployeeContractFiles.findOne({ id: { $in: variants } }).lean();
      }
    }
    if (!file) return res.status(404).json({ message: 'Không tìm thấy tệp hợp đồng.' });

    const contract = file.employee_contract_id !== undefined && file.employee_contract_id !== null
      ? await EmployeeContracts.findOne({ id: { $in: idVariants(file.employee_contract_id) } }).lean()
      : null;

    if (!canAccessContractFile(req.auth, contract)) {
      return res.status(403).json({ message: 'Bạn chỉ được xem tệp hợp đồng của chính mình.' });
    }

    if (file.storage_provider === 'gridfs' && file.gridfs_file_id) {
      return streamGridFsFile(res, {
        fileId: file.gridfs_file_id,
        mimeType: file.mime_type,
        originalName: file.original_name,
        attachment: String(req.query.download || '') === '1'
      });
    }

    if (file.storage_provider === 'cloudinary' && file.cloudinary_public_id) {
      const url = privateAssetUrl({
        publicId: file.cloudinary_public_id,
        format: file.cloudinary_format || path.extname(file.original_name || '').slice(1),
        resourceType: file.cloudinary_resource_type || 'image',
        deliveryType: file.cloudinary_delivery_type || 'authenticated'
      }, { attachment: String(req.query.download || '') === '1' });
      return res.redirect(302, url);
    }

    if (file.file_path) {
      const p = path.join(legacyDir, path.basename(file.file_path));
      if (fs.existsSync(p)) {
        res.type(file.mime_type || 'application/octet-stream');
        if (String(req.query.download || '') === '1') {
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.original_name || path.basename(p))}"`);
        }
        return res.sendFile(p);
      }
    }

    if (file.cloudinary_secure_url) return res.redirect(302, file.cloudinary_secure_url);
    return res.status(404).json({ message: 'File hợp đồng chưa được migrate lên Cloudinary hoặc file nguồn không còn tồn tại.' });
  } catch (error) { next(error); }
});

router.delete('/files/:id', can('contract.manage'), async (req, res, next) => {
  try {
    const file = await EmployeeContractFiles.findOne({ id: Number(req.params.id) }).lean();
    if (!file) return res.status(404).json({ message: 'Không tìm thấy file hợp đồng.' });

    if ((file.storage_provider === 'cloudinary' && file.cloudinary_public_id) || (file.storage_provider === 'gridfs' && file.gridfs_file_id)) {
      await deleteStoredAsset(file);
    } else if (file.file_path) {
      const p = path.join(legacyDir, path.basename(file.file_path));
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }

    await EmployeeContractFiles.deleteOne({ id: file.id });
    return res.json({ ok: true });
  } catch (error) { next(error); }
});

export default router;
