// View helpers for the Hyros CPL-by-state widget. Pure, so they can be tested with node:test.
export const WINDOWS = [['Today', 'd1'], ['Last 5 days', 'd5']];

export function statusLine(doc, now = Date.now(), formatPt = iso => iso) {
  if (!doc) return { text: 'Loading Hyros report.', tone: 'muted' };
  if (doc.running && !doc.generatedAt) return { text: 'Reading the Hyros report.', tone: 'muted' };
  if (!doc.generatedAt) return { text: doc.lastError ? 'Hyros report failed: ' + doc.lastError : 'No Hyros report yet.', tone: 'error' };
  const ageMin = Math.max(0, Math.round((now - Date.parse(doc.generatedAt)) / 60000));
  const parts = ['Updated ' + formatPt(doc.generatedAt) + (ageMin >= 2 ? ' (' + ageMin + ' min ago)' : '')];
  if (doc.running) parts.push('refreshing');
  if (doc.lastError) parts.push('last attempt failed: ' + doc.lastError);
  if (doc.spendAvailable === false) parts.push('Hyros returned no spend field' + (doc.rowFields ? ' (row fields: ' + doc.rowFields.join(', ') + ')' : ''));
  return { text: parts.join(' · '), tone: doc.lastError || doc.spendAvailable === false ? 'warn' : 'muted' };
}

export function rowsOf(doc) {
  if (!doc?.states) return [];
  return doc.states.filter(row => WINDOWS.some(([, key]) => row[key]?.spend > 0 || row[key]?.leads > 0));
}
