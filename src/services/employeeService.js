import mongoose from 'mongoose';
import { Employees } from '../models/raw.js';
import { getByLegacyId, idVariants } from '../utils/legacyId.js';
import { hydrateLegacyId, legacyIdentityById } from '../utils/legacySeedIdentity.js';
import { getLookupMaps } from './lookupCache.js';

/**
 * Resolve lookup names for migrated employees.
 * V7 also recovers legacy numeric IDs in memory from stable business keys
 * (employee_code, branch_code, position_code, ...). This keeps the UI usable
 * even before an optional database backfill is applied.
 */
export async function enrichEmployees(rows = []) {
  if (!rows.length) return [];

  const maps = await getLookupMaps();

  return rows.map(raw => {
    const row = hydrateLegacyId('employees', raw);
    return {
      ...row,
      branch_name: getByLegacyId(maps.branch, row.branch_id)?.branch_name || null,
      department_name: getByLegacyId(maps.department, row.department_id)?.department_name || null,
      position_name: getByLegacyId(maps.position, row.position_id)?.position_name || null,
      contract_status_name: getByLegacyId(maps.status, row.contract_status_id)?.status_name || null
    };
  });
}

export async function employeeById(id) {
  if (id === null || id === undefined || id === '' || id === 'undefined' || id === 'null') return null;

  let row = null;
  const variants = idVariants(id);
  if (variants.length) {
    row = await Employees.findOne({
      id: { $in: variants },
      $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }]
    }).lean();
  }

  // Some early MongoDB conversions lost the legacy numeric `id` field.
  // If the URL contains Mongo _id, still allow the record to be opened.
  if (!row && mongoose.isValidObjectId(String(id))) {
    row = await Employees.findOne({
      _id: new mongoose.Types.ObjectId(String(id)),
      $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }]
    }).lean();
  }

  // If the URL contains the old numeric MySQL ID but Mongo lost `id`, recover
  // the stable employee_code from our non-sensitive legacy identity catalog.
  if (!row && /^\d+$/.test(String(id))) {
    const identity = legacyIdentityById('employees', Number(id));
    if (identity?.employee_code) {
      row = await Employees.findOne({
        employee_code: identity.employee_code,
        $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }]
      }).lean();
    }
  }

  if (!row) return null;
  return (await enrichEmployees([row]))[0];
}

export async function employeesByIds(ids = [], { includeDeleted = false } = {}) {
  const numIds = [...new Set(ids.map(Number).filter(Number.isFinite))];
  if (!numIds.length) return [];

  const variants = numIds.flatMap(idVariants);
  const legacyCodes = [
    ...new Set(
      numIds
        .map(id => legacyIdentityById('employees', id)?.employee_code)
        .filter(Boolean)
    )
  ];

  const matchOr = [{ id: { $in: variants } }];
  if (legacyCodes.length) {
    matchOr.push({ employee_code: { $in: legacyCodes } });
  }
  const query = includeDeleted
    ? { $or: matchOr }
    : { $and: [{ $or: matchOr }, { $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] }] };

  const rows = await Employees.find(query).lean();
  const enriched = await enrichEmployees(rows);
  const foundIds = new Set(enriched.map(e => Number(e.id)).filter(Number.isFinite));

  // Safety fallback if any migrated doc has neither `id` nor a cataloged `employee_code` match
  if (numIds.some(id => !foundIds.has(id))) {
    const allQuery = includeDeleted ? {} : { $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] };
    const allRows = await Employees.find(allQuery).lean();
    const allEnriched = await enrichEmployees(allRows);
    const map = new Map();
    for (const emp of [...enriched, ...allEnriched]) {
      const k = Number(emp.id);
      if (Number.isFinite(k) && !map.has(k)) map.set(k, emp);
    }
    return numIds.map(id => map.get(id)).filter(Boolean);
  }

  return enriched;
}
