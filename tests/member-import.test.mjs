import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getFakeFirestore } from './helpers/fake-firestore.mjs';

process.env.FIREBASE_SERVICE_ACCOUNT = '{}';
process.env.SERVER_SESSION_SECRET = 'test-session-secret-with-more-than-thirty-two-chars';
const { signToken } = await import('../api/_session.js');
const admin = (await import('../api/admin.js')).default;
const db = getFakeFirestore();

function makeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = code => (res.statusCode = code, res);
  res.json = body => (res.body = body, res);
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.end = () => res;
  return res;
}
const token = () => {
  const now = Math.floor(Date.now() / 1000);
  return signToken({ role: 'admin', iat: now, exp: now + 3600 }, process.env.SERVER_SESSION_SECRET);
};
async function call(action, payload = {}, authorized = true) {
  const res = makeRes();
  await admin({
    method: 'POST',
    headers: authorized ? { authorization: `Bearer ${token()}` } : {},
    body: { action, ...payload },
  }, res);
  return res;
}

beforeEach(() => db.reset());

test('fixed roster seeding action is no longer available', async () => {
  const result = await call('seedFixedRoster');
  assert.equal(result.statusCode, 400);
  assert.equal(db.list('members').length, 0);
});

test('invalid CSV import is rejected before creating any records', async () => {
  const result = await call('importMemberCsv', { csvText: 'S/N,Member Name,Phone Number,Eligible Voters\n0,Bad Member,08012345678,YES\n' });
  assert.equal(result.statusCode, 400);
  assert.equal(db.list('members').length, 0);
});

test('register CSV refreshes eligibility fields while preserving vote state and adds new records', async () => {
  db.seed('members/1', { name: 'Existing Voter', sn: 1, phoneNumber: '08000000000', eligibilityStatus: 'YES', hasVoted: true });
  const csvText = 'S/N,Member Name,Phone Number,Eligible Voters\n1,Changed Name,08000000001,YES\n4,New Member,08000000004,YES\n';
  const preview = await call('previewMemberImport', { csvText });
  assert.equal(preview.statusCode, 200);
  assert.deepEqual(preview.body.preview, { total: 2, toCreate: 1, alreadyPresent: 1, eligible: 2, inactive: 0, ambiguousPhones: 0 });

  const result = await call('importMemberCsv', { csvText });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.created, 1);
  assert.equal(result.body.alreadyPresent, 1);
  assert.equal(db.read('members/1').name, 'Changed Name');
  assert.equal(db.read('members/1').phoneNumber, '08000000001');
  assert.equal(db.read('members/1').hasVoted, true);
  assert.deepEqual(db.read('members/4'), { sn: 4, name: 'New Member', phoneNumber: '08000000004', registrationDate: '', duesPaid: '', eligibilityStatus: 'YES', eligible: true, hasVoted: false, createdAt: db.read('members/4').createdAt });
});

test('CSV parser supports quoted commas and rejects duplicate voter identifiers', async () => {
  const result = await call('previewMemberImport', { csvText: 'S/N,Member Name,Phone Number,Eligible Voters\n4,"Member, Example",08012340004,YES\n4,Second Name,08012340005,YES\n' });
  assert.equal(result.statusCode, 400);
  assert.equal(db.list('members').length, 0);
});

test('named rows without S/N are importable by phone; serial-only void rows stay ignored', async () => {
  const csvText = 'S/N,Member Name,Phone Number,Eligible Voters\n,Member Without Serial,08055550123,ELECTORAL OFFICER\n349,,,\n';
  const preview = await call('previewMemberImport', { csvText });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body.preview.total, 1);
  assert.equal(preview.body.preview.eligible, 1);
  const imported = await call('importMemberCsv', { csvText });
  assert.equal(imported.statusCode, 200);
  const doc = db.list('members').find(row => row.name === 'Member Without Serial');
  assert.ok(doc);
  assert.equal(doc.sn, undefined);
  assert.equal(doc.phoneNumber, '08055550123');
  assert.equal(doc.eligible, true);
});
