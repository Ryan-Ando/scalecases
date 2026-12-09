// The bottom "All states" row of the state table. It has its own server refresh
// (POST /api/mva/all-states/refresh, GET /api/mva/all-states) and its own button, and is
// never summed from, or mixed with, the per-state rows above it, which come from the main
// refresh's dashboard.json.

const WINDOW_KEYS = ['d5', 'd3', 'd30'];
const emptyCell = () => ({ spend: null, hyrosLeads: null, cpl: null, unattributedLeads: 0 });

// GET payload -> what the row shows. Before the first press there is no row: the cells
// stay blank and the line under the button says "Not refreshed yet".
export function allStatesRow(payload) {
  const result = payload?.refreshed ? payload.result : null;
  if (!result?.row) {
    return {
      refreshed: false, generatedAt: null, partial: false, pending: 0, unavailableAccounts: [],
      row: { state: 'All states', ...Object.fromEntries(WINDOW_KEYS.map(key => [key, emptyCell()])) },
    };
  }
  return {
    refreshed: true,
    generatedAt: result.generatedAt || null,
    partial: result.complete === false,
    pending: Number(result.hyros?.pending) || 0,
    unavailableAccounts: result.unavailableAccounts || [],
    row: { state: 'All states', ...Object.fromEntries(WINDOW_KEYS.map(key => [key, { ...emptyCell(), ...(result.row[key] || {}) }])) },
  };
}

// "Updated Dec 8, 5:40 PM PT · 3 min ago", or "Not refreshed yet".
export function allStatesUpdated(payload, now, { formatPt, relativeAge }) {
  const at = payload?.refreshed ? payload.result?.generatedAt : null;
  const when = at ? formatPt(at) : '';
  if (!when) return 'Not refreshed yet';
  return `Updated ${when} · ${relativeAge(at, now)}`;
}

// Button state for "Refresh totals". flow comes from runRefreshFlow (mvaRefresh.js).
export function allStatesButton({ flow = { phase: 'idle' }, payload } = {}) {
  const busy = flow.phase === 'starting' || flow.phase === 'running' || Boolean(payload?.running);
  let message = '';
  if (flow.phase === 'error' || flow.phase === 'cooldown') message = flow.message;
  else if (busy) message = 'Pulling all-status Meta spend and Hyros leads for this row only.';
  else if (payload?.lastError) message = `Last totals refresh failed: ${String(payload.lastError).slice(0, 200)}. Showing the last good numbers.`;
  return {
    busy,
    disabled: busy,
    label: busy ? 'Refreshing totals…' : 'Refresh totals',
    message,
    tone: flow.phase === 'error' || (!busy && payload?.lastError) ? 'error' : (flow.phase === 'cooldown' ? 'warn' : 'neutral'),
  };
}
