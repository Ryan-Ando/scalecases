import { isoDatePT } from './time.js';

const HYROS_BASE = 'https://api.hyros.com/v1/api/v1.0';

export function hyrosAccounts() {
  return (process.env.HYROS_AD_ACCOUNTS || '')
    .split(',')
    .map(item => item.trim().replace(/^act_/, ''))
    .filter(Boolean);
}

export function normalizeClick(click) {
  const params = click?.parsedParameters || {};
  const adId = params.h_ad_id || params.ad_id || '';
  const adsetId = params.fbc_id || click?.adSpendId || '';
  const facebook = !!(params.fbclid || adId || adsetId || /facebook/i.test(`${click?.source || ''} ${click?.adSource || ''}`));
  let date = '';
  if (click?.date) {
    const parsed = new Date(click.date);
    if (!Number.isNaN(parsed.getTime())) date = isoDatePT(parsed);
  }
  return { date, trackedUrl: click?.trackedUrl || '', adId, adsetId, facebook };
}

export function leadFromApi(lead, clicks) {
  const created = lead?.creationDate || lead?.dateAdded || '';
  const createdAt = created ? new Date(created) : null;
  return {
    id: lead?.email ? String(lead.email).toLowerCase() : String(lead?.id || ''),
    creationDate: createdAt && !Number.isNaN(createdAt.getTime()) ? isoDatePT(createdAt) : '',
    clicks: (clicks || []).map(normalizeClick),
  };
}

async function getJson(doFetch, key, pathAndQuery) {
  const response = await doFetch(`${HYROS_BASE}/${pathAndQuery}`, {
    method: 'GET',
    headers: { 'API-Key': key },
  });
  return response.json();
}

export function createHyrosClient({ fetch: doFetch = globalThis.fetch, key = process.env.HYROS_API_KEY || '', callCap = 400 } = {}) {
  let calls = 0;
  async function get(pathAndQuery) {
    if (!key) throw new Error('Hyros key is not configured');
    if (calls >= callCap) throw new Error(`Hyros call cap (${callCap}) reached`);
    calls += 1;
    return getJson(doFetch, key, pathAndQuery);
  }
  return { get, calls: () => calls };
}

export async function listLeads(client, fromDate, toDate) {
  const leads = [];
  let pageId = '';
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ fromDate, toDate, pageSize: '100' });
    if (pageId) params.set('pageId', pageId);
    const body = await client.get(`leads?${params}`);
    if (!Array.isArray(body?.result)) break;
    leads.push(...body.result);
    pageId = body.nextPageId || '';
    if (!pageId) break;
  }
  return leads;
}

export async function listClicks(client, email) {
  const clicks = [];
  let pageId = '';
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ email, pageSize: '50' });
    if (pageId) params.set('pageId', pageId);
    const body = await client.get(`leads/clicks?${params}`);
    if (!Array.isArray(body?.result)) break;
    clicks.push(...body.result);
    pageId = body.nextPageId || '';
    if (!pageId) break;
  }
  return clicks;
}

export function revenueFromRow(row) {
  const revenue = row?.revenue ?? row?.totalRevenue ?? row?.sales ?? null;
  return {
    id: String(row?.id || ''),
    revenue: revenue == null ? null : Number(revenue) || 0,
    cost: row?.cost == null ? null : Number(row.cost) || 0,
  };
}

export async function listRevenue(client, accountId, window) {
  const rows = [];
  let pageId = '';
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({
      startDate: window.start,
      endDate: window.end,
      level: 'facebook_ad',
      attributionModel: 'last_click',
      fields: 'revenue,cost,sales',
      isAdAccountId: 'true',
      ids: accountId,
    });
    if (pageId) params.set('pageId', pageId);
    const body = await client.get(`attribution?${params}`);
    if (!Array.isArray(body?.result)) break;
    rows.push(...body.result.map(revenueFromRow));
    pageId = body.nextPageId || '';
    if (!pageId) break;
  }
  return rows;
}
