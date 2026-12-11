// Server-only Supabase REST helper. Never import this from browser code.
// Uses the server secret key via the apikey header only (supports sb_secret_*).
import { createHash } from 'crypto';
const BASE = () => String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = () => String(process.env.SUPABASE_SECRET_KEY || '');

export function isSupabaseConfigured() {
  return Boolean(BASE() && KEY());
}

export async function supabaseRequest(path, { method = 'GET', body, headers = '' } = {}) {
  if (!isSupabaseConfigured()) throw new Error('Supabase server environment variables are not configured');
  const response = await fetch(`${BASE()}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: KEY(),
      'Content-Type': 'application/json',
      ...(headers || {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!response.ok) {
    const reason = typeof data === 'object' && data ? (data.message || data.error || data.hint) : data;
    throw new Error(`Supabase request failed (${response.status}): ${String(reason || 'unknown error').slice(0, 300)}`);
  }
  return data;
}

export async function insertAudit({ actor = 'system', action, details = {}, at = new Date().toISOString() }) {
  if (!action) return;
  await supabaseRequest('audit_logs', {
    method: 'POST',
    body: [{ actor: String(actor).slice(0, 120), action: String(action).slice(0, 60), details, at }],
    headers: { Prefer: 'return=minimal' },
  });
}

export async function upsertPresence({ anonId, page, role, memberId = '', now = new Date().toISOString() }) {
  await supabaseRequest('presence?on_conflict=anon_id', {
    method: 'POST',
    body: [{ anon_id: anonId, page, role, member_id: memberId, last_seen: now }],
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
  });
}

export async function getPresenceSince(isoTime) {
  const q = new URLSearchParams({ select: 'anon_id,page,role,member_id,last_seen,first_seen', last_seen: `gte.${isoTime}`, order: 'last_seen.desc' });
  return await supabaseRequest(`presence?${q}`) || [];
}

export async function deleteStalePresence(isoTime) {
  const q = new URLSearchParams({ last_seen: `lt.${isoTime}`, select: 'anon_id' });
  const rows = await supabaseRequest(`presence?${q}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  return Array.isArray(rows) ? rows.length : 0;
}

export async function consumePresenceRateLimit({ scope, who, rules }) {
  try {
    const salt = process.env.SERVER_SESSION_SECRET || '';
    for (const rule of rules) {
      const hash = createHash('sha256').update(`${scope}|${who}|${salt}`).digest('hex');
      const bucketKey = `${scope}_${rule.windowSec}_${hash}`;
      const response = await supabaseRequest('rpc/consume_presence_rate_limit', {
        method: 'POST',
        body: { p_bucket_key: bucketKey, p_limit: rule.limit, p_window_seconds: rule.windowSec },
      });
      const result = Array.isArray(response) ? response[0] : response;
      if (result && result.allowed === false) {
        return { ok: false, retryAfterSec: Number(result.retry_after_seconds) || 1 };
      }
    }
    return { ok: true };
  } catch (e) {
    // Presence is non-critical telemetry. Fail open so an auxiliary limit
    // store can never prevent a real voter from using the portal.
    console.error('Supabase presence rate limit skipped:', e.message);
    return { ok: true, degraded: true };
  }
}

export async function listAudit({ limit = 100, action, before } = {}) {
  const q = new URLSearchParams({ select: '*', order: 'at.desc', limit: String(Math.min(1000, Math.max(1, limit))) });
  if (action) q.set('action', `eq.${action}`);
  if (before) q.set('at', `lt.${before}`);
  return await supabaseRequest(`audit_logs?${q}`) || [];
}

// Supabase/PostgREST returns up to a page at a time. Continue paging so the
// verification view counts every recorded ballot event, not just recent ones.
export async function listAllVoteAuditActors() {
  const actors = new Set();
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const q = new URLSearchParams({ select: 'actor', action: 'eq.VOTE_CAST', order: 'at.asc', limit: String(pageSize), offset: String(offset) });
    const rows = await supabaseRequest(`audit_logs?${q}`) || [];
    for (const row of rows) if (row.actor) actors.add(String(row.actor));
    if (rows.length < pageSize) break;
  }
  return actors;
}
