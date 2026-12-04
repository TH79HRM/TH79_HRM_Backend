import { rawModel } from '../models/raw.js';
import { recoveredLegacyId } from './legacySeedIdentity.js';

/**
 * Reserve `count` sequential numeric legacy IDs for a collection.
 *
 * Fast path: when `_counters` already has a counter document for `collectionName`,
 * perform a single atomic `findOneAndUpdate` ($inc) without scanning the target
 * collection.
 *
 * Cold-start path (first time a collection counter is created): seed `seq` from
 * the highest existing numeric `id` via `.findOne().sort({ id: -1 }).select({ id: 1 })`,
 * falling back to legacy identity recovery only if no persisted numeric `id` exists.
 */
export async function nextIds(collectionName, count = 1) {
  const n = Math.max(1, Math.floor(Number(count) || 1));
  const Counter = rawModel('_counters');

  // Fast path: counter already initialized -> single atomic increment
  const fast = await Counter.findOneAndUpdate(
    { collection: collectionName },
    { $inc: { seq: n } },
    { new: true }
  ).lean();

  if (fast && Number.isFinite(Number(fast.seq))) {
    const end = Number(fast.seq);
    const start = end - n + 1;
    return Array.from({ length: n }, (_, idx) => start + idx);
  }

  // First creation path: determine max existing id without full-collection scan
  const Collection = rawModel(collectionName);
  const topNumeric = await Collection.findOne({ id: { $type: 'number' } })
    .sort({ id: -1 })
    .select({ id: 1 })
    .lean();
  let maxUsed = Number.isFinite(Number(topNumeric?.id)) ? Number(topNumeric.id) : 0;

  if (maxUsed === 0) {
    const topAny = await Collection.findOne({ id: { $ne: null } })
      .sort({ id: -1 })
      .select({ id: 1 })
      .lean();
    if (Number.isFinite(Number(topAny?.id))) {
      maxUsed = Number(topAny.id);
    }
  }

  // Only inspect legacy seed identities when no persisted numeric `id` exists yet
  if (maxUsed === 0) {
    const sample = await Collection.find(
      {},
      {
        id: 1,
        employee_code: 1,
        branch_code: 1,
        department_code: 1,
        position_code: 1,
        status_code: 1,
        type_code: 1
      }
    )
      .limit(500)
      .lean();
    for (const row of sample) {
      const recovered = recoveredLegacyId(collectionName, row);
      for (const value of [row?.id, recovered]) {
        const num = Number(value);
        if (Number.isFinite(num) && num > maxUsed) maxUsed = num;
      }
    }
  }

  await Counter.updateOne(
    { collection: collectionName },
    {
      $setOnInsert: { collection: collectionName },
      $max: { seq: maxUsed }
    },
    { upsert: true }
  );

  const updated = await Counter.findOneAndUpdate(
    { collection: collectionName },
    { $inc: { seq: n } },
    { new: true }
  ).lean();

  const end = Number(updated.seq);
  const start = end - n + 1;
  return Array.from({ length: n }, (_, idx) => start + idx);
}

/**
 * Return the next numeric legacy ID for a collection.
 */
export async function nextId(collectionName) {
  const [id] = await nextIds(collectionName, 1);
  return id;
}
