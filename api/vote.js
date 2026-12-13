import { withApiSafety } from './_http.js';
// SMCOAA Vote — server-side: key check + one-vote enforcement + one choice per position + multi-position atomic increment.
import { getAdminDb } from './_admin.js';
import { writeAudit } from './_audit.js';
import { FieldValue } from 'firebase-admin/firestore';
import { getElectionStatus } from './_election.js';
import { positionKey, positionLabel } from './_positions.js';
import { verifyToken } from './_session.js';
import { isEligibleMember } from '../src/utils/memberHelpers.js';
import { SUPPLEMENT_GROUP_ID } from './_supplemental.js';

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
  const memberId = session?.role === 'voter' && typeof session.memberId === 'string' && /^[a-zA-Z0-9_-]{1,150}$/.test(session.memberId) ? session.memberId : ''; 
  const { candidateId, candidateIds } = req.body || {};

  // Support both multi-position array of candidateIds or single candidateId
  let voteIds = [];
  if (Array.isArray(candidateIds) && candidateIds.length > 0) {
    voteIds = candidateIds.filter(Boolean);
  } else if (candidateId) {
    voteIds = [candidateId];
  }

  if (!memberId) {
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

  const sRef = db.doc(`members/${memberId}`);

  const studentSnap = await sRef.get();
  if (!studentSnap.exists) {
    return res.status(404).json({ success: false, message: 'Member record not found.' });
  }
  const member = studentSnap.data();
  if (!isEligibleMember(member)) {
    return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This phone number is not active for voting. Please contact the Election Officer.' });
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
  if (chosen.some(snap => Boolean((snap.data() || {}).steppedDown))) {
    return refuseBallot(res, 'CANDIDATE_STEPPED_DOWN', 'A candidate you selected has stepped down. Please refresh the ballot and choose another candidate.' + again);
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
      const modeRef = db.doc('settings/supplementVoteMode');
      const [modeSnap, fresh] = await Promise.all([tx.get(modeRef), tx.get(sRef)]);
      if (!fresh.exists || !isEligibleMember(fresh.data() || {})) {
        throw new Error('VOTER_NOT_ACTIVE');
      }
      const mode = modeSnap.exists ? modeSnap.data() || {} : {};
      const freshMember = fresh.data() || {};
      if (mode.active && freshMember.supplementGroup !== (mode.groupId || SUPPLEMENT_GROUP_ID)) {
        throw new Error('SUPPLEMENT_ONLY');
      }
      if (!mode.active && mode.roundStarted && freshMember.supplementGroup === SUPPLEMENT_GROUP_ID) {
        throw new Error('SUPPLEMENT_MODE_CLOSED');
      }
      if (freshMember.hasVoted) {
        throw new Error('ALREADY_VOTED');
      }
      const transactionCandidates = await Promise.all(voteIds.map(cid => tx.get(db.doc(`candidates/${cid}`))));
      if (transactionCandidates.some(snap => !snap.exists)) throw new Error('CANDIDATE_NOT_FOUND');
      if (transactionCandidates.some(snap => Boolean((snap.data() || {}).steppedDown))) throw new Error('CANDIDATE_STEPPED_DOWN');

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
    if (e.message === 'SUPPLEMENT_ONLY') {
      return res.status(403).json({ success: false, code: 'SUPPLEMENT_ONLY', message: 'Voting is temporarily limited to the authorized supplemental voter list.' });
    }
    if (e.message === 'SUPPLEMENT_MODE_CLOSED') {
      return res.status(403).json({ success: false, code: 'SUPPLEMENT_MODE_CLOSED', message: 'The supplemental voting window is closed.' });
    }
    if (e.message === 'VOTER_NOT_ACTIVE') {
      return res.status(403).json({ success: false, code: 'VOTER_NOT_ACTIVE', message: 'This phone number is not active for voting. Please contact the Election Officer.' });
    }
    if (e.message === 'CANDIDATE_STEPPED_DOWN') {
      return refuseBallot(res, 'CANDIDATE_STEPPED_DOWN', 'A candidate you selected has stepped down. Please refresh the ballot and choose another candidate.');
    }
    if (e.message === 'CANDIDATE_NOT_FOUND') {
      return refuseBallot(res, 'CANDIDATE_NOT_FOUND', 'One of the candidates you chose is no longer on the ballot. Please refresh and try again.');
    }
    throw e;
  }

  await writeAudit({ db, actor: memberId, action: 'VOTE_CAST', details: { positions: voteIds.length } });
  return res.status(200).json({ success: true, message: 'Votes recorded successfully!' });
}

export default withApiSafety(handler, 'api/vote');
