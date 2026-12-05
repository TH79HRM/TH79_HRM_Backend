import {
  Branches,
  Departments,
  Positions,
  ContractStatuses,
  DocumentTypes
} from '../models/raw.js';
import { mapByLegacyId } from '../utils/legacyId.js';
import { hydrateLegacyIds } from '../utils/legacySeedIdentity.js';

const DEFAULT_TTL_MS = 20_000;

const LOADERS = {
  branches: async () => hydrateLegacyIds('branches', await Branches.find({}).lean()),
  departments: async () => hydrateLegacyIds('departments', await Departments.find({}).lean()),
  positions: async () => hydrateLegacyIds('positions', await Positions.find({}).lean()),
  contract_statuses: async () => hydrateLegacyIds('contract_statuses', await ContractStatuses.find({}).lean()),
  document_types: async () => hydrateLegacyIds('document_types', await DocumentTypes.find({}).lean())
};

const entries = new Map();
const generations = new Map();

async function loadEntry(key) {
  const loader = LOADERS[key];
  if (!loader) throw new Error(`Unknown lookup cache key: ${key}`);

  const now = Date.now();
  const cached = entries.get(key);
  if (cached?.value && cached.expiresAt > now) {
    return cached.value;
  }
  if (cached?.pending) {
    return cached.pending;
  }

  const startGeneration = generations.get(key) || 0;
  const pending = loader()
    .then(rows => {
      const value = {
        rows,
        map: mapByLegacyId(rows)
      };
      if ((generations.get(key) || 0) === startGeneration) {
        entries.set(key, { value, expiresAt: Date.now() + DEFAULT_TTL_MS, pending: null });
      }
      return value;
    })
    .catch(err => {
      const current = entries.get(key);
      if (current?.pending === pending) entries.delete(key);
      throw err;
    });

  entries.set(key, {
    value: cached?.value || null,
    expiresAt: cached?.expiresAt || 0,
    pending
  });

  return pending;
}

/**
 * Return cached hydrated rows for a static lookup collection (20s TTL).
 */
export async function getLookupRows(key) {
  const entry = await loadEntry(key);
  return entry.rows;
}

/**
 * Return legacy-ID lookup maps for employee enrichment (20s TTL).
 */
export async function getLookupMaps() {
  const [branches, departments, positions, contractStatuses] = await Promise.all([
    loadEntry('branches'),
    loadEntry('departments'),
    loadEntry('positions'),
    loadEntry('contract_statuses')
  ]);
  return {
    branch: branches.map,
    department: departments.map,
    position: positions.map,
    status: contractStatuses.map
  };
}

/**
 * Invalidate cached lookup entries after mutations to organization/dictionary tables.
 */
export function invalidateLookupCache(keys = null) {
  const list = keys ? (Array.isArray(keys) ? keys : [keys]) : Object.keys(LOADERS);
  for (const key of list) {
    generations.set(key, (generations.get(key) || 0) + 1);
    entries.delete(key);
  }
}
