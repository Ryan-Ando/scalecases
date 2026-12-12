// Layout helpers for the Mva Ads Bot tab: campaigns grouped by ad account, and
// state-by-state CPL totals. Display only; everything is computed from the
// ad set rows the dashboard payload already sends.

// Account order Levi asked for: B2C PPL, then Zemsky, then Accident Connect.
export const ACCOUNT_ORDER = [
  { digits: '1125965718442560', name: 'B2C PPL' },
  { digits: '758516163121709', name: 'Zemsky' },
  { digits: '398928359758242', name: 'Accident Connect' },
];

const WINDOWS = [['d5', 'd5'], ['d3', 'd3'], ['d30', 'd30']];

function digitsOf(accountId) {
  return String(accountId || '').replace(/^act_/, '');
}

export function accountIndex(accountId) {
  const digits = digitsOf(accountId);
  const index = ACCOUNT_ORDER.findIndex(account => account.digits === digits);
  return index === -1 ? ACCOUNT_ORDER.length : index;
}

export function accountName(accountId) {
  const index = accountIndex(accountId);
  if (index < ACCOUNT_ORDER.length) return ACCOUNT_ORDER[index].name;
  const digits = digitsOf(accountId);
  return digits ? `Ad account ending ${digits.slice(-4)}` : 'Ad account not listed';
}

function amount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

// Sum spend and Hyros leads over the given rows for one window; CPL = spend / Hyros leads.
export function windowTotals(rows, key) {
  let spend = 0;
  let hyrosLeads = 0;
  for (const row of rows || []) {
    spend += amount(row?.windows?.[key]?.spend);
    hyrosLeads += amount(row?.windows?.[key]?.hyrosLeads);
  }
  return { spend, hyrosLeads, cpl: hyrosLeads > 0 ? spend / hyrosLeads : null };
}

export function totalsFor(rows) {
  const out = {};
  for (const [label] of WINDOWS) out[label] = windowTotals(rows, label);
  return out;
}

export function actionCounts(rows) {
  const counts = { Kill: 0, 'Cut 20%': 0, 'Scale hard': 0, Watch: 0, Scale: 0, Keep: 0 };
  for (const row of rows || []) {
    if (row?.action in counts) counts[row.action] += 1;
  }
  return counts;
}

// Group already-sorted rows into ad accounts (fixed account order) and, inside
// each account, campaigns. Rows inside a campaign keep the order they came in,
// so the current table sort is preserved within each block. Campaigns inside an
// account are ordered by 5D spend, high to low.
export function groupByAccountCampaign(rows) {
  const accounts = new Map();
  for (const row of rows || []) {
    const accountId = row.accountId || '';
    if (!accounts.has(accountId)) {
      accounts.set(accountId, { accountId, name: accountName(accountId), order: accountIndex(accountId), campaigns: new Map() });
    }
    const account = accounts.get(accountId);
    const campaignId = row.campaignId || row.campaignName || 'unknown';
    if (!account.campaigns.has(campaignId)) {
      account.campaigns.set(campaignId, {
        campaignId,
        campaignName: row.campaignName || String(campaignId),
        accountId,
        rows: [],
      });
    }
    account.campaigns.get(campaignId).rows.push(row);
  }

  return [...accounts.values()]
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map(account => {
      const campaigns = [...account.campaigns.values()].map(campaign => {
        const states = [...new Set(campaign.rows.map(row => row.state).filter(Boolean))].sort();
        return {
          ...campaign,
          states,
          totals: totalsFor(campaign.rows),
          counts: actionCounts(campaign.rows),
        };
      });
      campaigns.sort((a, b) => b.totals.d5.spend - a.totals.d5.spend
        || a.campaignName.localeCompare(b.campaignName));
      const allRows = campaigns.flatMap(campaign => campaign.rows);
      return {
        accountId: account.accountId,
        name: account.name,
        campaigns,
        adsetCount: allRows.length,
        totals: totalsFor(allRows),
      };
    });
}

// One row per state (every state present in the rows), sorted by 5D spend high
// to low, with the all-states combined row last.
export function stateTotals(rows) {
  const byState = new Map();
  for (const row of rows || []) {
    const state = row.state || 'No state';
    if (!byState.has(state)) byState.set(state, []);
    byState.get(state).push(row);
  }
  const states = [...byState.entries()]
    .map(([state, stateRows]) => ({ state, adsetCount: stateRows.length, ...totalsFor(stateRows) }))
    .sort((a, b) => b.d5.spend - a.d5.spend || a.state.localeCompare(b.state));
  const all = { state: 'All states', adsetCount: (rows || []).length, ...totalsFor(rows) };
  return { states, all };
}

// Prefer the server's all-status state totals (campaign-level spend, every Hyros
// lead). Falls back to summing live ad set rows only when the payload predates
// them, and says so through `source`.
export function stateTable(doc) {
  const server = doc?.stateTotals;
  if (server && Array.isArray(server.states) && server.all) {
    return {
      source: 'all',
      states: [...server.states].sort((a,b) => b.d5.spend - a.d5.spend),
      all: { ...server.all, state: 'All states' },
      unattributed: server.unattributed || {},
      complete: server.complete !== false,
      unavailableAccounts: server.unavailableAccounts || [],
      hyrosPartial: server.hyrosPartial === true,
      hyrosPending: Number(server.hyrosPending) || 0,
    };
  }
  const live = stateTotals(doc?.adsets || []);
  return { source: 'live', ...live, unattributed: {}, complete: true, unavailableAccounts: [], hyrosPartial: false, hyrosPending: 0 };
}

// All-status totals for one campaign (paused ad sets included), or null.
export function campaignAllStatus(doc, campaignId) {
  return doc?.stateTotals?.campaigns?.[campaignId] || null;
}
