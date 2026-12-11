import { memberDocId, normalisePhone, normaliseSn } from '../src/utils/memberHelpers.js';

export const MAX_MEMBER_IMPORT_ROWS = 1000;
const MAX_CSV_CHARS = 1024 * 1024;

function parseCsvRows(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Choose a non-empty CSV file.');
  if (input.length > MAX_CSV_CHARS) throw new Error('CSV is too large. Keep it under 1 MB.');
  const text = input.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') {
      if (field.length) throw new Error('CSV has a misplaced quotation mark.');
      quoted = true;
    } else if (ch === ',') {
      row.push(field.trim()); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field.trim()); field = '';
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new Error('CSV has an unclosed quoted field.');
  row.push(field.trim());
  if (row.some(value => value !== '')) rows.push(row);
  if (rows.length < 2) throw new Error('CSV needs a header row and at least one member row.');
  if (rows.length - 1 > MAX_MEMBER_IMPORT_ROWS) throw new Error(`Import up to ${MAX_MEMBER_IMPORT_ROWS} members at a time.`);

  const normalizeHeader = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const headers = rows[0].map(normalizeHeader);
  const find = names => headers.findIndex(h => names.includes(h));
  const indexes = {
    sn: find(['sn', 'serialnumber', 'serialno', 'number']),
    name: find(['name', 'fullname', 'membername']),
    phoneNumber: find(['phone', 'phonenumber', 'mobile', 'mobilenumber', 'telephone']),
    registrationDate: find(['registrationdate', 'regdate']),
    duesPaid: find(['paymentofdues', 'duespaid', 'dues']),
    eligibilityStatus: find(['eligiblevoters', 'eligibility', 'eligibilitystatus', 'eligible']),
  };
  const missing = ['sn', 'name', 'phoneNumber'].filter(key => indexes[key] < 0);
  if (missing.length) throw new Error('CSV must include S/N, Member Name, and Phone Number columns.');

  const members = [];
  const seen = new Set();
  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i];
    const line = i + 1;
    const snText = cells[indexes.sn] || '';
    const name = String(cells[indexes.name] || '').trim();
    // A numbered-but-empty row is intentionally void; ignore it and never create a login.
    if (!snText && !name) continue;
    if (!snText && name) throw new Error(`Row ${line}: Name has no S/N; it cannot be imported as a voter.`);
    if (snText && !name) continue;
    const sn = normaliseSn(snText);
    if (sn === null) throw new Error(`Row ${line}: S/N must be a whole number from 1 to 999.`);
    if (name.length > 120) throw new Error(`Row ${line}: Member Name must be no more than 120 characters.`);
    const phoneNumber = String(cells[indexes.phoneNumber] || '').trim();
    if (!normalisePhone(phoneNumber)) throw new Error(`Row ${line}: Enter a valid phone number for S/N ${sn}.`);
    const registrationDate = indexes.registrationDate < 0 ? '' : String(cells[indexes.registrationDate] || '').trim();
    const duesPaid = indexes.duesPaid < 0 ? '' : String(cells[indexes.duesPaid] || '').trim().toUpperCase();
    const eligibilityStatus = indexes.eligibilityStatus < 0 ? '' : String(cells[indexes.eligibilityStatus] || '').trim().toUpperCase();
    const id = memberDocId(sn);
    if (seen.has(id)) throw new Error(`Row ${line}: Duplicate S/N ${sn}.`);
    seen.add(id);
    members.push({
      sn, name, phoneNumber, registrationDate,
      duesPaid,
      eligibilityStatus,
      eligible: eligibilityStatus === 'YES',
    });
  }
  if (!members.length) throw new Error('No named rows with a valid S/N were found. Void rows were ignored.');
  return members;
}

export function validateMemberRows(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_MEMBER_IMPORT_ROWS) {
    throw new Error(`Member list must contain between 1 and ${MAX_MEMBER_IMPORT_ROWS} records.`);
  }
  const seen = new Set();
  return rows.map((row, index) => {
    const sn = normaliseSn(row?.sn);
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    const phoneNumber = typeof row?.phoneNumber === 'string' ? row.phoneNumber.trim() : '';
    const line = index + 1;
    if (sn === null) throw new Error(`Row ${line}: S/N must be from 1 to 999.`);
    if (!name || name.length > 120) throw new Error(`Row ${line}: Member Name is required and must be no more than 120 characters.`);
    if (!normalisePhone(phoneNumber)) throw new Error(`Row ${line}: A valid phone number is required.`);
    const id = memberDocId(sn);
    if (seen.has(id)) throw new Error(`Row ${line}: Duplicate S/N ${sn}.`);
    seen.add(id);
    const eligibilityStatus = String(row?.eligibilityStatus || '').trim().toUpperCase();
    return {
      sn, name, phoneNumber,
      registrationDate: String(row?.registrationDate || '').trim(),
      duesPaid: String(row?.duesPaid || '').trim().toUpperCase(),
      eligibilityStatus,
      eligible: eligibilityStatus === 'YES',
    };
  });
}

export function parseMemberCsv(csvText) {
  return parseCsvRows(csvText);
}

export async function previewMembers(db, rows) {
  const members = validateMemberRows(rows);
  const snapshot = await db.collection('members').get();
  const existing = new Set(snapshot.docs.map(doc => doc.id));
  const alreadyPresent = members.filter(m => existing.has(memberDocId(m.sn))).length;
  return { total: members.length, toCreate: members.length - alreadyPresent, alreadyPresent, eligible: members.filter(m => m.eligible).length, inactive: members.filter(m => !m.eligible).length };
}

export async function addNewMembers(db, rows) {
  const members = validateMemberRows(rows);
  const snapshot = await db.collection('members').get();
  const existing = new Set(snapshot.docs.map(doc => doc.id));
  const newMembers = members.filter(m => !existing.has(memberDocId(m.sn)));
  let batch = db.batch();
  let pending = 0;
  for (const member of newMembers) {
    const ref = db.doc(`members/${memberDocId(member.sn)}`);
    // Create-only: never overwrite an existing record or vote state.
    batch.create(ref, { ...member, hasVoted: false, createdAt: new Date().toISOString() });
    pending += 1;
    if (pending === 400) { await batch.commit(); batch = db.batch(); pending = 0; }
  }
  if (pending) await batch.commit();
  return { total: members.length, created: newMembers.length, alreadyPresent: members.length - newMembers.length, eligible: members.filter(m => m.eligible).length, inactive: members.filter(m => !m.eligible).length };
}
