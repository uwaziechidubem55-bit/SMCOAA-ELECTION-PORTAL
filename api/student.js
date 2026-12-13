import { createHmac } from 'node:crypto';
import { withApiSafety } from './_http.js';
// SMCOAA voter API — Firestore-backed voter login, presence and election status.
import { getAdminDb } from './_admin.js';
import { writeAudit } from './_audit.js';
import { clientIp, consumeRateLimit, waitText } from './_ratelimit.js';
import { getElectionStatus } from './_election.js';
import { consumePresenceRateLimit, isSupabaseConfigured, upsertPresence } from './_supabase.js';
import { signToken, verifyToken } from './_session.js';
import { isEligibleMember, parseLogin, normalisePhone, publicMember } from '../src/utils/memberHelpers.js';

const VOTER_LOGIN_PER_PHONE_LIMITS = [{ limit: 5, windowSec: 15 * 60 }];
const VOTER_LOGIN_PER_IP_LIMITS = [{ limit: 50, windowSec: 15 * 60 }];

async function login(req, res) {
  const credentials = parseLogin(req.body?.phoneNumber);
  const db = getAdminDb();
  const ip = clientIp(req);
  const phoneHash = credentials ? createHmac('sha256', process.env.SERVER_SESSION_SECRET || 'unconfigured').update(credentials.phone).digest('hex') : 'invalid';
  const [ipGate, phoneGate] = await Promise.all([
    consumeRateLimit(db, { scope: 'voter-login-ip', who: ip, rules: VOTER_LOGIN_PER_IP_LIMITS }),
    consumeRateLimit(db, { scope: 'voter-login-phone', who: `${ip}|${phoneHash}`, rules: VOTER_LOGIN_PER_PHONE_LIMITS }),
  ]);
  const gate = !ipGate.ok ? ipGate : phoneGate;
  if (!gate.ok) return res.status(429).json({ success: false, message: `Too many attempts. Please wait ${waitText(gate.retryAfterSec)} and try again.` });
  if (!credentials) {
    await writeAudit({ db, actor: 'voter-login', action: 'VOTER_LOGIN_FAILED', details: { reason: 'invalid_format' } });
    return res.status(400).json({ success: false, message: 'Enter the phone number registered on the voter roll.' });
  }

  const [primaryMatches, supplementMatches] = await Promise.all([
    db.collection('members').where('phoneNumber', '==', credentials.phone).get(),
    db.collection('members').where('supplementLoginPhone', '==', credentials.phone).get(),
  ]);
  const matchedDocs = new Map();
  [...primaryMatches.docs, ...supplementMatches.docs].forEach(doc => matchedDocs.set(doc.id, doc));
  const matches = [...matchedDocs.values()];
  // A phone number must resolve to exactly one member across both the original
  // register and the separate supplemental access list. Shared phones fail closed.
  if (matches.length !== 1) {
    await writeAudit({ db, actor: `phone:${phoneHash.slice(0, 16)}`, action: 'VOTER_LOGIN_FAILED', details: { reason: matches.length > 1 ? 'ambiguous_phone' : 'not_found' } });
    return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This phone number is not active for voting. Please contact the Election Officer.' });
  }
  const record = matches[0];
  const member = record.data() || {};
  if (!isEligibleMember(member) || (normalisePhone(member.phoneNumber) !== credentials.phone && normalisePhone(member.supplementLoginPhone) !== credentials.phone)) {
    await writeAudit({ db, actor: record.id, action: 'VOTER_LOGIN_FAILED', details: { reason: 'inactive' } });
    return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This phone number is not active for voting. Please contact the Election Officer.' });
  }

  const sessionSecret = process.env.SERVER_SESSION_SECRET || '';
  if (sessionSecret.length < 32) return res.status(500).json({ success: false, message: 'Voter access is temporarily unavailable. Please contact the Election Officer.' });
  const now = Math.floor(Date.now() / 1000);
  const accessToken = signToken({ role: 'voter', memberId: record.id, iat: now, exp: now + 8 * 60 * 60 }, sessionSecret);
  await writeAudit({ db, actor: record.id, action: 'VOTER_LOGIN', details: { sn: Number(member.sn) || null } });
  return res.status(200).json({ success: true, member: publicMember(member, accessToken) });
}

async function verifyVoterSession(req, res) {
  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const session = verifyToken(token, process.env.SERVER_SESSION_SECRET || '');
  const memberId = typeof session?.memberId === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(session.memberId) ? session.memberId : '';
  if (session?.role !== 'voter' || !memberId) return res.status(401).json({ success: false, message: 'Your voter session expired. Please sign in again.' });
  const snap = await getAdminDb().doc(`members/${memberId}`).get();
  const member = snap.exists ? (snap.data() || {}) : null;
  if (!member || !isEligibleMember(member)) return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This phone number is not active for voting. Please contact the Election Officer.' });
  return res.status(200).json({ success: true, member: publicMember(member, token) });
}

// Public ballot data is intentionally limited to candidate display fields and
// voter-facing election settings. Firestore access is server-side (Admin SDK),
// so deny-all Firestore rules remain enabled; member records are never returned.
async function publicBallotData(req, res) {
  const ip = clientIp(req);
  const gate = await consumeRateLimit(getAdminDb(), {
    scope: 'public-ballot-data', who: ip, rules: [{ limit: 120, windowSec: 60 }],
  });
  if (!gate.ok) return res.status(429).json({ success: false, message: 'Too many data requests. Please try again shortly.' });

  const db = getAdminDb();
  const [candidateSnap, mainSnap, electionSnap] = await Promise.all([
    db.collection('candidates').get(),
    db.doc('settings/main').get(),
    db.doc('settings/election').get(),
  ]);
  const candidates = candidateSnap.docs.map((d) => {
    const data = d.data();
    return { id: d.id, name: data.name || '', position: data.position || '', photoURL: data.photoURL || '', votes: Number(data.votes) || 0, steppedDown: Boolean(data.steppedDown) };
  });
  const raw = { ...(electionSnap.exists ? electionSnap.data() : {}), ...(mainSnap.exists ? mainSnap.data() : {}) };
  const settings = {};
  for (const key of ['activeMode', 'endDate', 'endTime', 'isActive', 'startDate', 'startTime', 'year']) {
    if (raw[key] !== undefined) settings[key] = raw[key];
  }
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  return res.status(200).json({ success: true, candidates, settings });
}


// ---- Super Admin live monitoring: who is on which page (no login needed) ----
// Called by PresenceContext on every page change + every 45s per visitor.
// Online = seen in the last 2 minutes (counted in admin.js superStats).
async function presence(req, res) {
  const { anonId, page, role, memberId } = req.body || {};
  const safeId = String(anonId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!safeId || !page) {
    return res.status(400).json({ success: false, message: 'anonId and page are required' });
  }
  // Bound unauthenticated heartbeat writes while allowing normal 45-second clients.
  const ip = clientIp(req);
  const presenceLimiter = isSupabaseConfigured()
    ? consumePresenceRateLimit
    : (options) => consumeRateLimit(getAdminDb(), options);
  const [ipGate, clientGate] = await Promise.all([
    presenceLimiter({ scope: 'presence-ip', who: ip, rules: [{ limit: 120, windowSec: 60 }] }),
    presenceLimiter({ scope: 'presence-client', who: `${ip}|${safeId}`, rules: [{ limit: 5, windowSec: 60 }] }),
  ]);
  const gate = !ipGate.ok ? ipGate : clientGate;
  if (!gate.ok) return res.status(429).json({ success: false, message: 'Presence updates are temporarily limited.' });
  const now = new Date().toISOString();
  const requestedRole = String(role || 'visitor');
  let safeRole = ['admin', 'staff', 'voter', 'visitor'].includes(requestedRole) ? requestedRole : 'visitor';
  let safeMemberId = '';
  if (safeRole === 'voter') {
    const authorization = req.headers.authorization || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const session = verifyToken(token, process.env.SERVER_SESSION_SECRET || '');
    const sessionMemberId = session?.role === 'voter' && typeof session.memberId === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(session.memberId) ? session.memberId : '';
    if (!sessionMemberId) safeRole = 'visitor';
    else safeMemberId = sessionMemberId;
  }
  if (isSupabaseConfigured()) {
    await upsertPresence({
      anonId: safeId,
      page: String(page).slice(0, 60),
      role: safeRole,
      memberId: safeMemberId,
      now,
    });
  } else {
    const ref = getAdminDb().doc(`presence/${safeId}`);
    const existing = await ref.get();
    await ref.set({
      page: String(page).slice(0, 60),
      role: safeRole,
      memberId: safeMemberId,
      lastSeen: now,
      firstSeen: existing.exists && existing.data().firstSeen ? existing.data().firstSeen : now,
    }, { merge: true });
  }
  return res.status(200).json({ success: true });
}

// ---- Election clock (public): is the election coming, live or ended? ----
// Decided with THIS server's clock, never the phone's. The student page only
// displays the answer (countdown / ballot / "has ended"). See api/_election.js.
async function electionStatus(req, res) {
  try {
    const status = await getElectionStatus(getAdminDb(), { maxAgeMs: 8000 });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, ...status });
  } catch (e) {
    console.error('electionStatus failed:', e.message);
    return res.status(503).json({ success: false, message: 'Could not read the election status right now.' });
  }
}


async function handler(req, res) {
  // This endpoint serves identity-sensitive login responses and live election state.
  // Never allow an intermediary or browser cache to retain those responses.
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }
  const { action } = req.query; // set by vercel.json rewrites
  switch (action) {
    case 'login': return login(req, res);
    case 'verifyVoterSession': return verifyVoterSession(req, res);
    case 'publicBallotData': return publicBallotData(req, res);
    case 'presence': return presence(req, res);
    case 'electionStatus': return electionStatus(req, res);
    default:
      return res.status(400).json({ success: false, message: 'Unknown action: ' + action });
  }
}

export default withApiSafety(handler, 'api/student');
