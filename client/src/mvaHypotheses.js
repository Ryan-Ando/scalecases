// Helpers for the "Hypotheses (unverified)" footer of the Mva Ads Bot tab.
// Hypotheses are guesses about changes made without a note. They never change a Kill/Watch/Keep
// call, and feedback notes always win.
export const HYPOTHESES_NOTE = 'Unverified guesses about changes made without a note. They never change a Kill/Watch/Keep call, and feedback notes always win.';
export const MAX_REASON = 500;
export const CATEGORIES = ['turned off', 'budget cut', 'budget raised', 'other'];

export function normalizeList(payload) {
  const open = Array.isArray(payload?.open) ? payload.open : [];
  const resolved = Array.isArray(payload?.resolved) ? payload.resolved : [];
  const byCategory = Object.fromEntries(CATEGORIES.map(c => [c, 0]));
  for (const entry of open) byCategory[CATEGORIES.includes(entry.category) ? entry.category : 'other'] += 1;
  return { open, resolved, counts: { open: open.length, resolved: resolved.length, byCategory } };
}

export function countsLine(counts) {
  const parts = CATEGORIES.filter(c => counts.byCategory[c] > 0).map(c => `${counts.byCategory[c]} ${c}`);
  return `${counts.open} open${parts.length ? ` (${parts.join(', ')})` : ''} · ${counts.resolved} resolved`;
}

export function entryTitle(entry) {
  if (entry.level === 'campaign') return entry.campaignName || entry.entityId;
  if (entry.level === 'ad') return `${entry.adName || entry.adId} (ad in ${entry.adsetName || entry.adsetId})`;
  return entry.adsetName || entry.adsetId || entry.entityId;
}

export function outcomeLabel(entry) {
  const r = entry?.resolution || {};
  if (r.outcome === 'approved') return 'Approved: guess was right';
  if (r.outcome === 'corrected') return `Corrected: ${r.reason || ''}`.trim();
  if (r.outcome === 'explained-by-note') return `Explained by note: ${r.reason || ''}`.trim();
  return r.outcome || 'Resolved';
}

export function reasonProblem(text) {
  const value = String(text || '').trim();
  if (!value) return 'Write the actual reason.';
  if (value.length > MAX_REASON) return `Too long (${value.length} of ${MAX_REASON}).`;
  return null;
}

// Moves one entry from open to resolved locally after the server confirmed it.
export function applyResolved(list, entry) {
  return { open: list.open.filter(item => item.id !== entry.id), resolved: [entry, ...list.resolved.filter(item => item.id !== entry.id)] };
}

export function createHypothesesApi(base, doFetch = (...args) => fetch(...args)) {
  const json = async (response) => {
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body.ok === false) throw new Error(body.error || `status ${response.status}`);
    return body;
  };
  return {
    list: () => doFetch(`${base}/api/mva/hypotheses`, { cache: 'no-store' }).then(json),
    approve: (id) => doFetch(`${base}/api/mva/hypotheses/${encodeURIComponent(id)}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'Levi' }),
    }).then(json),
    correct: (id, reason) => doFetch(`${base}/api/mva/hypotheses/${encodeURIComponent(id)}/correct`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: String(reason).trim(), by: 'Levi' }),
    }).then(json),
  };
}
