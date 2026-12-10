// Display helpers for the FB custom-conversion ("FB CC") lead columns. Display only: the
// Kill/Watch/Keep action shown on each row comes from the server and uses Hyros leads only.
export const FBCC_STATES = ['TX', 'FL', 'CA'];
export const FBCC_NOTE = 'FB custom-conversion leads are display-only context; Kill/Watch/Keep uses Hyros only.';

// { leads, cpl } for one ad set row and window, or null for "—" (not TX/FL/CA, or no data).
export function fbccCell(row, key) {
  const fbcc = row?.fbcc;
  if (!fbcc || !FBCC_STATES.includes(fbcc.state) || !fbcc.available) return null;
  const cell = fbcc.windows?.[key];
  if (!cell) return null;
  return { leads: Number(cell.leads) || 0, cpl: cell.cpl == null ? null : Number(cell.cpl) };
}

// Small per-row tag: which result type the FB number is. Website Leads are labeled as not used.
export function fbccTag(row) {
  const fbcc = row?.fbcc;
  if (!fbcc) return null;
  if (fbcc.resultType === 'website_lead') return { text: 'Website lead (not used)', tone: 'muted', title: 'Meta optimizes this ad set for Website Leads. Those are never used here.' };
  if (FBCC_STATES.includes(fbcc.state)) {
    return { text: fbcc.conversion || 'Custom conversion', tone: fbcc.available ? 'ok' : 'muted', title: fbcc.available ? 'FB CC columns count this custom conversion.' : 'Meta reported no such custom conversion for this account.' };
  }
  return null;
}

// State totals row helper: dashboard.stateTotals.fbcc[state].windows[key] -> { leads, cpl } | null.
export function fbccStateCell(doc, state, key) {
  const entry = doc?.stateTotals?.fbcc?.[state];
  if (!entry || !entry.available) return null;
  const cell = entry.windows?.[key];
  return cell ? { leads: Number(cell.leads) || 0, cpl: cell.cpl == null ? null : Number(cell.cpl) } : null;
}
