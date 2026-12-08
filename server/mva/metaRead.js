const FB_API = 'https://graph.facebook.com/v19.0';
const GAP_MS = 1000;
// Graph's max page size for these edges. Fewer calls come from combining windows, not a bigger page.
const PAGE_LIMIT = '500';
const ID_BATCH = 50;
// Two insight calls (all windows) plus id lookups. A full-library ads list was ~16 pages and ate the shared cap.
export const PER_ACCOUNT_BUDGET = 12;
export const GLOBAL_CALL_CAP = 80;

export function readToken() {
  return process.env.MVA_FB_ACCESS_TOKEN || process.env.FB_ACCESS_TOKEN || '';
}

export function adAccounts() {
  return (process.env.FB_AD_ACCOUNTS || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(id => (id.startsWith('act_') ? id : `act_${id}`));
}

export function metaResultCount(row) {
  const actions = row?.actions || [];
  const indicator = Array.isArray(row?.cost_per_result) ? row.cost_per_result[0]?.indicator : null;
  if (indicator) {
    const actionType = String(indicator).replace(/^(conversions|actions):/, '');
    const match = actions.find(action => action.action_type === actionType);
    return match ? parseInt(match.value, 10) || 0 : 0;
  }
  return null;
}

export function videoViewCount(row) {
  if (!Array.isArray(row?.actions)) return null;
  const match = row.actions.find(action => action.action_type === 'video_view');
  return match ? parseInt(match.value, 10) || 0 : 0;
}

export function insightMetrics(row) {
  return {
    spend: Number(row?.spend) || 0,
    impressions: Number(row?.impressions) || 0,
    uniqueClicks: row?.unique_inline_link_clicks == null ? null : Number(row.unique_inline_link_clicks) || 0,
    clicks: Number(row?.inline_link_clicks) || 0,
    metaLeads: metaResultCount(row) || 0,
    videoViews: videoViewCount(row),
  };
}

export function publicError(message) {
  return String(message || 'unknown error')
    .replace(/access_token=[^&\s]+/gi, 'access_token=redacted')
    .replace(/[\w.+-]+@[\w.-]+/g, '[redacted]')
    .slice(0, 300);
}

export function createMetaClient({
  fetch: doFetch = globalThis.fetch, token = readToken(), callCap = GLOBAL_CALL_CAP,
  perAccountBudget = PER_ACCOUNT_BUDGET, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const queue = [];
  let running = false;
  let calls = 0;
  let nextAt = 0;
  const accountCalls = {};

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        const acct = job.account || (String(job.url).match(/act_\d+/) || [''])[0];
        try {
          if (!token) throw new Error('Meta read token is not configured');
          if (acct && (accountCalls[acct] || 0) >= perAccountBudget) {
            throw Object.assign(new Error(`per-account call budget (${perAccountBudget}) reached`), { accountLimited: true });
          }
          if (calls >= callCap) {
            throw Object.assign(new Error(`Meta call cap (${callCap}) reached`), { accountLimited: true });
          }
          const wait = nextAt - Date.now();
          if (wait > 0) await sleep(wait);
          calls += 1;
          if (acct) accountCalls[acct] = (accountCalls[acct] || 0) + 1;
          job.sent = true;
          const response = await doFetch(job.url, { method: 'GET' });
          const body = await response.json();
          if (body?.error) throw new Error(body.error.message || 'Meta error');
          job.resolve(body);
        } catch (error) {
          job.reject(error);
        } finally {
          if (job.sent) nextAt = Date.now() + GAP_MS;
        }
      }
    } finally {
      running = false;
      if (queue.length) drain();
    }
  }

  function get(url, account) {
    return new Promise((resolve, reject) => {
      queue.push({ url, account, resolve, reject, sent: false });
      drain();
    });
  }

  async function paged(url, account) {
    const rows = [];
    let page = url;
    let pages = 0;
    while (page) {
      let body;
      try {
        body = await get(page, account);
      } catch (error) {
        error.partial = pages > 0;
        if (/call cap|call budget/i.test(error.message || '')) error.accountLimited = true;
        throw error;
      }
      pages += 1;
      rows.push(...(body.data || []));
      page = body.paging?.next || null;
    }
    return rows;
  }

  return { get, paged, calls: () => calls, accountCalls: () => ({ ...accountCalls }) };
}

const AD_FIELDS = 'ad_id,ad_name,adset_id,campaign_id,campaign_name,spend,impressions,inline_link_clicks,unique_inline_link_clicks,cpm,ctr,actions,cost_per_result';
const ADSET_FIELDS = 'adset_id,adset_name,campaign_id,campaign_name,spend,impressions,inline_link_clicks,unique_inline_link_clicks,cpm,ctr,actions,cost_per_result';

function insightsUrl(account, token, level, windows) {
  const ranges = Object.values(windows).map(window => ({ since: window.start, until: window.end }));
  const params = new URLSearchParams({
    level,
    fields: level === 'ad' ? AD_FIELDS : ADSET_FIELDS,
    time_ranges: JSON.stringify(ranges),
    use_unified_attribution_setting: 'true',
    action_report_time: 'impression',
    access_token: token,
    limit: PAGE_LIMIT,
  });
  return `${FB_API}/${account}/insights?${params}`;
}

function singleRangeUrl(account, token, level, window) {
  return insightsUrl(account, token, level, { only: window }).replace(
    /time_ranges=[^&]+/,
    `time_range=${encodeURIComponent(JSON.stringify({ since: window.start, until: window.end }))}`,
  );
}

function windowKey(row, windows) {
  const keys = Object.keys(windows);
  if (keys.length === 1) return keys[0];
  for (const [key, window] of Object.entries(windows)) {
    if (row.date_start === window.start && row.date_stop === window.end) return key;
  }
  return null;
}

async function insightRows(client, account, token, level, windows) {
  try {
    return await client.paged(insightsUrl(account, token, level, windows), account);
  } catch (error) {
    if (error.partial || error.accountLimited || Object.keys(windows).length < 2) throw error;
    if (!/time[_ ]range/i.test(error.message || '')) throw error;
    const rows = [];
    for (const window of Object.values(windows)) {
      const part = await client.paged(singleRangeUrl(account, token, level, window), account);
      rows.push(...part.map(row => ({ ...row, date_start: row.date_start || window.start, date_stop: row.date_stop || window.end })));
    }
    return rows;
  }
}

async function lookupIds(client, account, token, ids, fields) {
  const rows = [];
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += ID_BATCH) {
    const chunk = unique.slice(i, i + ID_BATCH);
    const params = new URLSearchParams({ ids: chunk.join(','), fields, access_token: token });
    const body = await client.get(`${FB_API}/?${params}`, account);
    for (const [id, row] of Object.entries(body || {})) {
      if (row && typeof row === 'object' && !row.error) rows.push({ ...row, id: row.id || id });
    }
  }
  return rows;
}

function unavailableReason(error) {
  const message = publicError(error.message);
  if (error.accountLimited || /call cap|call budget/i.test(message)) return `cap: ${message}`;
  if (error.partial) return `partial: ${message}`;
  return message;
}

function moneyFromMinor(value) {
  return value == null ? null : Number(value) / 100;
}

export async function pullMeta({ client, accounts, windows, token = readToken() }) {
  const unavailable = [];
  const campaigns = [];
  const adsets = [];
  const ads = [];
  const adMetrics = new Map();
  const adsetMetrics = new Map();
  const accountCounts = {};
  let succeeded = 0;

  for (const account of accounts) {
    try {
      const adInsights = await insightRows(client, account, token, 'ad', windows);
      const adsetInsights = await insightRows(client, account, token, 'adset', windows);
      const localAdMetrics = new Map();
      const localAdsetMetrics = new Map();
      for (const row of adInsights) {
        const key = windowKey(row, windows);
        if (!key || !row.ad_id) continue;
        if (!localAdMetrics.has(row.ad_id)) localAdMetrics.set(row.ad_id, {});
        localAdMetrics.get(row.ad_id)[key] = insightMetrics(row);
      }
      for (const row of adsetInsights) {
        const key = windowKey(row, windows);
        if (!key || !row.adset_id) continue;
        if (!localAdsetMetrics.has(row.adset_id)) localAdsetMetrics.set(row.adset_id, {});
        localAdsetMetrics.get(row.adset_id)[key] = insightMetrics(row);
      }
      const adIds = [...localAdMetrics.keys()];
      const adsetIds = [...new Set([...localAdsetMetrics.keys(), ...adInsights.map(row => row.adset_id)])];
      const campaignIds = [...new Set([...adInsights, ...adsetInsights].map(row => row.campaign_id))];
      const adRows = await lookupIds(client, account, token, adIds, 'id,name,effective_status,adset_id,campaign_id,created_time,creative{thumbnail_url}');
      const adsetRows = await lookupIds(client, account, token, adsetIds, 'id,name,effective_status,campaign_id,daily_budget,updated_time');
      const campaignRows = await lookupIds(client, account, token, campaignIds, 'id,name,effective_status,daily_budget,lifetime_budget,updated_time');
      const localAds = adRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, adsetId: row.adset_id,
        campaignId: row.campaign_id, createdTime: row.created_time || null,
        thumbnailUrl: row.creative?.thumbnail_url || null, metrics: {}, accountId: account,
      }));
      const localAdsets = adsetRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, campaignId: row.campaign_id, metrics: {}, accountId: account,
      }));
      const localCampaigns = campaignRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, accountId: account,
        dailyBudget: moneyFromMinor(row.daily_budget),
        lifetimeBudget: moneyFromMinor(row.lifetime_budget),
        updatedTime: row.updated_time || null,
      }));
      for (const [id, metrics] of localAdMetrics) adMetrics.set(id, metrics);
      for (const [id, metrics] of localAdsetMetrics) adsetMetrics.set(id, metrics);
      ads.push(...localAds);
      adsets.push(...localAdsets);
      campaigns.push(...localCampaigns);
      accountCounts[account] = localAdsets.length;
      succeeded += 1;
    } catch (error) {
      const reason = unavailableReason(error);
      console.error(`[mva] account unavailable: ${account}: ${reason}`);
      unavailable.push({ account, reason });
    }
  }

  for (const ad of ads) ad.metrics = adMetrics.get(ad.id) || {};
  for (const adset of adsets) adset.metrics = adsetMetrics.get(adset.id) || {};
  return { campaigns, adsets, ads, unavailable, partial: null, succeeded, accountCounts, calls: client.calls() };
}
