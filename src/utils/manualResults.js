// Parser for the admin's pasted, WhatsApp-style election results list.
// It only transforms text into editable report fields; it never writes live votes.
export function parseManualResultsText(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('Paste the results list first.');
  const votes = [...text.matchAll(/votes\s*=\s*(\d+)/gi)];
  const candidates = [];
  let previousEnd = 0;
  for (const voteMatch of votes) {
    const segment = text.slice(previousEnd, voteMatch.index);
    previousEnd = voteMatch.index + voteMatch[0].length;
    const headings = [...segment.matchAll(/\*([^*]+)\*/g)];
    const heading = headings.at(-1);
    if (!heading) continue;
    const position = heading[1].trim().replace(/[;:]+$/, '').trim();
    const nameText = segment.slice(heading.index + heading[0].length);
    const nameLines = nameText.split(/\r?\n/).map(line => line.trim().replace(/^[*•\-\s]+/, '').trim()).filter(Boolean);
    const name = (nameLines.at(-1) || '').replace(/[.\s]+$/, '').trim();
    if (position && name) candidates.push({ name, position, votes: Number(voteMatch[1]) });
  }
  if (!candidates.length) {
    const inlinePattern = /^\s*(.+?)\s+[—–]\s+(.+?)\s+[—–]\s+Votes\s*=\s*(\d+)\s*$/i;
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(inlinePattern);
      if (match) candidates.push({ position: match[1].trim().replace(/[;:]+$/, '').trim(), name: match[2].trim().replace(/[.\s]+$/, '').trim(), votes: Number(match[3]) });
    }
  }
  if (candidates.length < 1 || candidates.length > 13) throw new Error(`I found ${candidates.length} complete candidate entries. Paste between 1 and 13 entries, with a position, candidate name, and Votes=number.`);
  const findCount = (patterns) => {
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return Number(match[1]);
    }
    return null;
  };
  const turnout = {
    eligibleVoters: findCount([/(?:number\s+of\s+)?eligible\s+voters\s*[:=]\s*(\d+)/i]),
    votersVoted: findCount([/(?:number\s+of\s+)?voters?\s+(?:who|that)\s+voted\s*[:=]\s*(\d+)/i, /voters?\s+voted\s*[:=]\s*(\d+)/i]),
    votersNotVoted: findCount([/(?:number\s+of\s+)?voters?\s+(?:who|that)\s+did\s+not\s+vote\s*[:=]\s*(\d+)/i, /did\s+not\s+vote\s*[:=]\s*(\d+)/i, /didn['’]t\s+vote\s*[:=]\s*(\d+)/i]),
  };
  return { candidates, turnout };
}
