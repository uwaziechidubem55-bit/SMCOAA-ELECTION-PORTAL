// Voter identity uses the privately held register phone number. Phone data is
// normalized and matched only on the server; it is never returned to browsers.
export const MEMBER_FIELDS = ['sn', 'name', 'phoneNumber', 'registrationDate', 'duesPaid', 'eligibilityStatus'];
export const ELIGIBLE_STATUS = 'YES';

export function normaliseSn(input) {
  if (input === null || input === undefined || String(input).trim() === '') return null;
  const value = String(input).trim();
  if (!/^\d{1,3}$/.test(value)) return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 999 ? number : null;
}

export function normalisePhone(input) {
  if (input === null || input === undefined) return '';
  const raw = String(input).trim();
  if (!raw || raw.length > 24) return '';
  let digits = raw.replace(/\D/g, '');
  // Treat Nigerian local 0-prefix and +234 formats as the same number.
  if (digits.startsWith('234') && digits.length === 13) digits = `0${digits.slice(3)}`;
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
}

export function parseLogin(phoneInput) {
  const phone = normalisePhone(phoneInput);
  return phone ? { phone } : null;
}

// Serial-number document IDs are retained for existing numbered records.
export function memberDocId(input) {
  const sn = typeof input === 'object' && input !== null ? input.sn : input;
  const normalized = normaliseSn(sn);
  return normalized === null ? '' : String(normalized);
}

export function isEligibleMember(member) {
  // The association has confirmed that every named entry on the supplied
  // register may vote; the old Eligible Voters status column is informational.
  return Boolean(String(member?.name || '').trim())
    && Boolean(normalisePhone(member?.phoneNumber));
}

export function publicMember(member, accessToken) {
  if (!member) return null;
  // Deliberately omit phone number and register details from browser data.
  const sn = normaliseSn(member.sn);
  return {
    name: String(member.supplementDisplayName || member.name || ''),
    ...(sn !== null ? { sn } : {}),
    hasVoted: Boolean(member.hasVoted),
    accessToken,
  };
}

export default { MEMBER_FIELDS, ELIGIBLE_STATUS, normaliseSn, normalisePhone, parseLogin, memberDocId, isEligibleMember, publicMember };
