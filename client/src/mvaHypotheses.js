// Helpers for the "Hypotheses (unverified)" footer of the Mva Ads Bot tab.
// Hypotheses are guesses about changes made without a note. They never change a Kill/Watch/Keep
// call, and feedback notes always win.
export const HYPOTHESES_NOTE = 'Unverified guesses about changes made without a note. They never change a Kill/Watch/Keep call, and feedback notes always win.';
export const MAX_REASON = 500;
export const CATEGORIES = ['turned off', 'budget cut', 'budget raised', 'other'];

// Unverified-section filter (Levi, Dec 11, 2026): when Levi turned an ad set / ad off and the bot's
// initial call was already Kill, the two agree and there is nothing to audit, so it is hidden from
// the unverified list. Turn-offs where the bot said anything else (Keep, Watch, Scale, Scale hard,
// Cut 20%, ...) or where the bot call is missing stay shown, and so do budget / turn-on / other
// changes. Display only: nothing is deleted on the server, and the Resolved library is untouched.

// Kinds that take an ad set or ad out of delivery. Campaign pauses (level 'campaign') have no bot
// call of their own, so they are not treated as "Levi turned an ad off".
export const TURNED_OFF_KINDS = ['turned_off', 'archived', 'deleted'];

export function isTurnedOffChange(entry) {
  if (!entry || entry.level === 'campaign') return false;
  if (entry.kind) return TURNED_OFF_KINDS.includes(entry.kind);
  // Older rows without `kind`: fall back to the category / label.
  return entry.category === 'turned off' || entry.label === 'Turned off';
}

// The bot's initial call stored on the hypothesis: botAction is { action, reason, source } or null
// (no row for it at that time); a plain string is accepted too.
export function botCallOf(entry) {
  const bot = entry?.botAction;
  if (bot == null) return null;
  const action = typeof bot === 'string' ? bot : bot.action;
  return typeof action === 'string' && action.trim() ? action.trim() : null;
}

// Kill and any Kill variant: 'Kill', 'kill', 'Kill (provisional)', 'Kill (verify)', 'KILL - ...'.
export function isKillCall(action) {
  return typeof action === 'string' && /^kill\b/i.test(action.trim());
}

// Levi turned it off and the bot had already called Kill: agreement, nothing to audit.
export function isKillAgreement(entry) {
  return isTurnedOffChange(entry) && isKillCall(botCallOf(entry));
}

export function filterUnverifiedHypotheses(open) {
  return (Array.isArray(open) ? open : []).filter(entry => !isKillAgreement(entry));
}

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
