import { withApiSafety } from './_http.js';
// SMCOAA Vote — server-side: key check + one-vote enforcement + one choice per position + multi-position atomic increment.
import { getAdminDb } from './_admin.js';
import { writeAudit } from './_audit.js';
import { FieldValue } from 'firebase-admin/firestore';
import { getElectionStatus } from './_election.js';
import { positionKey, positionLabel } from './_positions.js';
import { verifyToken } from './_session.js';
import { isEligibleMember, normaliseSn, memberDocId } from '../src/utils/memberHelpers.js';

// Far more choices than any real ballot has positions; stops one request from
// asking the database for thousands of candidates.
const MAX_BALLOT_CHOICES = 100;
const isCandidateId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 200
  && !id.includes('/') && id !== '.' && id !== '..' && !/^__.*__$/.test(id);
const refuseBallot = (res, code, message) => res.status(400).json({ success: false, code, message });

async function handler(req, res) {
  // Ballot submissions and their state must never be replayed from an HTTP cache.
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ success: false, message: 'Method not allowed' });
  }

  const authorization = req.headers.authorization || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const session = verifyToken(token, process.env.SERVER_SESSION_SECRET || '');
  const sn = session?.role === 'voter' ? normaliseSn(session.sn) : null;
  const { candidateId, candidateIds } = req.body || {};

  // Support both multi-position array of candidateIds or single candidateId
  let voteIds = [];
  if (Array.isArray(candidateIds) && candidateIds.length > 0) {
    voteIds = candidateIds.filter(Boolean);
  } else if (candidateId) {
    voteIds = [candidateId];
  }

  if (sn === null) {
    return res.status(401).json({ success: false, message: 'Your voter session expired. Please sign in again.' });
  }
  if (voteIds.length === 0) {
    return res.status(400).json({ success: false, message: 'Choose at least one candidate.' });
  }

  const db = getAdminDb();

  // The PORTAL's clock decides — not the phone's. No vote is accepted unless
  // the election is live right now on the server (see api/_election.js), so
  // changing a phone's time cannot open voting early or keep it open late.
  const election = await getElectionStatus(db);
  if (election.phase !== 'live') {
    const message = election.phase === 'ended'
      ? 'The election has ended. Voting is closed.'
      : election.phase === 'upcoming'
        ? 'Voting has not started yet.'
        : 'Voting is not open right now.';
    return res.status(403).json({ success: false, code: 'ELECTION_NOT_LIVE', phase: election.phase, message });
  }

  const docId = memberDocId(sn);
  const sRef = db.doc(`members/${docId}`);

  const studentSnap = await sRef.get();
  if (!studentSnap.exists) {
    return res.status(404).json({ success: false, message: 'Member record not found.' });
  }
  const member = studentSnap.data();
  if (Number(member.sn) !== sn || !isEligibleMember(member)) {
    return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This S/N is not active. Please contact the Election Officer.' });
  }
  if (member.hasVoted) {
    return res.status(409).json({ success: false, message: 'You have already voted.' });
  }

  // ONE VOTE PER POSITION — decided here on the portal, not on the phone.
  // A ballot may hold each candidate once and only one candidate per position
  // (see api/_positions.js for what counts as the same position). The voting
  // page already works this way; this makes it the rule for every request,
  // whatever sent it. A refused ballot records nothing, so the voter can still
  // vote properly afterwards.
  const again = ' Please refresh the page and choose again.';
  if (voteIds.length > MAX_BALLOT_CHOICES || !voteIds.every(isCandidateId)) {
    return refuseBallot(res, 'INVALID_BALLOT', 'Your ballot could not be read.' + again);
  }
  if (new Set(voteIds).size !== voteIds.length) {
    return refuseBallot(res, 'ONE_VOTE_PER_POSITION', 'You can vote for a candidate only once.' + again);
  }
  const chosen = await Promise.all(voteIds.map((cid) => db.doc(`candidates/${cid}`).get()));
  if (chosen.some((snap) => !snap.exists)) {
    return refuseBallot(res, 'CANDIDATE_NOT_FOUND', 'One of the candidates you chose is no longer on the ballot.' + again);
  }
  const positionsTaken = new Set();
  for (const snap of chosen) {
    const position = (snap.data() || {}).position;
    const key = positionKey(position);
    if (positionsTaken.has(key)) {
      const label = positionLabel(position);
      return refuseBallot(res, 'ONE_VOTE_PER_POSITION',
        `You can vote for only one candidate ${label ? 'for ' + label : 'in each position'}.` + again);
    }
    positionsTaken.add(key);
  }

  try {
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(sRef);
      if (!fresh.exists || !isEligibleMember(fresh.data() || {})) {
        throw new Error('VOTER_NOT_ACTIVE');
      }
      if (fresh.data().hasVoted) {
        throw new Error('ALREADY_VOTED');
      }

      // Atomically increment votes for each chosen position candidate
      for (const cid of voteIds) {
        const cRef = db.doc(`candidates/${cid}`);
        tx.update(cRef, { votes: FieldValue.increment(1) });
      }

      // Mark student as voted
      tx.update(sRef, {
        hasVoted: true,
        votedCandidateIds: voteIds,
        votedAt: new Date().toISOString()
      });
    });
  } catch (e) {
    if (e.message === 'ALREADY_VOTED') {
      return res.status(409).json({ success: false, message: 'You have already voted.' });
    }
    if (e.message === 'VOTER_NOT_ACTIVE') {
      return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This S/N is not active. Please contact the Election Officer.' });
    }
    throw e;
  }

  await writeAudit({ db, actor: String(sn), action: 'VOTE_CAST', details: { positions: voteIds.length, sn } });
  return res.status(200).json({ success: true, message: 'Votes recorded successfully!' });
}

export default withApiSafety(handler, 'api/vote');
