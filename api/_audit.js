// Shared append-only audit writer. Supabase is the production audit store;
// Firestore fallback is retained only for local tests/rollout before env setup.
// Audit failures never block the underlying election/admin operation.
import { isSupabaseConfigured, insertAudit } from './_supabase.js';

export async function writeAudit({ db, getDb, actor = 'system', action, details = {} }) {
  if (!action) return;
  const row = {
    actor: String(actor).slice(0, 120),
    action: String(action).slice(0, 60),
    details,
    at: new Date().toISOString(),
  };
  try {
    if (isSupabaseConfigured()) {
      await insertAudit(row);
      return;
    }
    // Compatibility fallback for test harnesses and older local deployments.
    const database = db || (getDb ? getDb() : null);
    if (database) await database.collection('auditLogs').add(row);
  } catch (e) {
    console.error('writeAudit skipped (never blocks main flow):', e.message);
  }
}
