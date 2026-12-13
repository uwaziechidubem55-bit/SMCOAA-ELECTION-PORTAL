import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseManualResultsText } from '../src/utils/manualResults.js';

const pasted = `*RESULTS OF SMCOAA ELECTION CONDUCTED ON THE 11TH & 12TH DECEMBER 2026.*

*President;*
Paul Oghogho Ogba.
Votes=185

*Vice President;*
Asanakpo Enifome Christabel
Votes=169

*Secretary General;*
Uteno Young
Votes=166

*Treasurer;*
Enemose Edith Ajiroghene
Votes=168

*Assistant Secretary;*
Samson Ogagaoghene Egurefa
Votes=181

*Financial Secretary;*
Elo Anita Iruafemi
Votes=182

*Program Coordinator;*
Oke Umukoro Okunu
Votes=188

*Publicity Secretary;*
Utiome Solomon Matthew
Votes=164

*Welfare coordinator;*
Paulette Akpoveso
Votes=170

*Project coordinator;*
Christopher Agbagbatu
Votes=179

*Assistant programs coordinator;*
Elohor Clinton Onovwede
Votes=170

*Assistant project coordinator;*
Blessed Joyclemens Eradajire
Votes=170

*Assistant Programs Director;*
Santre Clinton Onovede
Votes=170`;

test('parses all thirteen WhatsApp-style position, name, and vote entries in order', () => {
  const parsed = parseManualResultsText(pasted);
  assert.equal(parsed.candidates.length, 13);
  assert.deepEqual(parsed.candidates[0], { name: 'Paul Oghogho Ogba', position: 'President', votes: 185 });
  assert.deepEqual(parsed.candidates[12], { name: 'Santre Clinton Onovede', position: 'Assistant Programs Director', votes: 170 });
  assert.equal(parsed.turnout.eligibleVoters, null);
});

test('reads turnout counts if included with labels in pasted text', () => {
  const parsed = parseManualResultsText(`${pasted}\nEligible voters: 400\nVoters who voted: 350\nVoters who did not vote: 50`);
  assert.deepEqual(parsed.turnout, { eligibleVoters: 400, votersVoted: 350, votersNotVoted: 50 });
});

test('parses a pasted one-line-per-result list in the requested copyable format', () => {
  const expected = parseManualResultsText(pasted).candidates;
  const inline = expected.filter(candidate => candidate.position !== 'Program Coordinator')
    .map(candidate => `${candidate.position} — ${candidate.name} — Votes=${candidate.votes}`).join('\n');
  const parsed = parseManualResultsText(inline);
  assert.equal(parsed.candidates.length, 12);
  assert.deepEqual(parsed.candidates[0], { name: 'Paul Oghogho Ogba', position: 'President', votes: 185 });
  assert.equal(parsed.candidates.some(candidate => candidate.position === 'Program Coordinator'), false);
});

test('accepts the confirmed twelve-position list when one position is officially removed', () => {
  const withoutProgramCoordinator = pasted.replace(/\*Program Coordinator;\*[\s\S]*?Votes=188\s*/, '');
  const parsed = parseManualResultsText(withoutProgramCoordinator);
  assert.equal(parsed.candidates.length, 12);
  assert.equal(parsed.candidates.some(candidate => candidate.position === 'Program Coordinator'), false);
});

test('rejects a paste with more than thirteen entries', () => {
  const extraEntry = `${pasted}\n\n*Extra;*\nSomeone Else\nVotes=1`;
  assert.throws(() => parseManualResultsText(extraEntry), /between 1 and 13/i);
});
