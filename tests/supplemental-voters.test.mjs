import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getFakeFirestore } from './helpers/fake-firestore.mjs';
import { activateSupplementalVoteMode, deactivateSupplementalVoteMode, importSupplementalRoster, previewSupplementalRoster, SUPPLEMENT_GROUP_ID } from '../api/_supplemental.js';

const csv = (phone = '08012345678') => `Supplement No,Member Name,Phone Number,Existing Register S/N,Existing Register Name,Existing Register Phone\n301,Ada Obi,${phone},1,Ada Obi,08000000001\n`;

test('supplement import links by prior register S/N, keeps the base register phone and vote history, and adds a login alias', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: true, votedCandidateIds: ['c1'], votedAt: 'old-time' });
  const preview = await previewSupplementalRoster(db, csv());
  assert.deepEqual({ total: preview.total, linked: preview.linkedExisting, priorVoted: preview.priorVoted }, { total: 1, linked: 1, priorVoted: 1 });
  const result = await importSupplementalRoster(db, csv());
  assert.equal(result.linked, 1);
  const member = (await db.doc('members/1').get()).data();
  assert.equal(member.phoneNumber, '08000000001');
  assert.equal(member.supplementLoginPhone, '08012345678');
  assert.equal(member.supplementGroup, SUPPLEMENT_GROUP_ID);
  assert.equal(member.hasVoted, true);
  assert.deepEqual(member.votedCandidateIds, ['c1']);
});

test('enabling supplement mode excludes old ballots from totals, archives them, and resets only supplement voters for a new ballot', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: true, votedCandidateIds: ['c1', 'c2'], votedAt: 'old-time' });
  db.seed('members/2', { sn: 2, name: 'Ben Eze', phoneNumber: '08000000002', hasVoted: false });
  db.seed('candidates/c1', { name: 'One', votes: 3 });
  db.seed('candidates/c2', { name: 'Two', votes: 1 });
  await importSupplementalRoster(db, csv());
  const result = await activateSupplementalVoteMode(db);
  assert.equal(result.memberCount, 1);
  const member = (await db.doc('members/1').get()).data();
  assert.equal(member.hasVoted, false);
  assert.deepEqual(member.votedCandidateIds, []);
  assert.deepEqual(member.supplementExcludedPortalBallot.candidateIds, ['c1', 'c2']);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 2);
  assert.equal((await db.doc('candidates/c2').get()).data().votes, 0);
  assert.equal((await db.doc('members/2').get()).data().hasVoted, false);
  assert.equal((await db.doc('settings/supplementVoteMode').get()).data().active, true);
});

test('activation clears a no-selection voted flag as a stale status after explicit admin confirmation', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: true, votedCandidateIds: [], votedAt: 'legacy-flag' });
  db.seed('candidates/c1', { name: 'One', votes: 4 });
  await importSupplementalRoster(db, csv());
  const result = await activateSupplementalVoteMode(db, { confirmStaleNoVote: true });
  const member = (await db.doc('members/1').get()).data();
  assert.equal(result.staleFlagsCleared, 1);
  assert.equal(member.hasVoted, false);
  assert.match(member.supplementStaleVoteFlagCorrection.reason, /no candidate selections were saved/i);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 4);
  assert.equal((await db.doc('settings/supplementVoteMode').get()).data().active, true);
});

test('activation does not clear no-selection vote flags without explicit administrator confirmation', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: true, votedCandidateIds: [] });
  await importSupplementalRoster(db, csv());
  await assert.rejects(() => activateSupplementalVoteMode(db), /confirm that records with no saved selections should be cleared/i);
  assert.equal((await db.doc('members/1').get()).data().hasVoted, true);
  assert.equal((await db.doc('settings/supplementVoteMode').get()).exists, false);
});

test('a stopped supplemental round can append new voters without changing existing ballots, then resume without resets', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: false });
  db.seed('candidates/c1', { name: 'One', votes: 3 });
  await importSupplementalRoster(db, csv());
  await activateSupplementalVoteMode(db);
  await db.doc('members/1').set({ hasVoted: true, votedCandidateIds: ['c1'], votedAt: 'new-round-vote' }, { merge: true });
  await db.doc('candidates/c1').set({ votes: 4 }, { merge: true });
  await deactivateSupplementalVoteMode(db);
  const appendedCsv = `${csv()}302,Bea New,08022223333,,,\n`;
  const imported = await importSupplementalRoster(db, appendedCsv);
  assert.equal(imported.created, 1);
  assert.equal(imported.unchanged, 1);
  assert.equal((await db.doc('members/supplement_302').get()).data().supplementLoginPhone, '08022223333');
  assert.equal((await db.doc('members/1').get()).data().hasVoted, true);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 4);
  const resumed = await activateSupplementalVoteMode(db);
  assert.equal(resumed.resumed, true);
  assert.equal((await db.doc('settings/supplementVoteMode').get()).data().active, true);
  assert.equal((await db.doc('members/1').get()).data().hasVoted, true);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 4);
});

test('replacement list during a stopped round revokes omitted no-ballot records and adds new voters safely', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: false });
  const originalRoster = `${csv()}302,Bea Remove,08022223333,,,\n`;
  await importSupplementalRoster(db, originalRoster);
  await activateSupplementalVoteMode(db);
  await deactivateSupplementalVoteMode(db);
  const replacement = `${csv()}303,Cal New,08033334444,,,\n`;
  const result = await importSupplementalRoster(db, replacement);
  assert.equal(result.created, 1);
  assert.equal(result.revoked, 1);
  const removed = (await db.doc('members/supplement_302').get()).data();
  assert.equal(removed.supplementGroup, null);
  assert.equal(removed.supplementLoginPhone, null);
  assert.equal(removed.supplementRosterRevocation.previousSupplementNo, 302);
  assert.equal((await db.doc('members/supplement_303').get()).data().supplementGroup, SUPPLEMENT_GROUP_ID);
});

test('stopped-round roster import can link an unvoted original-register member without changing totals', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: false });
  db.seed('members/2', { sn: 2, name: 'Onoriode Amagada', phoneNumber: '08137676097', hasVoted: false, votedCandidateIds: [] });
  db.seed('candidates/c1', { votes: 6 });
  await importSupplementalRoster(db, csv());
  await activateSupplementalVoteMode(db);
  await deactivateSupplementalVoteMode(db);
  const updatedRoster = `${csv()}320,Onoriode Amagada,08137676097,,,\n`;
  const result = await importSupplementalRoster(db, updatedRoster);
  assert.equal(result.linked, 1);
  const member = (await db.doc('members/2').get()).data();
  assert.equal(member.supplementGroup, SUPPLEMENT_GROUP_ID);
  assert.equal(member.supplementLoginPhone, '08137676097');
  assert.equal(member.hasVoted, false);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 6);
});

test('linking a previously voted register member archives the ballot, subtracts its selections, and clears the voter flag atomically', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: false });
  db.seed('members/104', { sn: 104, name: 'Emagboron Emmanuel Ewoma', phoneNumber: '08030958444', hasVoted: true, votedCandidateIds: ['c1'], votedAt: 'old-vote' });
  db.seed('candidates/c1', { votes: 4 });
  await importSupplementalRoster(db, csv());
  await activateSupplementalVoteMode(db);
  await deactivateSupplementalVoteMode(db);
  const updatedRoster = `${csv()}329,Emagboron Emmanuel Ewoma,08030958444,104,Emagboron Emmanuel Ewoma,08030958444\n`;
  const result = await importSupplementalRoster(db, updatedRoster);
  assert.equal(result.excludedBallots, 1);
  assert.equal(result.removedSelectionCount, 1);
  const linked = (await db.doc('members/104').get()).data();
  assert.equal(linked.supplementGroup, SUPPLEMENT_GROUP_ID);
  assert.equal(linked.hasVoted, false);
  assert.deepEqual(linked.votedCandidateIds, []);
  assert.deepEqual(linked.supplementExcludedPortalBallot.candidateIds, ['c1']);
  assert.equal((await db.doc('candidates/c1').get()).data().votes, 3);
});

test('replacement import fails closed if an omitted voter has saved candidate selections', async () => {
  const db = getFakeFirestore();
  db.reset();
  db.seed('members/1', { sn: 1, name: 'Ada Obi', phoneNumber: '08000000001', hasVoted: false });
  const originalRoster = `${csv()}302,Bea Remove,08022223333,,,\n`;
  await importSupplementalRoster(db, originalRoster);
  await activateSupplementalVoteMode(db);
  await deactivateSupplementalVoteMode(db);
  await db.doc('members/supplement_302').set({ hasVoted: true, votedCandidateIds: ['c1'] }, { merge: true });
  const replacement = csv();
  await assert.rejects(() => importSupplementalRoster(db, replacement), /saved ballot exists.*no roster changes/i);
  assert.equal((await db.doc('members/supplement_302').get()).data().supplementGroup, SUPPLEMENT_GROUP_ID);
});

test('supplement CSV rejects duplicate phone numbers', async () => {
  const db = getFakeFirestore();
  db.reset();
  const duplicate = `Supplement No,Member Name,Phone Number\n301,Ada Obi,08012345678\n302,Other Member,08012345678\n`;
  await assert.rejects(() => previewSupplementalRoster(db, duplicate), /duplicate phone/i);
});
