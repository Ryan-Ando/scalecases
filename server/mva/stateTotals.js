// State totals from all-status campaign spend and every Hyros lead.
// Spend: campaign-level insights with no status filter (pullTotals).
// Native SOURCE totals use Meta set ownership. Rule L remains a full-report
// fallback when native results are unavailable.
import { extractState } from './creatives.js';
import { attributionIndex, creditsForWindow } from './leads.js';

export const TOTAL_KEYS = ['d5', 'd3', 'd30'];
const US = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
export const NO_STATE = 'No state';

// Hyros keeps the lead's state as its current stage name (e.g. "TX").
export function stateFromStage(lead) {
  const name = String(lead?.currentStage?.name || lead?.stage || '').trim().toUpperCase();
  return US.has(name) ? name : '';
}

// Hyros fills in over several refreshes (per-account and unclassified call budgets).
// statuses is dashboard.hyros.byAccount: { <account or '*'>: { status, pending } }.
// Leads whose clicks are not fetched yet are missing from the lead counts, so CPL is high.
export function hyrosProgress(statuses) {
  const rows = statuses && typeof statuses === 'object' ? Object.entries(statuses) : [];
  if (!rows.length) return { known: false, partial: false, pending: 0, notReady: [] };
  const notReady = rows.filter(([, row]) => row?.status !== 'ready' || (Number(row?.pending) || 0) > 0).map(([key]) => key);
  const pending = rows.reduce((sum, [, row]) => sum + (Number(row?.pending) || 0), 0);
  return { known: true, partial: notReady.length > 0, pending, notReady };
}

function cell(spend, attributed, unattributed) {
  const hyrosLeads = attributed + unattributed;
  return { spend, attributedLeads: attributed, unattributedLeads: unattributed, hyrosLeads, cpl: hyrosLeads > 0 ? spend / hyrosLeads : null };
}

export function buildCampaignIndex({ campaigns = [], adsets = [], ads = [] } = {}) {
  const campaignById = new Map();
  for (const row of campaigns) {
    if (!row?.id) continue;
    const prior = campaignById.get(row.id) || {};
    campaignById.set(row.id, { ...prior, id: row.id, name: row.name || prior.name || '', accountId: row.accountId || prior.accountId || '' });
  }
  const adsetToCampaign = new Map();
  for (const row of adsets) if (row?.id && row.campaignId) adsetToCampaign.set(row.id, row.campaignId);
  const adToCampaign = new Map();
  for (const row of ads) if (row?.id && row.campaignId) adToCampaign.set(row.id, row.campaignId);
  return { campaignById, adsetToCampaign, adToCampaign };
}

function campaignFor(credit, index) {
  return (credit.adsetId && index.adsetToCampaign.get(credit.adsetId))
    || (credit.adId && index.adToCampaign.get(credit.adId))
    || '';
}

// totals: { campaigns: [{ id, name, accountId, spend: { d3, d5, d30 } }], adsets: [{ id, campaignId }], unavailable }
// active: { campaigns, adsets, ads } from the active pull, used only to widen the index.
export function computeStateTotals({ native, totals, active = {}, leads = [], windows, now = new Date(), hyros }) {
  const progress = hyrosProgress(native?.sets.size ? {} : hyros);
  const index = buildCampaignIndex({
    campaigns: [...(active.campaigns || []), ...(totals?.campaigns || [])],
    adsets: [...(active.adsets || []), ...(totals?.adsets || [])],
    ads: active.ads || [],
  });
  const owners = attributionIndex(active.ads, [...(active.adsets || []), ...(totals?.adsets || [])]);
  const stateOfLead = new Map();
  for (const lead of leads) {
    const id = lead?.id || lead?.email || '';
    if (id && !stateOfLead.has(id)) stateOfLead.set(id, lead.state || '');
  }

  const campaigns = {};
  const ensureCampaign = (id) => {
    if (!campaigns[id]) {
      const meta = index.campaignById.get(id) || { id, name: '', accountId: '' };
      campaigns[id] = { id, name: meta.name, accountId: meta.accountId, state: extractState(meta.name) || NO_STATE };
      for (const key of TOTAL_KEYS) campaigns[id][key] = { spend: 0, hyrosLeads: 0, cpl: null };
    }
    return campaigns[id];
  };
  for (const row of totals?.campaigns || []) {
    const item = ensureCampaign(row.id);
    for (const key of TOTAL_KEYS) item[key].spend += Number(row.spend?.[key]) || 0;
  }

  const unattributed = {};
  for (const key of TOTAL_KEYS) {
    unattributed[key] = { total: 0, noFacebookClick: 0, unmapped: 0, byState: {} };
    if (!windows?.[key]) continue;
    if (native?.sets.size) {
      // SOURCE already attributes each conversion. Never append personal click
      // credits or unmapped state estimates to the native report.
      for (const [setId, counts] of native.sets) {
        const campaignId = index.adsetToCampaign.get(setId);
        if (campaignId) ensureCampaign(campaignId)[key].hyrosLeads += counts[key];
      }
      for (const extra of native.extra || []) {
        if (extra.key !== key) continue;
        const bucket = unattributed[key];
        const state = extractState(extra.campaign || '') || NO_STATE;
        bucket.total += extra.count;
        bucket.unmapped += extra.count;
        bucket.byState[state] = (bucket.byState[state] || 0) + extra.count;
      }
      continue;
    }
    for (const credit of creditsForWindow(leads, windows[key], owners)) {
      const campaignId = campaignFor(credit, index);
      if (campaignId) {
        ensureCampaign(campaignId)[key].hyrosLeads += 1;
        continue;
      }
      const bucket = unattributed[key];
      bucket.total += 1;
      if (credit.adId || credit.adsetId) bucket.unmapped += 1; else bucket.noFacebookClick += 1;
      const state = stateOfLead.get(credit.id) || NO_STATE;
      bucket.byState[state] = (bucket.byState[state] || 0) + 1;
    }
  }

  const states = new Map();
  const ensureState = (state) => {
    if (!states.has(state)) states.set(state, Object.fromEntries(TOTAL_KEYS.map(key => [key, { spend: 0, attributed: 0, unattributed: 0 }])));
    return states.get(state);
  };
  for (const item of Object.values(campaigns)) {
    const acc = ensureState(item.state);
    for (const key of TOTAL_KEYS) {
      item[key].cpl = item[key].hyrosLeads > 0 ? item[key].spend / item[key].hyrosLeads : null;
      acc[key].spend += item[key].spend;
      acc[key].attributed += item[key].hyrosLeads;
    }
  }
  for (const key of TOTAL_KEYS) {
    for (const [state, n] of Object.entries(unattributed[key].byState)) ensureState(state)[key].unattributed += n;
  }

  const shape = (state, acc) => ({
    state,
    ...Object.fromEntries(TOTAL_KEYS.map(key => [key, cell(acc[key].spend, acc[key].attributed, acc[key].unattributed)])),
  });
  const rows = [...states.entries()]
    .map(([state, acc]) => shape(state, acc))
    .filter(row => TOTAL_KEYS.some(key => row[key].spend > 0 || row[key].hyrosLeads > 0))
    .sort((a, b) => b.d3.spend - a.d3.spend || b.d30.spend - a.d30.spend || a.state.localeCompare(b.state));
  const sum = Object.fromEntries(TOTAL_KEYS.map(key => [key, { spend: 0, attributed: 0, unattributed: 0 }]));
  for (const acc of states.values()) {
    for (const key of TOTAL_KEYS) {
      sum[key].spend += acc[key].spend;
      sum[key].attributed += acc[key].attributed;
      sum[key].unattributed += acc[key].unattributed;
    }
  }

  return {
    generatedAt: now.toISOString(),
    source: native?.sets.size ? 'Meta all-status spend / Hyros custom Last Click by matched ad set ID' : 'Campaign-level Meta spend, all statuses; Hyros Rule L leads, paused and deleted ad sets included',
    windows: Object.fromEntries(TOTAL_KEYS.filter(key => windows?.[key]).map(key => [key, windows[key]])),
    complete: !(totals?.unavailable || []).length && !progress.partial,
    hyrosPartial: progress.partial,
    hyrosPending: progress.pending,
    hyrosNotReady: progress.notReady,
    unavailableAccounts: (totals?.unavailable || []).map(item => item.account),
    states: rows,
    all: shape('All states', sum),
    campaigns,
    unattributed,
  };
}
