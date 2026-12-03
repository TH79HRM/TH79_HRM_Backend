import { Router } from 'express';
import { can } from '../middleware/auth.js';
import { analyticsSnapshot, anomalyList } from '../services/analyticsService.js';
import { Employees, EmployeeDocuments, EmployeeContracts } from '../models/raw.js';
import { enrichEmployees } from '../services/employeeService.js';
import { getLookupRows } from '../services/lookupCache.js';
import { getByLegacyId, mapByLegacyId } from '../utils/legacyId.js';

const router = Router();
router.get('/', can('report.view'), async (req, res) => res.json(await analyticsSnapshot()));
router.get('/anomalies', can('report.view'), async (req, res) => res.json({ items: await anomalyList() }));
router.get('/reports', can('report.view'), async (req, res) => {
  const [rawEmployees, documents, contracts, allBranches, allPositions, allDocumentTypes] = await Promise.all([
    Employees.find({ deleted_at: null }).lean(),
    EmployeeDocuments.find({}).lean(),
    EmployeeContracts.find({}).lean(),
    getLookupRows('branches'),
    getLookupRows('positions'),
    getLookupRows('document_types')
  ]);
  const branches = allBranches.filter(b => b.status === 'active');
  const positions = allPositions.filter(p => p.status === 'active');
  const documentTypes = allDocumentTypes.filter(d => d.status === 'active');
  const employees = await enrichEmployees(rawEmployees);

  const branchMap = mapByLegacyId(branches);
  const branchGroups = new Map();
  for (const e of employees) {
    const matched = getByLegacyId(branchMap, e.branch_id);
    const branchName = matched?.branch_name || 'Chưa phân chi nhánh';
    if (!branchGroups.has(branchName)) {
      branchGroups.set(branchName, { branch: branchName, count: 0, probation: 0 });
    }
    const entry = branchGroups.get(branchName);
    entry.count += 1;
    if (e.employment_status === 'probation') entry.probation += 1;
  }
  const byBranch = [...branchGroups.values()].sort((a, b) => b.count - a.count);

  const positionMap = mapByLegacyId(positions);
  const positionCounts = new Map();
  for (const e of employees) {
    const matched = getByLegacyId(positionMap, e.position_id);
    if (!matched?.position_name) continue;
    positionCounts.set(matched.position_name, (positionCounts.get(matched.position_name) || 0) + 1);
  }
  const byPosition = [...positionCounts.entries()]
    .map(([position, count]) => ({ position, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const required = documentTypes.filter(x => Boolean(Number(x.is_required)) || x.is_required === true);
  const docByEmployee = new Map();
  for (const d of documents) {
    const k = Number(d.employee_id);
    if (!docByEmployee.has(k)) docByEmployee.set(k, new Map());
    docByEmployee.get(k).set(Number(d.document_type_id), d);
  }
  const missing = employees.map(e => {
    const rows = docByEmployee.get(Number(e.id)) || new Map();
    const absent = required.filter(t => {
      const d = rows.get(Number(t.id));
      return !d || ['missing', 'expired'].includes(String(d.document_status || 'missing'));
    });
    return { id: e.id, _id: e._id?.toString?.() || e._id, employee_code: e.employee_code, full_name: e.full_name, missing_count: absent.length, total_required: required.length, missing_names: absent.map(x => x.document_name) };
  }).filter(x => x.missing_count > 0).sort((a, b) => b.missing_count - a.missing_count || String(a.full_name).localeCompare(String(b.full_name), 'vi'));

  res.json({ summary: { employees: employees.length, documents: documents.length, contracts: contracts.length, branches: branches.length }, byBranch, byPosition, missing });
});
export default router;
