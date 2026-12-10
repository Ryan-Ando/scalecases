// Facebook custom-conversion ("FB CC") leads: a second, DISPLAY-ONLY lead source for TX and FL.
// CA is website-leads-only (Levi, Dec 10, 2026, 1:42 PM PT): CA has no Facebook custom conversion,
// only FB Website Leads, which are untrusted. CA never gets an FB count or CPL; its FB CC cells
// carry the label "website leads only — not used for decisions" instead.
//
// Levi trusts Facebook's per-state custom conversion for these three states and has zero trust in
// Facebook "Website Leads" (offsite_conversion.fb_pixel_lead / "lead" / onsite_web_lead results).
// Website Leads are never read here, not even as a fallback.
//
// Display only: nothing in actions.js, metrics.js or any Kill/Watch/Scale/Keep decision reads these
// numbers. attachFbcc() runs after assembleDashboard() has already made every call, and only adds
// new `fbcc` fields next to the Hyros ones. Hyros stays the only lead source for decisions.
// tests/mva-fbcc.test.js asserts that (decisions are identical with and without FB CC data, and
// the decision modules never mention fbcc).
//
// Which conversion is "the" lead one, per state (checked Dec 10, 2026):
//   * The ad sets' own result type (cost_per_result indicator from the Meta insights the server
//     already pulls) names a per-state pixel custom conversion, reported in the insights
//     `conversions` field: "conversions:offsite_conversion.fb_pixel_custom.<state>" (CLAUDE.md:
//     "campaign results are per-state custom conversions"). In the Dec 7-10 adset rows (read-only
//     /api/facebook/daily pull): 201 TX ad sets (Zemsky act_...1709) used
//     fb_pixel_custom.tx, 88 FL ad sets (B2C PPL act_...2560) used fb_pixel_custom.fl.
//   * CA (Accident Connect act_...8242): all 115 CA ad sets optimize for Website Leads
//     (actions:offsite_conversion.fb_pixel_lead). Levi confirmed CA is website-leads-only: it has
//     no custom conversion. CA is listed with mode 'website-leads-only' and no action types, so even
//     if Meta ever reported a CA custom conversion it would not be counted or shown.
//   * GET /act_<id>/customconversions returned no custom-conversion objects (offsite_conversion.custom.<id>)
//     for these accounts in the Dec 6 audit, so there are no numeric IDs to pin. If one is created
//     later, add its "offsite_conversion.custom.<id>" to actionTypes.
import { extractState } from './creatives.js';

export const FBCC_STATES = {
  TX: { account: 'act_758516163121709', accountName: 'Zemsky', name: 'tx', actionTypes: ['offsite_conversion.fb_pixel_custom.tx'], verified: true },
  FL: { account: 'act_1125965718442560', accountName: 'B2C PPL', name: 'fl', actionTypes: ['offsite_conversion.fb_pixel_custom.fl'], verified: true },
  CA: { account: 'act_398928359758242', accountName: 'Accident Connect', name: 'ca', actionTypes: [], mode: 'website-leads-only', verified: false },
};

// Exact label shown on CA rows (Levi, Dec 10, 2026).
export const WEBSITE_LEADS_ONLY_LABEL = 'website leads only — not used for decisions';
export const isWebsiteLeadsOnly = (state) => FBCC_STATES[state]?.mode === 'website-leads-only';

export const FBCC_WINDOWS = ['d5', 'd3', 'd30'];
export const FBCC_NOTE = 'FB custom-conversion leads are display-only context; Kill/Watch/Keep uses Hyros only.';

// Never used for anything. Listed so the guard below can refuse them.
export const WEBSITE_LEAD_TYPES = new Set([
  'offsite_conversion.fb_pixel_lead', 'lead', 'onsite_web_lead', 'offsite_lead_add_20_s_calls',
  'onsite_conversion.lead', 'onsite_conversion.lead_grouped',
]);

export function isCustomConversionType(type) {
  const text = String(type || '');
  return !WEBSITE_LEAD_TYPES.has(text)
    && (/^offsite_conversion\.fb_pixel_custom\.[^.]+$/.test(text) || /^offsite_conversion\.custom\.\d+$/.test(text));
}

// The custom-conversion counts in one Meta insights row: { <action_type>: count } from the
// `conversions` field (where Meta reports pixel custom conversions) and, for numeric custom
// conversion objects, `actions`. Website Lead types are dropped.
export function customConversionCounts(row) {
  const out = {};
  for (const list of [row?.conversions, row?.actions]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const type = item?.action_type;
      if (!isCustomConversionType(type) || out[type] != null) continue;
      out[type] = parseInt(item.value, 10) || 0;
    }
  }
  return out;
}

export function resultIndicator(row) {
  return Array.isArray(row?.cost_per_result) ? (row.cost_per_result[0]?.indicator || null) : null;
}

// What Meta optimizes / reports as "Results" for the ad set: custom conversion, website lead, other.
export function resultTypeOf(indicator) {
  const type = String(indicator || '').replace(/^(conversions|actions):/, '');
  if (!type) return { kind: 'unknown', type: null };
  if (isCustomConversionType(type)) return { kind: 'custom', type };
  if (WEBSITE_LEAD_TYPES.has(type)) return { kind: 'website_lead', type };
  return { kind: 'other', type };
}

function stateCount(counts, cfg) {
  if (!counts) return 0;
  return cfg.actionTypes.reduce((sum, type) => sum + (Number(counts[type]) || 0), 0);
}

function reported(counts, cfg) {
  return Boolean(counts) && cfg.actionTypes.some(type => counts[type] != null);
}

function cell(spend, leads) {
  return { leads, spend, cpl: leads > 0 ? spend / leads : null };
}

// Adds display-only FB CC fields to a finished dashboard. Never touches action/reason/killIds.
// adsets: meta.adsets (each may carry fbccRaw: { d3: { counts, indicator }, ... }).
// totals: pullTotals output (campaigns may carry conversions: { d3: counts, ... }).
export function attachFbcc(dashboard, { adsets = [], totals = null } = {}) {
  if (!dashboard || !Array.isArray(dashboard.adsets)) return dashboard;
  const rawById = new Map(adsets.map(adset => [adset.id, adset.fbccRaw || null]));
  const available = {};
  for (const [state, cfg] of Object.entries(FBCC_STATES)) {
    if (isWebsiteLeadsOnly(state)) { available[state] = false; continue; }
    available[state] = adsets.some(adset => adset.fbccRaw && FBCC_WINDOWS.some(key => reported(adset.fbccRaw[key]?.counts, cfg)))
      || (totals?.campaigns || []).some(row => row.conversions && FBCC_WINDOWS.some(key => reported(row.conversions[key], cfg)));
  }
  for (const row of dashboard.adsets) {
    const raw = rawById.get(row.id) || null;
    const indicator = raw ? (raw.d3?.indicator || raw.d5?.indicator || raw.d30?.indicator || null) : null;
    const result = resultTypeOf(indicator);
    const cfg = FBCC_STATES[row.state];
    const wlo = Boolean(cfg) && isWebsiteLeadsOnly(row.state);
    const fbcc = {
      state: cfg ? row.state : null,
      available: Boolean(cfg && !wlo && available[row.state]),
      leadSource: cfg ? (wlo ? 'website-leads-only' : 'custom-conversion') : null,
      label: wlo ? WEBSITE_LEADS_ONLY_LABEL : null,
      conversion: cfg && !wlo ? `Custom conversion: ${cfg.name}` : null,
      resultType: result.kind,
      resultIndicator: result.type,
      tag: wlo ? WEBSITE_LEADS_ONLY_LABEL : (result.kind === 'website_lead' ? 'Website lead (not used)' : (cfg ? `Custom conversion: ${cfg.name}` : null)),
      windows: {},
    };
    for (const key of FBCC_WINDOWS) {
      const spend = Number(row.windows?.[key]?.spend) || 0;
      fbcc.windows[key] = fbcc.available ? cell(spend, stateCount(raw?.[key]?.counts, cfg)) : null;
    }
    row.fbcc = fbcc;
  }
  if (dashboard.stateTotals && Array.isArray(dashboard.stateTotals.states)) {
    const byState = {};
    for (const [state, cfg] of Object.entries(FBCC_STATES)) {
      const totalsRow = dashboard.stateTotals.states.find(item => item.state === state);
      const haveTotals = Boolean(totals?.campaigns?.some(item => item.conversions));
      const wlo = isWebsiteLeadsOnly(state);
      const entry = {
        state, conversion: wlo ? null : `Custom conversion: ${cfg.name}`, available: !wlo && available[state] && haveTotals,
        leadSource: wlo ? 'website-leads-only' : 'custom-conversion', label: wlo ? WEBSITE_LEADS_ONLY_LABEL : null, windows: {},
      };
      for (const key of FBCC_WINDOWS) {
        let leads = 0;
        for (const campaign of wlo ? [] : (totals?.campaigns || [])) {
          if (extractState(campaign.name || '') !== state) continue;
          leads += stateCount(campaign.conversions?.[key], cfg);
        }
        const spend = Number(totalsRow?.[key]?.spend) || 0;
        entry.windows[key] = entry.available ? cell(spend, leads) : null;
      }
      byState[state] = entry;
    }
    dashboard.stateTotals.fbcc = byState;
  }
  dashboard.fbcc = {
    note: FBCC_NOTE,
    states: Object.fromEntries(Object.entries(FBCC_STATES).map(([state, cfg]) => [state, {
      account: cfg.account, accountName: cfg.accountName, conversion: isWebsiteLeadsOnly(state) ? null : cfg.name, actionTypes: cfg.actionTypes, available: available[state],
      leadSource: isWebsiteLeadsOnly(state) ? 'website-leads-only' : 'custom-conversion', label: isWebsiteLeadsOnly(state) ? WEBSITE_LEADS_ONLY_LABEL : null,
    }])),
  };
  return dashboard;
}
