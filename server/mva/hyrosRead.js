import { stateFromStage } from './stateTotals.js';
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

export const HYROS_CYCLE_CAP = 360;
export const HYROS_LIST_PAGES = 20;
export const HYROS_ACCOUNT_CLICKS = 100;

function adsetFromTags(tags) {
  for (const tag of tags || []) {
    const text = String(tag || '');
    if (!text.startsWith('@')) continue;
    const match = text.match(/-(\d{8,})$/);
    if (match) return match[1];
  }
  return '';
}

export function adsetIdFromLead(lead) {
  return lead?.lastSource?.adSource?.adSourceId || adsetFromTags(lead?.tags) || lead?.firstSource?.adSource?.adSourceId || '';
}

export function buildIdIndex(ads, adsets, campaigns) {
  const adIds = {}, adsetIds = {}, campaignIds = {};
  for (const ad of ads || []) {
    if (ad.accountId && ad.id) adIds[ad.id] = ad.accountId;
    if (ad.accountId && ad.adsetId) adsetIds[ad.adsetId] = ad.accountId;
    if (ad.accountId && ad.campaignId) campaignIds[ad.campaignId] = ad.accountId;
  }
  for (const row of adsets || []) if (row.accountId && row.id) adsetIds[row.id] = row.accountId;
  for (const row of campaigns || []) if (row.accountId && row.id) campaignIds[row.id] = row.accountId;
  return { adIds, adsetIds, campaignIds };
}

export function accountForLead(lead, index) {
  const adsetId = adsetIdFromLead(lead);
  return (adsetId && index?.adsetIds?.[adsetId]) || '';
}

export function accountForClicks(clicks, index) {
  for (const click of clicks || []) {
    const normalized = click?.parsedParameters || click?.trackedUrl ? normalizeClick(click) : click;
    if (normalized?.adId && index?.adIds?.[normalized.adId]) return index.adIds[normalized.adId];
    if (normalized?.adsetId && index?.adsetIds?.[normalized.adsetId]) return index.adsetIds[normalized.adsetId];
  }
  return '';
}

export function orderBySpend(accounts, rows) {
  const spend = Object.fromEntries(accounts.map(id => [id, 0]));
  for (const row of rows || []) {
    if (!row?.accountId || spend[row.accountId] == null) continue;
    spend[row.accountId] += Number(row.metrics?.d3?.spend) || 0;
  }
  return [...accounts].sort((a, b) => spend[b] - spend[a] || a.localeCompare(b));
}

function young(record, now, days) {
  if (!record?.creationDate) return false;
  const created = new Date(`${record.creationDate}T12:00:00Z`).getTime();
  return now.getTime() - created < days * 24 * 60 * 60 * 1000;
}

function needsClicks(record, now, days) {
  if (!record?.fetchedAt) return true;
  return young(record, now, days);
}

export function createHyrosClient({ fetch: doFetch = globalThis.fetch, key = process.env.HYROS_API_KEY || '', callCap = HYROS_CYCLE_CAP } = {}) {
  let calls = 0;
  async function get(pathAndQuery) {
    if (!key) throw new Error('Hyros key is not configured');
    if (calls >= callCap) throw new Error(`Hyros call cap (${callCap}) reached`);
    calls += 1;
    return getJson(doFetch, key, pathAndQuery);
  }
  return { get, calls: () => calls };
}

export async function listLeadPage(client, fromDate, toDate, pageId = '') {
  const params = new URLSearchParams({ fromDate, toDate, pageSize: '100' });
  if (pageId) params.set('pageId', pageId);
  const body = await client.get(`leads?${params}`);
  return {
    leads: Array.isArray(body?.result) ? body.result : [],
    nextPageId: body?.nextPageId || '',
  };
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

function blankCursor(fromDate, toDate) {
  return { fromDate, toDate, listPageId: '', listDone: false, pending: {}, unclassified: [] };
}

function cacheMap(cache) {
  return new Map((cache?.leads || []).map(lead => [lead.id, lead]));
}

function remember(map, lead) {
  const id = String(lead?.email || lead?.id || '').toLowerCase();
  if (!id) return null;
  const existing = map.get(id) || { id, clicks: null, fetchedAt: '', accountId: '' };
  existing.creationDate = lead.creationDate || leadFromApi(lead, []).creationDate || existing.creationDate || '';
  // Hyros state (current stage name). Only used to place unattributed leads in state totals.
  const state = stateFromStage(lead);
  if (state) existing.state = state;
  map.set(id, existing);
  return existing;
}

async function clickPages(client, email, budget) {
  const clicks = [];
  let pageId = '';
  let used = 0;
  let capped = false;
  for (let page = 0; page < 20 && used < budget; page++) {
    const params = new URLSearchParams({ email, pageSize: '50' });
    if (pageId) params.set('pageId', pageId);
    let body;
    try {
      body = await client.get(`leads/clicks?${params}`);
    } catch (error) {
      if (/call cap/i.test(error.message || '')) return { clicks, used, capped: true };
      throw error;
    }
    used += 1;
    if (!Array.isArray(body?.result)) break;
    clicks.push(...body.result);
    pageId = body.nextPageId || '';
    if (!pageId) break;
    if (used >= budget) capped = true;
  }
  return { clicks, used, capped };
}

export async function advanceHyros({
  client, accounts, index, cache, now = new Date(), fromDate, toDate,
  listBudget = HYROS_LIST_PAGES, accountBudget = HYROS_ACCOUNT_CLICKS, cycleCap = HYROS_CYCLE_CAP,
  refetchDays = 2, onProgress,
}) {
  const map = cacheMap(cache);
  let calls = 0;
  const cursor = cache?.cursor?.fromDate === fromDate && cache?.cursor?.toDate === toDate
    ? { pending: {}, unclassified: [], ...cache.cursor }
    : blankCursor(fromDate, toDate);
  cursor.pending = cursor.pending || {};
  for (const account of accounts) cursor.pending[account] = cursor.pending[account] || [];
  const statuses = Object.fromEntries(accounts.map(account => [account, {
    status: cursor.pending[account].length || !cursor.listDone ? 'pending' : 'ready',
    calls: 0, pending: cursor.pending[account].length,
  }]));
  const spent = Object.fromEntries(accounts.map(account => [account, 0]));

  const snapshot = () => ({
    cache: { leads: [...map.values()], cursor },
    calls, statuses,
  });
  const progress = () => { if (onProgress) onProgress(snapshot()); };

  while (!cursor.listDone && calls < cycleCap && calls < listBudget) {
    let page;
    try {
      page = await listLeadPage(client, fromDate, toDate, cursor.listPageId);
    } catch (error) {
      if (/call cap/i.test(error.message || '')) break;
      throw error;
    }
    calls += 1;
    for (const lead of page.leads) {
      const record = remember(map, lead);
      if (!record) continue;
      const account = accountForLead(lead, index);
      if (account && accounts.includes(account)) record.accountId = record.accountId || account;
      const bucket = record.accountId && accounts.includes(record.accountId) ? record.accountId : '';
      if (!needsClicks(record, now, refetchDays)) continue;
      const queue = bucket ? cursor.pending[bucket] : cursor.unclassified;
      if (!queue.includes(record.id)) queue.push(record.id);
    }
    cursor.listPageId = page.nextPageId || '';
    cursor.listDone = !cursor.listPageId;
    if (!page.leads.length && !page.nextPageId) cursor.listDone = true;
  }

  async function drain(ids, account) {
    const queue = ids;
    while (queue.length && spent[account] < accountBudget && calls < cycleCap) {
      const id = queue[0];
      const record = map.get(id);
      if (!record || !needsClicks(record, now, refetchDays)) { queue.shift(); continue; }
      const room = Math.min(accountBudget - spent[account], cycleCap - calls);
      const fetched = await clickPages(client, id, room);
      calls += fetched.used;
      spent[account] += fetched.used;
      statuses[account].calls += fetched.used;
      if (fetched.capped && !fetched.clicks.length && fetched.used === 0) break;
      if (!fetched.clicks.length && fetched.used === 0) break;
      record.clicks = fetched.clicks.map(normalizeClick);
      const found = accountForClicks(record.clicks, index);
      if (found && accounts.includes(found)) record.accountId = found;
      if (fetched.capped) break;
      record.fetchedAt = now.toISOString();
      queue.shift();
    }
    statuses[account].pending = queue.length + (cursor.listDone ? 0 : 1);
    statuses[account].status = queue.length || !cursor.listDone ? 'partial' : 'ready';
    if (!queue.length && cursor.listDone) statuses[account].status = 'ready';
  }

  for (const account of accounts) {
    await drain(cursor.pending[account], account);
    progress();
    if (calls >= cycleCap) break;
  }

  if (cursor.unclassified.length && calls < cycleCap) {
    spent['*'] = 0;
    statuses['*'] = { status: 'pending', calls: 0, pending: cursor.unclassified.length };
    await drain(cursor.unclassified, '*');
    const moved = [];
    for (const id of [...cursor.unclassified]) {
      const record = map.get(id);
      if (record?.accountId && accounts.includes(record.accountId)) moved.push(id);
    }
    cursor.unclassified = cursor.unclassified.filter(id => !moved.includes(id));
    statuses['*'].pending = cursor.unclassified.length;
    statuses['*'].status = cursor.unclassified.length || !cursor.listDone ? 'partial' : 'ready';
  }
  // The cycle cap can end the run before the unclassified queue is touched. Still report it,
  // or the dashboard would call Hyros complete while those leads are missing.
  if (cursor.unclassified.length && !statuses['*']) {
    statuses['*'] = { status: 'pending', calls: 0, pending: cursor.unclassified.length };
  }

  for (const account of accounts) {
    const pending = (cursor.pending[account] || []).length;
    statuses[account].pending = pending;
    if (!cursor.listDone || pending) statuses[account].status = calls ? 'partial' : 'pending';
    else statuses[account].status = 'ready';
  }
  progress();
  return snapshot();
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
