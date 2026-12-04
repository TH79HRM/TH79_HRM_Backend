import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { EmployeeContracts, EmployeeContractFiles, ContractTypes, Employees } from '../models/raw.js';
import { can } from '../middleware/auth.js';
import { nextId } from '../utils/id.js';
import { idVariants } from '../utils/legacyId.js';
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

router.get('/types', can('contract.view'), async (req, res) => res.json({ items: await ContractTypes.find({ status: 'active' }).sort({ id: 1 }).lean() }));

router.get('/', can('contract.view'), async (req, res) => {
  const rows = await EmployeeContracts.find({}).sort({ id: -1 }).lean();
  const emps = await enrichEmployees(await Employees.find({ id: { $in: rows.map(x => x.employee_id) } }).lean());
  const types = await ContractTypes.find({}).lean();
  const em = new Map(emps.map(x => [Number(x.id), x]));
  const tm = new Map(types.map(x => [Number(x.id), x]));
  res.json({ items: rows.map(x => ({ ...x, employee: em.get(Number(x.employee_id)), contract_type_name: tm.get(Number(x.contract_type_id))?.contract_type_name })) });
});

router.post('/', can('contract.manage'), async (req, res) => {
  const employee = await employeeById(req.body.employee_id);
  assertValid(employee && Number.isSafeInteger(Number(employee.id)) && Number(employee.id) > 0, 'Không tìm thấy nhân viên.');
  const employeeId = Number(employee.id);
  const contractTypeId = Number(req.body.contract_type_id);
  assertValid(Number.isSafeInteger(contractTypeId) && contractTypeId > 0, 'Vui lòng chọn loại hợp đồng hợp lệ.');
  assertValid(await ContractTypes.findOne({ id: { $in: idVariants(contractTypeId) }, status: 'active' }).lean(), 'Loại hợp đồng không hợp lệ.');
  assertValid(isValidDate(req.body.start_date), 'Ngày bắt đầu hợp đồng không hợp lệ.');
  if (req.body.end_date) {
    assertValid(isValidDate(req.body.end_date), 'Ngày kết thúc hợp đồng không hợp lệ.');
    assertValid(req.body.end_date >= req.body.start_date, 'Ngày kết thúc phải sau hoặc bằng ngày bắt đầu.');
  }
  if (req.body.signed_date) {
    assertValid(isValidDate(req.body.signed_date), 'Ngày ký hợp đồng không hợp lệ.');
    assertValid(!req.body.end_date || req.body.signed_date <= req.body.end_date, 'Ngày ký không thể sau ngày kết thúc hợp đồng.');
  }
  for (const [field, label] of [['base_salary', 'Lương cơ bản'], ['allowance_amount', 'Phụ cấp']]) {
    if (req.body[field] !== undefined && req.body[field] !== '') {
      assertValid(isValidNumber(req.body[field], { min: 0, max: 1_000_000_000_000 }), `${label} phải là số không âm hợp lệ.`);
    }
  }
  assertValid(['draft', 'active', 'expired', 'terminated', 'cancelled'].includes(req.body.status || 'active'), 'Trạng thái hợp đồng không hợp lệ.');
  const contractNo = String(req.body.contract_no || '').trim();
  if (contractNo) {
    assertValid(contractNo.length <= 100, 'Số hợp đồng không được vượt quá 100 ký tự.');
    assertValid(!(await EmployeeContracts.findOne({ contract_no: contractNo }).lean()), 'Số hợp đồng đã tồn tại.', 409);
  }
  if (req.body.note !== undefined) assertValid(typeof req.body.note === 'string' && req.body.note.length <= 2000, 'Ghi chú hợp đồng không được vượt quá 2.000 ký tự.');

  const id = await nextId('employee_contracts');
  const row = {
    id,
    company_id: 1,
    employee_id: Number(req.body.employee_id),
    contract_type_id: Number(req.body.contract_type_id),
    contract_no: contractNo || null,
    start_date: req.body.start_date || null,
    end_date: req.body.end_date || null,
    signed_date: req.body.signed_date || null,
    base_salary: Number(req.body.base_salary || 0),
    allowance_amount: Number(req.body.allowance_amount || 0),
    status: req.body.status || 'active',
    note: req.body.note || null,
    created_at: new Date(),
    updated_at: new Date()
  };
  await EmployeeContracts.create(row);
  await audit(req, { module: 'contracts', action: 'create', recordType: 'contract', recordId: id, employeeId: row.employee_id, description: 'Tạo hợp đồng nhân viên', newValues: row });
  res.status(201).json({ id });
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

    await audit(req, { module: 'contracts', action: 'upload', recordType: 'contract_file', recordId: id, employeeId: contract.employee_id, description: `Tải file hợp đồng (${stored.provider === 'cloudinary' ? 'Cloudinary' : 'MongoDB'}): ${req.file.originalname}` });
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
