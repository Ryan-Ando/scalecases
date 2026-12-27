import { scopedRows } from '../campaignScope.js';
import { customConversionCounts, resultIndicator } from './fbcc.js';

const FB_API = 'https://graph.facebook.com/v19.0';
const GAP_MS = 1000;
// Graph's max page size for these edges. Fewer calls come from combining windows, not a bigger page.
const PAGE_LIMIT = '500';
const ID_BATCH = 50;
// A filtered active account is about 5 calls. 10 leaves one extra insights page and one extra id batch.
// Four accounts at that budget fit the 40-call cycle ceiling.
export const PER_ACCOUNT_BUDGET = 10;
export const GLOBAL_CALL_CAP = 40;
const ACTIVE_FILTER = JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE'] }]);

export function readToken() {
  return process.env.MVA_FB_ACCESS_TOKEN || process.env.FB_ACCESS_TOKEN || '';
}

export function normalizeAccountId(id) {
  const trimmed = String(id || '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('act_') ? trimmed : `act_${trimmed}`;
}

export function adAccounts() {
  return (process.env.FB_AD_ACCOUNTS || '')
    .split(',')
    .map(normalizeAccountId)
    .filter(id => id && id !== 'act_');
}

// Allowlist wins. An id in the allowlist that is not on this server's token is skipped.
// An empty allowlist keeps every configured account.
export function selectAccounts(envAccounts, allowlist) {
  const allowed = [...new Set((allowlist || []).map(normalizeAccountId).filter(id => id && id !== 'act_'))];
  if (!allowed.length) return [...envAccounts];
  const configured = new Set(envAccounts.map(normalizeAccountId));
  return allowed.filter(id => configured.has(id));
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
  const views=row?.actions?.find?.(a=>a.action_type==='landing_page_view')?.value;
  return {
    spend: Number(row?.spend) || 0,
    impressions: Number(row?.impressions) || 0,
    uniqueClicks: row?.unique_inline_link_clicks == null ? null : Number(row.unique_inline_link_clicks) || 0,
    clicks: Number(row?.inline_link_clicks) || 0,
    metaLeads: metaResultCount(row) || 0,
    landing: views==null ? null : Number(views),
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
// `conversions` carries the per-state pixel custom conversions (FB CC leads, display only; see fbcc.js).
const ADSET_FIELDS = 'adset_id,adset_name,campaign_id,campaign_name,spend,impressions,inline_link_clicks,unique_inline_link_clicks,cpm,ctr,actions,cost_per_result,conversions';

function statusFilter(level) {
  const field = level === 'ad' ? 'ad.effective_status' : 'adset.effective_status';
  return JSON.stringify([{ field, operator: 'IN', value: ['ACTIVE'] }]);
}

function insightsUrl(account, token, level, windows) {
  const ranges = Object.values(windows).map(window => ({ since: window.start, until: window.end }));
  const params = new URLSearchParams({
    level,
    fields: level === 'ad' ? AD_FIELDS : ADSET_FIELDS,
    time_ranges: JSON.stringify(ranges),
    filtering: statusFilter(level),
    use_unified_attribution_setting: 'true',
    action_report_time: 'impression',
    access_token: token,
    limit: PAGE_LIMIT,
  });
  return `${FB_API}/${account}/insights?${params}`;
}

function activeAdsUrl(account, token) {
  const params = new URLSearchParams({
    fields: 'id,name,effective_status,adset_id,campaign_id,campaign{name},created_time,creative{thumbnail_url,effective_object_story_id}',
    filtering: ACTIVE_FILTER,
    access_token: token,
    limit: PAGE_LIMIT,
  });
  return `${FB_API}/${account}/ads?${params}`;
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
  // No per-window fallback. A rejected time_ranges call is one failure for this
  // account, not 4 extra calls that burn the budget.
  return client.paged(insightsUrl(account, token, level, windows), account);
}

export async function lookupIds(client, account, token, ids, fields) {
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

// All-status totals. No effective_status filter, so paused and deleted-but-delivered
// campaigns and ad sets still count. Two GETs per account (usually one page each):
//   1. level=campaign, time_ranges for d3/d5/d30 -> campaign spend per window.
//   2. level=adset, the d30 range only, ids only -> ad set -> campaign index for
//      Hyros leads credited to ad sets that are no longer active.
const TOTAL_WINDOWS = ['d3', 'd5', 'd30'];

function totalsUrl(account, token, level, windows, withConversions = false) {
  const ranges = Object.values(windows).map(window => ({ since: window.start, until: window.end }));
  const conversions = withConversions && level === 'campaign';
  const params = new URLSearchParams({
    level,
    fields: level === 'campaign' ? `campaign_id,campaign_name,spend${conversions ? ',conversions' : ''}` : 'adset_id,campaign_id,campaign_name',
    time_ranges: JSON.stringify(ranges),
    access_token: token,
    limit: PAGE_LIMIT,
  });
  if (conversions) {
    // Same attribution as the ad set insights (Ads Manager), for the FB CC state totals only.
    params.set('use_unified_attribution_setting', 'true');
    params.set('action_report_time', 'impression');
  }
  return `${FB_API}/${account}/insights?${params}`;
}

// withConversions (main refresh only): also read the display-only FB custom-conversion counts per
// campaign, in the same GET. The All-states totals path leaves it off, so its request is unchanged.
export async function pullTotals({ client, accounts, windows, token = readToken(), withConversions = false }) {
  const picked = Object.fromEntries(TOTAL_WINDOWS.filter(key => windows?.[key]).map(key => [key, windows[key]]));
  const campaigns = [];
  const adsets = [];
  const unavailable = [];
  for (const account of accounts) {
    try {
      const rows = await client.paged(totalsUrl(account, token, 'campaign', picked, withConversions), account);
      const byId = new Map();
      for (const row of scopedRows(account, rows)) {
        const key = windowKey(row, picked);
        if (!key || !row.campaign_id) continue;
        if (!byId.has(row.campaign_id)) {
          byId.set(row.campaign_id, { id: row.campaign_id, name: row.campaign_name || '', accountId: account, spend: {} });
        }
        byId.get(row.campaign_id).spend[key] = Number(row.spend) || 0;
        if (withConversions) {
          const item = byId.get(row.campaign_id);
          item.conversions = item.conversions || {};
          item.conversions[key] = customConversionCounts(row);
        }
      }
      const indexRows = picked.d30
        ? await client.paged(totalsUrl(account, token, 'adset', { d30: picked.d30 }), account)
        : [];
      const seen = new Set();
      for (const row of scopedRows(account, indexRows)) {
        if (!row.adset_id || seen.has(row.adset_id)) continue;
        seen.add(row.adset_id);
        adsets.push({ id: row.adset_id, campaignId: row.campaign_id || '', accountId: account });
        if (row.campaign_id && !byId.has(row.campaign_id)) {
          byId.set(row.campaign_id, { id: row.campaign_id, name: row.campaign_name || '', accountId: account, spend: {} });
        }
      }
      campaigns.push(...byId.values());
    } catch (error) {
      const reason = unavailableReason(error);
      console.error(`[mva] totals unavailable: ${account}: ${reason}`);
      unavailable.push({ account, reason });
    }
  }
  return { campaigns, adsets, unavailable, windows: Object.keys(picked) };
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
      const adEdge = await client.paged(activeAdsUrl(account, token), account);
      const activeAds = scopedRows(account, adEdge).filter(row => row && row.effective_status === 'ACTIVE');
      const adInsights = activeAds.length ? await insightRows(client, account, token, 'ad', windows) : [];
      // The extra ranges are batched with the existing ad set read. They let
      // the learning lab measure incremental spend across Pacific midnight.
      const setWindows = windows.complete && windows.d3 ? {
        ...windows,
        today: { start: windows.d3.end, end: windows.d3.end },
        yesterday: { start: windows.complete.end, end: windows.complete.end },
      } : windows;
      const adsetInsights = activeAds.length ? await insightRows(client, account, token, 'adset', setWindows) : [];
      const localAdMetrics = new Map();
      const localAdsetMetrics = new Map();
      for (const row of scopedRows(account, adInsights)) {
        const key = windowKey(row, windows);
        if (!key || !row.ad_id) continue;
        if (!localAdMetrics.has(row.ad_id)) localAdMetrics.set(row.ad_id, {});
        localAdMetrics.get(row.ad_id)[key] = insightMetrics(row);
      }
      const localFbcc = new Map();
      for (const row of scopedRows(account, adsetInsights)) {
        const key = windowKey(row, setWindows);
        if (!key || !row.adset_id) continue;
        if (!localAdsetMetrics.has(row.adset_id)) localAdsetMetrics.set(row.adset_id, {});
        localAdsetMetrics.get(row.adset_id)[key] = insightMetrics(row);
        // Display-only FB custom-conversion counts, kept apart from metrics so no decision reads them.
        if (!localFbcc.has(row.adset_id)) localFbcc.set(row.adset_id, {});
        localFbcc.get(row.adset_id)[key] = { counts: customConversionCounts(row), indicator: resultIndicator(row) };
      }
      const adsetIds = [...new Set(activeAds.map(row => row.adset_id))];
      const campaignIds = [...new Set(activeAds.map(row => row.campaign_id))];
      const adsetRows = await lookupIds(client, account, token, adsetIds, 'id,name,status,effective_status,campaign_id,daily_budget,created_time,updated_time');
      const campaignRows = await lookupIds(client, account, token, campaignIds, 'id,name,status,effective_status,daily_budget,lifetime_budget,updated_time');
      const localAds = activeAds.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, adsetId: row.adset_id,
        campaignId: row.campaign_id, createdTime: row.created_time || null,
        post: row.creative?.effective_object_story_id || null, thumbnailUrl: row.creative?.thumbnail_url || null, metrics: {}, accountId: account,
      }));
      const localAdsets = adsetRows.filter(row => row.effective_status === 'ACTIVE').map(row => ({
        id: row.id, name: row.name, status: row.effective_status, campaignId: row.campaign_id, createdTime: row.created_time || null, metrics: {}, accountId: account,
        // For the Hypotheses change log only (budgets, configured status) and the display-only FB CC columns.
        configuredStatus: row.status || null,
        // Ad set lifetime budgets are not read (none exist on these accounts); CBO lifetime budgets are, on the campaign.
        dailyBudget: moneyFromMinor(row.daily_budget),
        fbccRaw: localFbcc.get(row.id) || null,
      }));
      const localCampaigns = campaignRows.filter(row => row.effective_status === 'ACTIVE').map(row => ({
        id: row.id, name: row.name, status: row.effective_status, accountId: account,
        configuredStatus: row.status || null,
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
  const used = client.accountCalls ? client.accountCalls() : {};
  const detail = Object.entries(used).map(([id, count]) => `${id}=${count}`).join(' ');
  console.log(`[mva] meta calls total=${client.calls?.() ?? 0}${detail ? ` ${detail}` : ''}`);
  return { campaigns, adsets, ads, unavailable, partial: null, succeeded, accountCounts, calls: client.calls() };
}

export async function californiaRows(client,campaigns,window){
  const rows=[];
  for(const account of new Set(campaigns.map(c=>c.accountId))){
    const ids=campaigns.filter(c=>c.accountId===account).map(c=>c.id);
    const params=new URLSearchParams({level:'adset',fields:'adset_id,campaign_id,spend,actions',
      filtering:JSON.stringify([{field:'campaign.id',operator:'IN',value:ids}]),
      time_range:JSON.stringify({since:window.start,until:window.end}),
      access_token:readToken(),limit:PAGE_LIMIT});
    const response=await client.get(FB_API+'/'+account+'/insights?'+params,account);
    if(response.paging?.next||!Array.isArray(response.data))throw Error('Partial study');
    rows.push(...response.data.filter(r=>ids.includes(r.campaign_id)&&Number(r.spend)>0));
  }
  return rows;
}
