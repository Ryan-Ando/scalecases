// Pure helpers for the per-ad feedback menu (AdFeedbackMenu.jsx). No React and no DOM, so
// `node --test` can cover them. Everything here only reads and writes /api/mva/feedback.

export const FEEDBACK_MAX = 2000;

export const TAGS = [
  { key: 'good', label: 'Good' },
  { key: 'bad', label: 'Bad' },
  { key: 'disagree', label: "Disagree with the bot's call" },
];

export function tagLabel(key) {
  return TAGS.find(tag => tag.key === key)?.label || null;
}

// The row the menu sits on: an ad set row (no `ad`) or one of its ads (`ad`).
export function buildFeedbackPayload({ row, ad = null, text, tag = null }) {
  const windows = ad?.windows || row?.windows || {};
  const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    text: String(text ?? '').trim(),
    tag: tag || null,
    adsetId: String(row.id),
    adId: ad ? String(ad.id) : null,
    adsetName: row.name || null,
    adName: ad ? ad.name || null : null,
    campaignId: row.campaignId ? String(row.campaignId) : null,
    campaignName: row.campaignName || null,
    state: ad?.state || row.state || null,
    // The call the dashboard was showing when Levi wrote the note (ads inherit their ad set's call).
    botAction: row.action || null,
    botReason: row.reason || null,
    metrics: {
      spend3d: number(windows.d3?.spend),
      hyrosLeads3d: number(windows.d3?.hyrosLeads),
      cpl3d: number(windows.d3?.cpl),
      cpl5d: number(windows.d5?.cpl),
      cpl30d: number(windows.d30?.cpl),
      spend30d: number(windows.d30?.spend),
    },
  };
}

// A message for the form, or null when the text can be submitted.
export function textProblem(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return 'Type a note first.';
  if (trimmed.length > FEEDBACK_MAX) return `Too long: ${trimmed.length} of ${FEEDBACK_MAX} characters.`;
  return null;
}

async function readError(response) {
  const body = await response.json().catch(() => null);
  return body?.error || `The server answered ${response.status}.`;
}

export function createFeedbackApi(base, fetchImpl = (...args) => fetch(...args)) {
  return {
    async list({ adsetId, adId = null, limit = 20 }) {
      const query = new URLSearchParams({ adsetId: String(adsetId), limit: String(limit) });
      if (adId) query.set('adId', String(adId));
      const response = await fetchImpl(`${base}/api/mva/feedback?${query}`);
      if (!response.ok) throw new Error(await readError(response));
      return (await response.json()).entries || [];
    },
    async add(payload) {
      const response = await fetchImpl(`${base}/api/mva/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readError(response));
      return (await response.json()).entry;
    },
  };
}

export function formatWhen(iso, timeZone) {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return '';
  return when.toLocaleString('en-US', {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}),
  });
}
