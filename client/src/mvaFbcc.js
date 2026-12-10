// Display helpers for the FB custom-conversion ("FB CC") lead columns. Display only: the
// Kill/Watch/Keep action shown on each row comes from the server and uses Hyros leads only.
export const FBCC_STATES = ['TX', 'FL', 'CA'];
export const FBCC_NOTE = 'FB custom-conversion leads are display-only context; Kill/Watch/Keep uses Hyros only.';

// CA is website-leads-only (Levi, Dec 10, 2026): no FB custom conversion, only untrusted FB Website
// Leads. CA rows show this exact label in the FB CC columns and next to the state name, and never
// an FB count or CPL. Hardcoded here so the label shows even on a dashboard saved before this change.
export const WEBSITE_LEADS_ONLY_STATES = ['CA'];
export const WEBSITE_LEADS_ONLY_LABEL = 'website leads only — not used for decisions';

export function isWebsiteLeadsOnly(state) {
  return WEBSITE_LEADS_ONLY_STATES.includes(state);
}

// { leads, cpl } for one ad set row and window, or null for "—" (not TX/FL/CA, or no data).
export function fbccCell(row, key) {
  const fbcc = row?.fbcc;
  if (isWebsiteLeadsOnly(row?.state) || isWebsiteLeadsOnly(fbcc?.state) || fbcc?.leadSource === 'website-leads-only') return null;
  if (!fbcc || !FBCC_STATES.includes(fbcc.state) || !fbcc.available) return null;
  const cell = fbcc.windows?.[key];
  if (!cell) return null;
  return { leads: Number(cell.leads) || 0, cpl: cell.cpl == null ? null : Number(cell.cpl) };
}

// Small per-row tag: which result type the FB number is. Website Leads are labeled as not used.
export function fbccTag(row) {
  const fbcc = row?.fbcc;
  if (isWebsiteLeadsOnly(row?.state) || isWebsiteLeadsOnly(fbcc?.state) || fbcc?.leadSource === 'website-leads-only') {
    return { text: WEBSITE_LEADS_ONLY_LABEL, tone: 'muted', title: 'CA has no FB custom conversion, only FB Website Leads, which are untrusted. Hyros is the only lead source for decisions.' };
  }
  if (!fbcc) return null;
  if (fbcc.resultType === 'website_lead') return { text: 'Website lead (not used)', tone: 'muted', title: 'Meta optimizes this ad set for Website Leads. Those are never used here.' };
  if (FBCC_STATES.includes(fbcc.state)) {
    return { text: fbcc.conversion || 'Custom conversion', tone: fbcc.available ? 'ok' : 'muted', title: fbcc.available ? 'FB CC columns count this custom conversion.' : 'Meta reported no such custom conversion for this account.' };
  }
  return null;
}

// State totals row helper: dashboard.stateTotals.fbcc[state].windows[key] -> { leads, cpl } | null.
export function fbccStateCell(doc, state, key) {
  if (isWebsiteLeadsOnly(state)) return null;
  const entry = doc?.stateTotals?.fbcc?.[state];
  if (entry?.leadSource === 'website-leads-only') return null;
  if (!entry || !entry.available) return null;
  const cell = entry.windows?.[key];
  return cell ? { leads: Number(cell.leads) || 0, cpl: cell.cpl == null ? null : Number(cell.cpl) } : null;
}
