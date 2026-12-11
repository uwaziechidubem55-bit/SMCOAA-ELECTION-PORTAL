import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseSn, normalisePhone, parseLogin, memberDocId, isEligibleMember, publicMember } from '../src/utils/memberHelpers.js';

test('S/N accepts valid serials only and maps to a serial-keyed document', () => {
  assert.equal(normaliseSn(' 001 '), 1);
  assert.equal(normaliseSn('0'), null);
  assert.equal(normaliseSn('1000'), null);
  assert.equal(normaliseSn('1.2'), null);
  assert.equal(memberDocId(1), '1');
});
test('login requires S/N and a phone number that normalizes to digits', () => {
  assert.deepEqual(parseLogin('+234 801 234 5678'), { phone: '08012345678' });
  assert.equal(normalisePhone('0801-234-5678'), '08012345678');
  assert.equal(parseLogin(''), null);
  assert.deepEqual(parseLogin('08012345678'), { phone: '08012345678' });
});
test('every named register entry with a usable phone is eligible regardless of status', () => {
  const base = { name: 'Ada Obi', phoneNumber: '08012345678' };
  assert.equal(isEligibleMember({ ...base, eligibilityStatus: 'YES' }), true);
  assert.equal(isEligibleMember({ ...base, eligibilityStatus: '' }), true);
  assert.equal(isEligibleMember({ ...base, eligibilityStatus: 'ELECTORAL OFFICER' }), true);
  assert.equal(isEligibleMember({ name: '', phoneNumber: '08012345678', eligibilityStatus: '' }), false);
  assert.equal(isEligibleMember({ name: 'Missing phone' }), false);
});
test('public member payload omits phone and register details', () => {
  const payload = publicMember({ sn: 1, name: 'Ada Obi', phoneNumber: '08012345678', eligibilityStatus: 'YES', hasVoted: false }, 'signed');
  assert.deepEqual(payload, { name: 'Ada Obi', sn: 1, hasVoted: false, accessToken: 'signed' });
});
