const FB_API = 'https://graph.facebook.com/v19.0';
const GAP_MS = 1000;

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

export function createMetaClient({ fetch: doFetch = globalThis.fetch, token = readToken(), callCap = 40, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const queue = [];
  let running = false;
  let calls = 0;
  let nextAt = 0;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        try {
          if (!token) throw new Error('Meta read token is not configured');
          if (calls >= callCap) throw new Error(`Meta call cap (${callCap}) reached`);
          const wait = nextAt - Date.now();
          if (wait > 0) await sleep(wait);
          calls += 1;
          const response = await doFetch(job.url, { method: 'GET' });
          const body = await response.json();
          if (body?.error) throw new Error(body.error.message || 'Meta error');
          job.resolve(body);
        } catch (error) {
          job.reject(error);
        } finally {
          nextAt = Date.now() + GAP_MS;
        }
      }
    } finally {
      running = false;
      if (queue.length) drain();
    }
  }

  function get(url) {
    return new Promise((resolve, reject) => {
      queue.push({ url, resolve, reject });
      drain();
    });
  }

  async function paged(url) {
    const rows = [];
    let page = url;
    while (page) {
      const body = await get(page);
      rows.push(...(body.data || []));
      page = body.paging?.next || null;
    }
    return rows;
  }

  return { get, paged, calls: () => calls };
}

function insightsUrl(account, token, level, window) {
  const fields = level === 'ad'
    ? 'ad_id,ad_name,adset_id,campaign_id,campaign_name,spend,impressions,inline_link_clicks,unique_inline_link_clicks,cpm,ctr,actions,cost_per_result'
    : 'adset_id,adset_name,campaign_id,campaign_name,spend,impressions,inline_link_clicks,unique_inline_link_clicks,cpm,ctr,actions,cost_per_result';
  const params = new URLSearchParams({
    level,
    fields,
    time_range: JSON.stringify({ since: window.start, until: window.end }),
    use_unified_attribution_setting: 'true',
    action_report_time: 'impression',
    access_token: token,
    limit: '500',
  });
  return `${FB_API}/${account}/insights?${params}`;
}

export async function pullMeta({ client, accounts, windows, token = readToken() }) {
  const failedAccounts = [];
  const campaigns = [];
  const adsets = [];
  const ads = [];
  const adMetrics = new Map();
  const adsetMetrics = new Map();

  for (const account of accounts) {
    try {
      const [campaignRows, adsetRows, adRows] = await Promise.all([
        client.paged(`${FB_API}/${account}/campaigns?${new URLSearchParams({ fields: 'id,name,effective_status,daily_budget,lifetime_budget,updated_time', access_token: token, limit: '500' })}`),
        client.paged(`${FB_API}/${account}/adsets?${new URLSearchParams({ fields: 'id,name,effective_status,campaign_id,daily_budget,updated_time', access_token: token, limit: '500' })}`),
        client.paged(`${FB_API}/${account}/ads?${new URLSearchParams({ fields: 'id,name,effective_status,adset_id,campaign_id,created_time,creative{thumbnail_url}', access_token: token, limit: '500' })}`),
      ]);
      campaigns.push(...campaignRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status,
        dailyBudget: row.daily_budget == null ? null : Number(row.daily_budget) / 100,
        lifetimeBudget: row.lifetime_budget == null ? null : Number(row.lifetime_budget) / 100,
        updatedTime: row.updated_time || null,
      })));
      adsets.push(...adsetRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, campaignId: row.campaign_id, metrics: {},
      })));
      ads.push(...adRows.map(row => ({
        id: row.id, name: row.name, status: row.effective_status, adsetId: row.adset_id,
        campaignId: row.campaign_id, createdTime: row.created_time || null,
        thumbnailUrl: row.creative?.thumbnail_url || null, metrics: {},
      })));
      for (const [key, window] of Object.entries(windows)) {
        const adRowsInsights = await client.paged(insightsUrl(account, token, 'ad', window));
        const adsetRowsInsights = await client.paged(insightsUrl(account, token, 'adset', window));
        for (const insight of adRowsInsights) {
          if (!adMetrics.has(insight.ad_id)) adMetrics.set(insight.ad_id, {});
          adMetrics.get(insight.ad_id)[key] = insightMetrics(insight);
        }
        for (const insight of adsetRowsInsights) {
          if (!adsetMetrics.has(insight.adset_id)) adsetMetrics.set(insight.adset_id, {});
          adsetMetrics.get(insight.adset_id)[key] = insightMetrics(insight);
        }
      }
    } catch (error) {
      failedAccounts.push({ account, error: error.message });
    }
  }

  for (const ad of ads) ad.metrics = adMetrics.get(ad.id) || {};
  for (const adset of adsets) adset.metrics = adsetMetrics.get(adset.id) || {};
  return { campaigns, adsets, ads, failedAccounts, calls: client.calls() };
}
