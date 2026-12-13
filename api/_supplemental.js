import { normalisePhone, normaliseSn } from '../src/utils/memberHelpers.js';

export const SUPPLEMENT_GROUP_ID = 'SMCOAA_SUPPLEMENT_2026_12';
const nameKey = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

function parseCsv(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Choose a non-empty supplemental CSV.');
  if (text.length > 1024 * 1024) throw new Error('Supplemental CSV must be 1 MB or smaller.');
  const input = text.replace(/^\uFEFF/, '');
  const rows = []; let row = []; let field = ''; let quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') {
      if (field.length) throw new Error('CSV contains a misplaced quote.');
      quoted = true;
    } else if (ch === ',') { row.push(field.trim()); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field.trim()); field = '';
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new Error('CSV contains an unclosed quote.');
  row.push(field.trim());
  if (row.some(value => value !== '')) rows.push(row);
  if (rows.length < 2) throw new Error('CSV must contain a header and at least one voter.');
  const h = rows[0].map(value => value.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const idx = (...keys) => h.findIndex(value => keys.includes(value));
  const cols = {
    no: idx('supplementno', 'supplementnumber'),
    name: idx('membername', 'name', 'fullname'),
    phone: idx('phonenumber', 'phone', 'mobile'),
    oldSn: idx('existingregistersn', 'previousregistersn', 'existingsn'),
    oldName: idx('existingregistername', 'previousregistername', 'existingname'),
    oldPhone: idx('existingregisterphone', 'previousregisterphone', 'existingphone'),
  };
  if (cols.name < 0 || cols.phone < 0 || cols.no < 0) throw new Error('CSV needs Supplement No, Member Name, and Phone Number columns.');
  const values = rows.slice(1).map((cells, i) => {
    const no = Number(String(cells[cols.no] || '').trim());
    const name = String(cells[cols.name] || '').trim();
    const phone = normalisePhone(cells[cols.phone]);
    const oldSnText = cols.oldSn < 0 ? '' : String(cells[cols.oldSn] || '').trim();
    const oldSn = oldSnText ? normaliseSn(oldSnText) : null;
    if (!Number.isInteger(no) || no < 1 || no > 999) throw new Error(`Row ${i + 2}: Supplement No must be a whole number from 1 to 999.`);
    if (!name || name.length > 120) throw new Error(`Row ${i + 2}: Member Name is required (maximum 120 characters).`);
    if (!phone) throw new Error(`Row ${i + 2}: ${name} needs a valid phone number.`);
    if (oldSnText && oldSn === null) throw new Error(`Row ${i + 2}: Existing Register S/N is invalid.`);
    return {
      supplementNo: no,
      name,
      phone,
      previousSn: oldSn,
      previousName: cols.oldName < 0 ? '' : String(cells[cols.oldName] || '').trim(),
      previousPhone: cols.oldPhone < 0 ? '' : normalisePhone(cells[cols.oldPhone]),
    };
  });
  if (values.length > 100) throw new Error('Supplemental list is limited to 100 voters.');
  const nos = new Set(), phones = new Set();
  for (const v of values) {
    if (nos.has(v.supplementNo)) throw new Error(`Duplicate Supplement No ${v.supplementNo}.`);
    if (phones.has(v.phone)) throw new Error(`Duplicate phone number in supplemental CSV (${v.name}). Each voter needs a unique phone.`);
    nos.add(v.supplementNo); phones.add(v.phone);
  }
  return values;
}

const docData = (doc) => ({ id: doc.id, data: doc.data() || {} });
function identify(rows, docs) {
  const used = new Set();
  const targetPhones = new Set(rows.map(r => r.phone));
  const plans = rows.map((row) => {
    let matches = [];
    if (row.previousSn !== null) {
      matches = docs.filter(d => String(d.data.sn ?? '') === String(row.previousSn) || d.id === String(row.previousSn));
    } else if (row.previousName) {
      const nk = nameKey(row.previousName);
      matches = docs.filter(d => nameKey(d.data.name) === nk && (!row.previousPhone || normalisePhone(d.data.phoneNumber) === row.previousPhone));
    } else {
      matches = docs.filter(d => normalisePhone(d.data.phoneNumber) === row.phone || normalisePhone(d.data.supplementLoginPhone) === row.phone);
    }
    if (matches.length > 1) throw new Error(`Could not uniquely identify ${row.name} in the existing register. Do not import until the record is resolved.`);
    const existing = matches[0] || null;
    if ((row.previousSn !== null || row.previousName) && !existing) throw new Error(`Prior register reference for ${row.name} was not found. No changes were made.`);
    const targetId = existing?.id || `supplement_${row.supplementNo}`;
    if (used.has(targetId)) throw new Error(`Two supplemental rows resolve to the same voter record (${row.name}).`);
    used.add(targetId);
    const collisions = docs.filter(d => d.id !== targetId && (normalisePhone(d.data.phoneNumber) === row.phone || normalisePhone(d.data.supplementLoginPhone) === row.phone));
    if (collisions.length) throw new Error(`Phone for ${row.name} is already attached to another voter record. Resolve it before import.`);
    return { ...row, existingId: existing?.id || '', create: !existing };
  });
  return plans;
}

export async function previewSupplementalRoster(db, csvText) {
  const rows = parseCsv(csvText);
  const snap = await db.collection('members').get();
  const plans = identify(rows, snap.docs.map(docData));
  const priorVotedPlans = plans.filter(p => p.existingId && snap.docs.find(d => d.id === p.existingId)?.data()?.hasVoted);
  const priorWithoutSelections = priorVotedPlans.filter(p => {
    const data = snap.docs.find(d => d.id === p.existingId)?.data() || {};
    return !Array.isArray(data.votedCandidateIds) || data.votedCandidateIds.length === 0;
  }).length;
  return { total: plans.length, toCreate: plans.filter(p => p.create).length, linkedExisting: plans.filter(p => !p.create).length, priorVoted: priorVotedPlans.length, priorWithoutSelections, supplementNumbers: plans.map(p => p.supplementNo) };
}

async function importSupplementalRosterDuringRound(db, rows, plans, docs, currentMode) {
  const settingRef = db.doc('settings/supplementVoteMode');
  const incomingExistingIds = new Set(plans.map(p => p.existingId).filter(Boolean));
  const rowRefs = plans.map(p => ({ plan: p, ref: db.doc(`members/${p.existingId || `supplement_${p.supplementNo}`}`) }));
  const refsByPath = new Map(rowRefs.map(x => [x.ref.path, x.ref]));
  for (const d of docs.filter(d => d.data.supplementGroup === SUPPLEMENT_GROUP_ID)) {
    refsByPath.set(`members/${d.id}`, db.doc(`members/${d.id}`));
  }
  let created = 0, linked = 0, unchanged = 0, revoked = 0, excludedBallots = 0, removedSelectionCount = 0, staleFlagsCleared = 0;
  await db.runTransaction(async tx => {
    const settingSnap = await tx.get(settingRef);
    const setting = settingSnap.exists ? settingSnap.data() || {} : {};
    if (!setting.roundStarted || setting.active) throw new Error('Supplemental access status changed. Stop access and refresh the page before importing.');
    const freshSnaps = new Map();
    for (const [path, ref] of refsByPath) freshSnaps.set(path, await tx.get(ref));
    const freshData = new Map([...freshSnaps].map(([path, snap]) => [path, snap.exists ? snap.data() || {} : null]));
    const deductions = new Map();
    const links = [];
    const creates = [];
    const omitted = [];
    for (const { plan, ref } of rowRefs) {
      const prior = freshData.get(ref.path);
      if (plan.existingId && !prior) throw new Error(`Existing register record for ${plan.name} changed; no roster changes were made.`);
      if (!plan.existingId && prior) throw new Error(`A voter record for ${plan.name} already exists; refresh and resolve the matching record before import.`);
      if (prior?.supplementGroup === SUPPLEMENT_GROUP_ID) {
        const exact = Number(prior.supplementNo) === plan.supplementNo
          && normalisePhone(prior.supplementLoginPhone) === plan.phone
          && nameKey(prior.supplementDisplayName || prior.name) === nameKey(plan.name);
        if (!exact) throw new Error(`Existing supplemental record for ${plan.name} does not match the CSV. No roster changes were made.`);
        unchanged += 1;
        continue;
      }
      if (prior?.supplementGroup) throw new Error(`${plan.name} is already assigned to another supplemental group. No roster changes were made.`);
      if (prior) {
        const oldIds = Array.isArray(prior.votedCandidateIds) ? [...new Set(prior.votedCandidateIds.filter(x => typeof x === 'string' && x))] : [];
        if (!prior.hasVoted && oldIds.length) throw new Error(`${plan.name} has saved candidate selections but is not marked voted. Reconcile that record before import; no changes were made.`);
        for (const id of oldIds) deductions.set(id, (deductions.get(id) || 0) + 1);
        if (prior.hasVoted && oldIds.length) {
          links.push({ plan, ref, prior, candidateIds: oldIds });
          excludedBallots += 1;
          removedSelectionCount += oldIds.length;
        } else {
          links.push({ plan, ref, prior, candidateIds: [] });
          if (prior.hasVoted) staleFlagsCleared += 1;
        }
      } else creates.push({ plan, ref });
    }
    for (const [path, data] of freshData) {
      if (!data || data.supplementGroup !== SUPPLEMENT_GROUP_ID || incomingExistingIds.has(path.slice('members/'.length))) continue;
      const oldIds = Array.isArray(data.votedCandidateIds) ? data.votedCandidateIds.filter(x => typeof x === 'string' && x) : [];
      if (oldIds.length) throw new Error(`Cannot remove ${data.supplementDisplayName || data.name} from the active-round roster: a saved ballot exists. Reconcile that ballot and candidate totals first; no roster changes were made.`);
      omitted.push({ ref: db.doc(path), data });
    }
    const candidateIds = [...deductions.keys()];
    const candidateSnaps = [];
    for (const id of candidateIds) candidateSnaps.push(await tx.get(db.doc(`candidates/${id}`)));
    for (let i = 0; i < candidateIds.length; i += 1) {
      const snap = candidateSnaps[i];
      const id = candidateIds[i];
      const total = Math.max(0, Number((snap.data() || {}).votes) || 0);
      if (!snap.exists || total < deductions.get(id)) throw new Error('Candidate totals cannot safely account for a linked member’s prior ballot. No roster changes were made.');
    }
    const now = new Date().toISOString();
    for (let i = 0; i < candidateIds.length; i += 1) {
      const id = candidateIds[i];
      const total = Math.max(0, Number(candidateSnaps[i].data()?.votes) || 0);
      tx.update(db.doc(`candidates/${id}`), { votes: total - deductions.get(id) });
    }
    for (const { ref, data } of omitted) {
      tx.set(ref, {
        supplementGroup: null, supplementNo: null, supplementLoginPhone: null,
        hasVoted: false, votedCandidateIds: [], votedAt: null,
        supplementRosterRevocation: { revokedAt: now, reason: 'Omitted from the replacement supplemental roster; no candidate selections were saved.', previousSupplementNo: data.supplementNo ?? null },
      }, { merge: true });
      revoked += 1;
    }
    for (const { plan, ref, prior, candidateIds: oldIds } of links) {
      tx.set(ref, {
        supplementGroup: SUPPLEMENT_GROUP_ID,
        supplementNo: plan.supplementNo,
        supplementDisplayName: plan.name,
        supplementLoginPhone: plan.phone,
        ...(oldIds.length ? {
          supplementExcludedPortalBallot: { candidateIds: oldIds, votedAt: prior.votedAt || null, excludedAt: now, reason: 'Prior portal ballot removed when linked into the supplemental round.' },
          hasVoted: false, votedCandidateIds: [], votedAt: null,
        } : prior.hasVoted ? {
          supplementStaleVoteFlagCorrection: { oldVotedAt: prior.votedAt || null, correctedAt: now, reason: 'No candidate selections were saved; flag cleared when linked into the supplemental round.' },
          hasVoted: false, votedCandidateIds: [], votedAt: null,
        } : {}),
      }, { merge: true });
      linked += 1;
    }
    for (const { plan, ref } of creates) {
      tx.create(ref, { name: plan.name, phoneNumber: plan.phone, supplementGroup: SUPPLEMENT_GROUP_ID, supplementNo: plan.supplementNo, supplementDisplayName: plan.name, supplementLoginPhone: plan.phone, eligible: true, hasVoted: false, createdAt: now });
      created += 1;
    }
  });
  return { total: plans.length, created, linked, unchanged, revoked, excludedBallots, removedSelectionCount, staleFlagsCleared, groupId: SUPPLEMENT_GROUP_ID };
}

export async function importSupplementalRoster(db, csvText) {
  const modeRef = db.doc('settings/supplementVoteMode');
  const modeSnap = await modeRef.get();
  const currentMode = modeSnap.exists ? modeSnap.data() || {} : {};
  if (currentMode.active) throw new Error('Stop supplemental access before importing additions.');
  const rows = parseCsv(csvText);
  const snap = await db.collection('members').get();
  const docs = snap.docs.map(docData);
  const plans = identify(rows, docs);
  if (currentMode.roundStarted) return importSupplementalRosterDuringRound(db, rows, plans, docs, currentMode);
  const membersById = new Map(docs.map(d => [d.id, d.data]));
  const existingSupplementNos = new Set(docs.filter(d => d.data.supplementGroup === SUPPLEMENT_GROUP_ID).map(d => Number(d.data.supplementNo)));
  const batch = db.batch();
  let created = 0, linked = 0, unchanged = 0, revoked = 0;
  const incomingExistingIds = new Set(plans.map(p => p.existingId).filter(Boolean));
  const omittedSupplementDocs = currentMode.roundStarted
    ? docs.filter(d => d.data.supplementGroup === SUPPLEMENT_GROUP_ID && !incomingExistingIds.has(d.id))
    : [];
  for (const d of omittedSupplementDocs) {
    const oldIds = Array.isArray(d.data.votedCandidateIds) ? d.data.votedCandidateIds.filter(x => typeof x === 'string' && x) : [];
    if (oldIds.length) throw new Error(`Cannot remove ${d.data.supplementDisplayName || d.data.name} from the active-round roster: a saved ballot exists. Reconcile that ballot and candidate totals first; no roster changes were made.`);
  }
  for (const d of omittedSupplementDocs) {
    batch.set(db.doc(`members/${d.id}`), {
      supplementGroup: null,
      supplementNo: null,
      supplementLoginPhone: null,
      hasVoted: false,
      votedCandidateIds: [],
      votedAt: null,
      supplementRosterRevocation: {
        revokedAt: new Date().toISOString(),
        reason: 'Omitted from the replacement supplemental roster; no candidate selections were saved.',
        previousSupplementNo: d.data.supplementNo ?? null,
      },
    }, { merge: true });
    revoked += 1;
  }
  for (const row of plans) {
    const existing = Boolean(row.existingId);
    const prior = existing ? membersById.get(row.existingId) : null;
    if (currentMode.roundStarted && existing) {
      const alreadyInGroup = prior?.supplementGroup === SUPPLEMENT_GROUP_ID
        && Number(prior.supplementNo) === row.supplementNo
        && normalisePhone(prior.supplementLoginPhone) === row.phone
        && nameKey(prior.supplementDisplayName || prior.name) === nameKey(row.name);
      if (alreadyInGroup) {
        unchanged += 1;
        continue;
      }
      const priorSelections = Array.isArray(prior?.votedCandidateIds) ? prior.votedCandidateIds.filter(x => typeof x === 'string' && x) : [];
      const safeUnvotedLink = !prior?.supplementGroup && !prior?.hasVoted && priorSelections.length === 0;
      if (!safeUnvotedLink) throw new Error(`After a round starts, ${row.name} can only be linked from the original register if the member has no saved vote or candidate selections; no roster changes were made.`);
    }
    if (currentMode.roundStarted && existingSupplementNos.has(row.supplementNo)) {
      throw new Error(`Supplement No ${row.supplementNo} is already assigned. New additions need unused supplement numbers.`);
    }
    const ref = db.doc(`members/${row.existingId || `supplement_${row.supplementNo}`}`);
    const fields = {
      supplementGroup: SUPPLEMENT_GROUP_ID,
      supplementNo: row.supplementNo,
      supplementDisplayName: row.name,
      supplementLoginPhone: row.phone,
      ...(existing ? {} : {
        name: row.name,
        phoneNumber: row.phone,
        eligible: true,
        hasVoted: false,
        createdAt: new Date().toISOString(),
      }),
    };
    batch.set(ref, fields, { merge: true });
    if (existing) linked += 1; else created += 1;
  }
  if (created || linked) await batch.commit();
  return { total: plans.length, created, linked, unchanged, revoked, groupId: SUPPLEMENT_GROUP_ID };
}

export async function activateSupplementalVoteMode(db, { confirmStaleNoVote = false } = {}) {
  const settingRef = db.doc('settings/supplementVoteMode');
  const memberSnap = await db.collection('members').where('supplementGroup', '==', SUPPLEMENT_GROUP_ID).get();
  if (!memberSnap.size) throw new Error('Import the supplemental voter CSV before enabling this mode.');
  let excludedBallots = 0;
  let removedSelectionCount = 0;
  let staleFlagsCleared = 0;
  let resumed = false;
  await db.runTransaction(async (tx) => {
    excludedBallots = 0;
    removedSelectionCount = 0;
    staleFlagsCleared = 0;
    resumed = false;
    const settingSnap = await tx.get(settingRef);
    const setting = settingSnap.exists ? settingSnap.data() || {} : {};
    if (setting.roundStarted) {
      if (setting.active) throw new Error('Supplemental voting is already active.');
      resumed = true;
      tx.set(settingRef, { active: true, enabledAt: new Date().toISOString() }, { merge: true });
      return;
    }
    const memberRefs = memberSnap.docs.map(d => db.doc(`members/${d.id}`));
    const freshMembers = [];
    for (const ref of memberRefs) freshMembers.push(await tx.get(ref));
    const deductions = new Map();
    const history = new Map();
    const staleFlagMembers = new Set();
    for (const snap of freshMembers) {
      if (!snap.exists) throw new Error('A supplemental voter record changed during activation. No votes were changed.');
      const m = snap.data() || {};
      if (!m.hasVoted) continue;
      const oldIds = Array.isArray(m.votedCandidateIds) ? [...new Set(m.votedCandidateIds.filter(x => typeof x === 'string' && x))] : [];
      if (!oldIds.length) {
        // No candidate selections are recorded for this member, so there are no
        // attributable candidate totals to subtract. With explicit admin
        // confirmation, clear the voted flag and allow a fresh supplemental ballot;
        // retain an audit note that this record had no saved selections.
        staleFlagMembers.add(snap.id);
        staleFlagsCleared += 1;
        continue;
      }
      history.set(snap.id, { candidateIds: oldIds, votedAt: m.votedAt || null });
      excludedBallots += 1;
      removedSelectionCount += oldIds.length;
      for (const id of oldIds) deductions.set(id, (deductions.get(id) || 0) + 1);
    }
    if (staleFlagMembers.size > 0 && !confirmStaleNoVote) {
      throw new Error('One or more members are marked voted but have no saved candidate selections. Confirm that records with no saved selections should be cleared and allowed to submit a fresh supplemental ballot. No candidate totals will be changed for those records.');
    }
    const candidateRefs = [...deductions.keys()].map(id => db.doc(`candidates/${id}`));
    const candidateSnaps = [];
    for (const ref of candidateRefs) candidateSnaps.push(await tx.get(ref));
    const now = new Date().toISOString();
    for (let i = 0; i < candidateSnaps.length; i += 1) {
      const cs = candidateSnaps[i];
      const id = [...deductions.keys()][i];
      if (!cs.exists) throw new Error('A candidate from an existing ballot no longer exists. No votes were changed.');
      const oldVotes = Math.max(0, Number((cs.data() || {}).votes) || 0);
      const amount = deductions.get(id);
      if (oldVotes < amount) throw new Error('Existing candidate totals are lower than the ballots to be excluded. No votes were changed.');
      tx.update(candidateRefs[i], { votes: oldVotes - amount });
    }
    for (const voterSnap of freshMembers) {
      const prior = history.get(voterSnap.id);
      const staleFlag = staleFlagMembers.has(voterSnap.id);
      if (!prior && !staleFlag) continue;
      tx.update(db.doc(`members/${voterSnap.id}`), {
        ...(prior ? { supplementExcludedPortalBallot: { ...prior, excludedAt: now } } : {}),
        ...(staleFlag ? { supplementStaleVoteFlagCorrection: { oldVotedAt: (voterSnap.data() || {}).votedAt || null, correctedAt: now, reason: 'No candidate selections were saved; no attributable candidate totals were subtracted before allowing a fresh supplemental ballot.' } } : {}),
        hasVoted: false,
        votedCandidateIds: [],
        votedAt: null,
      });
    }
    tx.set(settingRef, { active: true, groupId: SUPPLEMENT_GROUP_ID, roundStarted: true, enabledAt: now, memberCount: memberSnap.size, excludedBallots, removedSelectionCount, staleFlagsCleared });
  });
  return { active: true, resumed, memberCount: memberSnap.size, excludedBallots, removedSelectionCount, staleFlagsCleared };
}

export async function deactivateSupplementalVoteMode(db) {
  await db.doc('settings/supplementVoteMode').set({ active: false, disabledAt: new Date().toISOString() }, { merge: true });
  return { active: false };
}

export async function getSupplementalVoteMode(db) {
  const [snap, members] = await Promise.all([
    db.doc('settings/supplementVoteMode').get(),
    db.collection('members').where('supplementGroup', '==', SUPPLEMENT_GROUP_ID).get(),
  ]);
  return { ...(snap.exists ? snap.data() || {} : { active: false, roundStarted: false }), memberCount: members.size };
}
