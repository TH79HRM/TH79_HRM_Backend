import mongoose from 'mongoose';
import { env } from './env.js';

const REQUIRED_INDEXES = [
  { collection: 'payroll_items', key: { payroll_period_id: 1, employee_id: 1 } },
  { collection: 'attendance_records', key: { employee_id: 1, work_date: 1 } },
  { collection: 'leave_requests', key: { employee_id: 1, start_date: 1 } },
  { collection: 'audit_logs', key: { module: 1, created_at: -1 } },
  { collection: '_counters', key: { collection: 1 } }
];

/**
 * Ensure critical operational indexes exist without blocking or failing server startup.
 */
export async function ensureIndexes() {
  const db = mongoose.connection?.db;
  if (!db) return;

  await Promise.allSettled(
    REQUIRED_INDEXES.map(async ({ collection, key }) => {
      try {
        await db.collection(collection).createIndex(key, { background: true });
      } catch (error) {
        console.warn(`[db] Index ensure skipped on ${collection}:`, error.message);
      }
    })
  );
}

export async function connectDb() {
  // IMPORTANT for the MySQL -> MongoDB migration:
  // most collections use a flexible raw schema. strictQuery=true strips
  // filters such as employee_id, branch_id and the legacy numeric id because
  // those fields are not declared on the minimal schema. That caused queries
  // like EmployeeDocuments.find({ employee_id: 1 }) to return ALL documents.
  mongoose.set('strictQuery', false);

  await mongoose.connect(env.mongoUri);
  console.log(`MongoDB connected: ${mongoose.connection.name}`);

  // Non-blocking background index check so startup latency is unaffected.
  ensureIndexes().catch(err => console.warn('[db] ensureIndexes warning:', err.message));
}
