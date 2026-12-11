// Voter identity uses the register's serial number. Phone is checked only on
// the server against the private Firestore member record; it is never returned.

export const MEMBER_FIELDS = ['sn', 'name', 'phoneNumber', 'registrationDate', 'duesPaid', 'eligibilityStatus'];
export const ELIGIBLE_STATUS = 'YES';

export function normaliseSn(input) {
  if (input === null || input === undefined) return null;
  const value = String(input).trim();
  if (!/^\d{1,3}$/.test(value)) return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 999 ? number : null;
}

export function normalisePhone(input) {
  if (input === null || input === undefined) return '';
  const raw = String(input).trim();
  if (!raw || raw.length > 24) return '';
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
}

export function parseLogin(snInput, phoneInput) {
  const sn = normaliseSn(snInput);
  const phone = normalisePhone(phoneInput);
  if (sn === null || !phone) return null;
  return { sn, phone };
}

export function memberDocId(input) {
  const sn = typeof input === 'object' && input !== null ? input.sn : input;
  const normalized = normaliseSn(sn);
  return normalized === null ? '' : String(normalized);
}

export function isEligibleMember(member) {
  return String(member?.eligibilityStatus || '').trim().toUpperCase() === ELIGIBLE_STATUS
    && normaliseSn(member?.sn) !== null
    && Boolean(String(member?.name || '').trim())
    && Boolean(normalisePhone(member?.phoneNumber));
}

export function publicMember(member, accessToken) {
  if (!member) return null;
  // Deliberately omit phone number and dues/registration details from browser data.
  return {
    name: String(member.name || ''),
    sn: Number(member.sn),
    hasVoted: Boolean(member.hasVoted),
    accessToken,
  };
}

export default { MEMBER_FIELDS, ELIGIBLE_STATUS, normaliseSn, normalisePhone, parseLogin, memberDocId, isEligibleMember, publicMember };
