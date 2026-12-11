import { createHash } from 'node:crypto';
import { normalisePhone, normaliseSn } from '../src/utils/memberHelpers.js';

export const MAX_MEMBER_IMPORT_ROWS = 1000;
const MAX_CSV_CHARS = 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const nameKey = value => String(value || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');

function memberIdFor(member) {
  const sn = normaliseSn(member.sn);
  if (sn !== null) return String(sn);
  // Do not place phone numbers in Firestore document IDs.
  return `phone_${hash(`${normalisePhone(member.phoneNumber)}|${nameKey(member.name)}`)}`;
}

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
    } else if (ch === ',') { row.push(field.trim()); field = ''; }
    else if (ch === '\n' || ch === '\r') {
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
  if (indexes.name < 0 || indexes.phoneNumber < 0) throw new Error('CSV must include Member Name and Phone Number columns. S/N is optional.');

  const members = [];
  const seenIds = new Set();
  const seenSerials = new Set();
  for (let i = 1; i < rows.length; i += 1) {
    const cells = rows[i], line = i + 1;
    const snText = indexes.sn < 0 ? '' : String(cells[indexes.sn] || '').trim();
    const name = String(cells[indexes.name] || '').trim();
    // Empty rows and serial-only void rows remain void and are ignored.
    if (!name && !String(cells[indexes.phoneNumber] || '').trim()) continue;
    if (!name) continue;
    if (name.length > 120) throw new Error(`Row ${line}: Member Name must be no more than 120 characters.`);
    const phoneNumber = normalisePhone(cells[indexes.phoneNumber]);
    if (!phoneNumber) throw new Error(`Row ${line}: Enter a valid phone number for ${name}.`);
    const sn = snText ? normaliseSn(snText) : null;
    if (snText && sn === null) throw new Error(`Row ${line}: S/N must be a whole number from 1 to 999, or blank when none is assigned.`);
    const registrationDate = indexes.registrationDate < 0 ? '' : String(cells[indexes.registrationDate] || '').trim();
    const duesPaid = indexes.duesPaid < 0 ? '' : String(cells[indexes.duesPaid] || '').trim().toUpperCase();
    const eligibilityStatus = indexes.eligibilityStatus < 0 ? '' : String(cells[indexes.eligibilityStatus] || '').trim().toUpperCase();
    const member = { ...(sn !== null ? { sn } : {}), name, phoneNumber, registrationDate, duesPaid, eligibilityStatus, eligible: eligibilityStatus === 'YES' };
    const id = memberIdFor(member);
    if (seenIds.has(id)) throw new Error(`Row ${line}: Duplicate member identity (same S/N, or same name and phone for a blank S/N).`);
    if (sn !== null && seenSerials.has(sn)) throw new Error(`Row ${line}: Duplicate S/N ${sn}.`);
    seenIds.add(id);
    if (sn !== null) seenSerials.add(sn);
    members.push(member);
  }
  if (!members.length) throw new Error('No named register rows with a valid phone number were found. Void rows were ignored.');
  return members;
}

export function validateMemberRows(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_MEMBER_IMPORT_ROWS) throw new Error(`Member list must contain between 1 and ${MAX_MEMBER_IMPORT_ROWS} records.`);
  return rows.map((row, index) => {
    const sn = normaliseSn(row?.sn);
    const hasSn = row?.sn !== null && row?.sn !== undefined && String(row.sn).trim() !== '';
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    const phoneNumber = normalisePhone(row?.phoneNumber);
    const line = index + 1;
    if (hasSn && sn === null) throw new Error(`Row ${line}: S/N must be from 1 to 999, or blank when none is assigned.`);
    if (!name || name.length > 120) throw new Error(`Row ${line}: Member Name is required and must be no more than 120 characters.`);
    if (!phoneNumber) throw new Error(`Row ${line}: A valid phone number is required.`);
    const eligibilityStatus = String(row?.eligibilityStatus || '').trim().toUpperCase();
    return { ...(sn !== null ? { sn } : {}), name, phoneNumber, registrationDate: String(row?.registrationDate || '').trim(), duesPaid: String(row?.duesPaid || '').trim().toUpperCase(), eligibilityStatus, eligible: eligibilityStatus === 'YES' };
  });
}

export function parseMemberCsv(csvText) { return parseCsvRows(csvText); }

function resolveDocId(member, existingDocs) {
  const target = memberIdFor(member);
  if (existingDocs.some(doc => doc.id === target)) return target;
  const sameName = existingDocs.filter(doc => nameKey(doc.data?.name) === nameKey(member.name));
  // Reuse one legacy record by exact name so its vote state is preserved.
  if (sameName.length === 1) return sameName[0].id;
  return target;
}

export async function previewMembers(db, rows) {
  const members = validateMemberRows(rows);
  const snapshot = await db.collection('members').get();
  const docs = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
  const targetIds = members.map(member => resolveDocId(member, docs));
  const existingIds = new Set(docs.map(doc => doc.id));
  const alreadyPresent = targetIds.filter(id => existingIds.has(id)).length;
  const phoneCounts = new Map();
  members.forEach(m => phoneCounts.set(m.phoneNumber, (phoneCounts.get(m.phoneNumber) || 0) + 1));
  return { total: members.length, toCreate: members.length - alreadyPresent, alreadyPresent, eligible: members.filter(m => m.eligible).length, inactive: members.filter(m => !m.eligible).length, ambiguousPhones: [...phoneCounts.values()].filter(count => count > 1).length };
}

export async function addNewMembers(db, rows) {
  const members = validateMemberRows(rows);
  const snapshot = await db.collection('members').get();
  const docs = snapshot.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
  const batch = db.batch();
  let created = 0, updated = 0;
  for (const member of members) {
    const id = resolveDocId(member, docs);
    const exists = docs.some(doc => doc.id === id);
    const ref = db.doc(`members/${id}`);
    const registerData = { ...(member.sn !== undefined ? { sn: member.sn } : {}), name: member.name, phoneNumber: member.phoneNumber, registrationDate: member.registrationDate, duesPaid: member.duesPaid, eligibilityStatus: member.eligibilityStatus, eligible: member.eligible, ...(exists ? {} : { hasVoted: false, createdAt: new Date().toISOString() }) };
    // Merge only register fields; leave hasVoted, votedAt and ballot metadata untouched.
    batch.set(ref, registerData, { merge: true });
    if (exists) updated += 1; else created += 1;
  }
  await batch.commit();
  return { total: members.length, created, updated, alreadyPresent: updated, eligible: members.filter(m => m.eligible).length, inactive: members.filter(m => !m.eligible).length };
}
