// How complete the Hyros lead data behind the dashboard is. Every table (campaign and
// ad set rows, campaign headers and the state table) uses this one answer.
// The server sends dashboard.hyros = { byAccount, complete, pending, listComplete,
// leadsThrough, listError, clickError }. Older snapshots only have byAccount.

export function hyrosState(dashboard) {
  const hyros = dashboard?.hyros;
  if (!hyros || typeof hyros !== 'object') {
    return { known: false, partial: false, pending: 0, listComplete: null, leadsThrough: null, listError: null };
  }
  const rows = hyros.byAccount && typeof hyros.byAccount === 'object' ? Object.values(hyros.byAccount) : [];
  const pendingFromRows = rows.reduce((sum, row) => sum + (Number(row?.pending) || 0), 0);
  const pending = hyros.pending == null ? pendingFromRows : Number(hyros.pending) || 0;
  const rowsReady = rows.length > 0 && rows.every(row => row?.status === 'ready');
  const complete = typeof hyros.complete === 'boolean'
    ? hyros.complete
    : rowsReady && pending === 0;
  return {
    known: rows.length > 0 || typeof hyros.complete === 'boolean',
    partial: !complete,
    pending,
    listComplete: typeof hyros.listComplete === 'boolean' ? hyros.listComplete : null,
    leadsThrough: hyros.leadsThrough || null,
    listError: hyros.listError || null,
  };
}

// A row is provisional while its own account, the '*' bucket or the lead list is not done.
export function rowPartial(row, state) {
  if (state?.partial) return true;
  return row?.hyrosStatus != null && row.hyrosStatus !== 'ready';
}

// Kill labels stay visible but are marked provisional while Hyros leads are partial.
export function actionLabel(action, partial) {
  return action === 'Kill' && partial ? 'Kill (provisional)' : action;
}

export function partialNote(state) {
  if (!state?.partial) return '';
  const count = state.pending > 0 ? ` (${Math.round(state.pending).toLocaleString('en-US')} lead${state.pending === 1 ? '' : 's'} pending)` : '';
  const list = state.listComplete === false ? ' The Hyros lead list did not finish loading in the last refresh.' : '';
  return `Hyros leads still loading${count}. Hyros lead counts are low and CPL is too high until it finishes.${list} Kill labels are provisional until then.`;
}

export function leadsThroughText(state, formatPt) {
  if (!state?.leadsThrough) return '';
  const when = formatPt(state.leadsThrough);
  return when ? `Leads through ${when}` : '';
}
