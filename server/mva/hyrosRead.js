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

export class HyrosHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HyrosHttpError';
    this.status = status;
  }
}

function errorDetail(body) {
  const message = body?.message;
  const text = Array.isArray(message) ? message.join('; ') : (message || body?.error || '');
  return String(text || '').slice(0, 160);
}

// Any non-200 answer, or a 200 whose body says ERROR, is an error. It is never read
// as an empty page. (An expired pageId comes back as HTTP 400, which the old code
// read as "end of list" and stopped listing after 20 pages.)
async function getJson(doFetch, key, pathAndQuery) {
  const response = await doFetch(`${HYROS_BASE}/${pathAndQuery}`, {
    method: 'GET',
    headers: { 'API-Key': key },
  });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  const status = typeof response?.status === 'number' ? response.status : null;
  const route = String(pathAndQuery).split('?')[0];
  if (response?.ok === false || (status != null && status !== 200)) {
    const detail = errorDetail(body);
    throw new HyrosHttpError(status, `Hyros ${route} HTTP ${status ?? 'error'}${detail ? `: ${detail}` : ''}`);
  }
  if (body?.result === 'ERROR') {
    const detail = errorDetail(body);
    throw new HyrosHttpError(status, `Hyros ${route} error${detail ? `: ${detail}` : ''}`);
  }
  return body;
}

// Cache layout version. v1 kept a list pageId between runs (it expires) and a
// "list done for the day" flag, stored raw creation timestamps, and saved failed
// click lookups as zero clicks. Bumping the version makes the first run after
// deploy re-list everything and re-check those records.
export const HYROS_CACHE_VERSION = 2;
// Per refresh. The 44-day join-date list is about 24 pages of 250 (Hyros's largest page),
// listed from the first page every run. Clicks are fetched 50 leads per call with
// /leads/clicks?leadIds=. Steady state is about 30 calls; the first run on an empty cache
// is about 24 + 117 + a few extra click pages. See report.md.
export const HYROS_CYCLE_CAP = 360;
export const HYROS_PAGE_SIZE = 250;
export const HYROS_LIST_PAGES = 60;
export const HYROS_CLICK_BATCH = 50;
// Most click calls one bucket (an ad account, or '*' for leads not tied to one yet)
// may take in a run. Buckets take turns one batch at a time, so no bucket starves.
export const HYROS_ACCOUNT_CLICKS = 150;
// Leads younger than refetchDays are re-checked for new clicks at most this often.
export const HYROS_RECHECK_HOURS = 6;
export const UNCLASSIFIED = '*';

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

// Pacific YYYY-MM-DD for a Hyros timestamp ("2026-12-07T14:45:15-08:00") or an
// already-normalized date. Rule L and the young-lead re-check compare these as strings.
export function ptDate(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? '' : isoDatePT(parsed);
}

function young(record, now, days) {
  const date = ptDate(record?.creationDate);
  if (!date) return false;
  const created = new Date(`${date}T12:00:00Z`).getTime();
  return now.getTime() - created < days * 24 * 60 * 60 * 1000;
}

function hasNextSteps(record) {
  return (record?.clicks || []).some(click => String(click?.trackedUrl || '').includes('/next-steps'));
}

// 'new' when clicks were never fetched (or the last lookup failed); 'recheck' when a
// young lead's clicks are older than recheckHours (sooner if it has no /next-steps yet).
export function clickNeed(record, now, { refetchDays = 2, recheckHours = HYROS_RECHECK_HOURS } = {}) {
  if (!record) return null;
  if (!record.fetchedAt) return 'new';
  if (!young(record, now, refetchDays)) return null;
  const age = (now.getTime() - new Date(record.fetchedAt).getTime()) / 3600000;
  if (Number.isNaN(age)) return 'recheck';
  const wait = hasNextSteps(record) ? recheckHours : Math.min(recheckHours, 2);
  return age >= wait ? 'recheck' : null;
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

// Server-side join-date filter (fromDate/toDate, inclusive PT dates), 250 per page.
// No stage filter: about 28% of leads have no stage, and the stage parameter has no
// "empty" value, so a stage-filtered list would drop them (see report.md).
export async function listLeadPage(client, fromDate, toDate, pageId = '') {
  const params = new URLSearchParams({ fromDate, toDate, pageSize: String(HYROS_PAGE_SIZE) });
  if (pageId) params.set('pageId', pageId);
  const body = await client.get(`leads?${params}`);
  if (!Array.isArray(body?.result)) throw new Error('Hyros leads: response has no result list');
  return {
    leads: body.result,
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

// Brings a cache from any earlier layout up to HYROS_CACHE_VERSION.
export function migrateCache(cache) {
  const version = Number(cache?.version) || 1;
  const leads = Array.isArray(cache?.leads) ? cache.leads.filter(row => row && row.id) : [];
  if (version >= HYROS_CACHE_VERSION) {
    return { version: HYROS_CACHE_VERSION, leads, list: cache?.list && typeof cache.list === 'object' ? cache.list : {} };
  }
  return {
    version: HYROS_CACHE_VERSION,
    leads: leads.map(row => {
      const out = { ...row, creationDate: ptDate(row.creationDate) };
      // v1 stored a failed /leads/clicks call as zero clicks. Look those up again.
      if (!Array.isArray(out.clicks) || out.clicks.length === 0) {
        out.clicks = null;
        out.fetchedAt = '';
      }
      return out;
    }),
    // v1's cursor (saved pageId, listDone) is dropped, so the next run lists everything.
    list: {},
  };
}

function remember(map, lead) {
  const email = String(lead?.email || '').trim().toLowerCase();
  const id = email || String(lead?.id || '').toLowerCase();
  if (!id) return null;
  const existing = map.get(id) || { id, clicks: null, fetchedAt: '', accountId: '' };
  if (email) existing.email = email;
  const hyrosId = String(lead?.id || '').trim();
  if (hyrosId) {
    const ids = new Set(Array.isArray(existing.hyrosIds) ? existing.hyrosIds : []);
    ids.add(hyrosId);
    existing.hyrosIds = [...ids];
  }
  existing.creationDate = ptDate(lead?.creationDate || lead?.dateAdded) || ptDate(existing.creationDate);
  // Hyros state (current stage name). Only used to place unattributed leads in state totals.
  const state = stateFromStage(lead);
  if (state) existing.state = state;
  map.set(id, existing);
  return existing;
}

const quoteList = values => values.map(value => `"${String(value).replace(/"/g, '')}"`).join(',');

// All click pages for up to 50 Hyros lead ids, within `budget` calls. An error is
// returned, not swallowed, so the caller leaves those leads pending instead of saving
// zero clicks. capped: the budget ran out before the last page.
async function clickBatch(client, leadIds, budget) {
  const clicks = [];
  let pageId = '';
  let used = 0;
  for (let page = 0; page < 40; page++) {
    if (used >= budget) return { clicks, used, capped: true };
    const params = new URLSearchParams({ leadIds: quoteList(leadIds), pageSize: String(HYROS_PAGE_SIZE) });
    if (pageId) params.set('pageId', pageId);
    let body;
    try {
      body = await client.get(`leads/clicks?${params}`);
    } catch (error) {
      return { clicks, used, error };
    }
    used += 1;
    if (!Array.isArray(body?.result)) {
      return { clicks, used, error: new Error('Hyros leads/clicks: response has no result list') };
    }
    clicks.push(...body.result);
    pageId = body.nextPageId || '';
    if (!pageId) return { clicks, used, capped: false };
  }
  return { clicks, used, capped: true };
}

// A 429, a 5xx, a network failure or our own call cap ends the click phase for this
// run; other 4xx answers only fail that one batch.
function stopsRun(error) {
  if (/call cap/i.test(error?.message || '')) return true;
  const status = Number(error?.status);
  if (!status) return true;
  return status === 429 || status >= 500;
}

function inWindowDate(date, fromDate, toDate) {
  return !date || ((!fromDate || date >= fromDate) && (!toDate || date <= toDate));
}

export async function advanceHyros({
  client, accounts, index, cache, now = new Date(), fromDate, toDate,
  listBudget = HYROS_LIST_PAGES, accountBudget = HYROS_ACCOUNT_CLICKS, cycleCap = HYROS_CYCLE_CAP,
  refetchDays = 2, recheckHours = HYROS_RECHECK_HOURS, onProgress,
}) {
  const base = migrateCache(cache);
  const map = new Map(base.leads.map(lead => [lead.id, lead]));
  const buckets = [...accounts, UNCLASSIFIED];
  const bucketOf = record => (record?.accountId && accounts.includes(record.accountId) ? record.accountId : UNCLASSIFIED);
  const nowIso = now.toISOString();
  let calls = 0;
  const spent = Object.fromEntries(buckets.map(id => [id, 0]));
  const failed = Object.fromEntries(buckets.map(id => [id, 0]));

  // 1. The whole list, from page one, every run. No pageId is kept between runs.
  const run = { startedAt: nowIso, fromDate, toDate, pages: 0, listed: 0, complete: false, error: null };
  const listed = new Set();
  let pageId = '';
  for (;;) {
    if (run.pages >= listBudget || calls >= cycleCap) {
      run.error = `list stopped after ${run.pages} pages (budget)`;
      break;
    }
    let page;
    try {
      page = await listLeadPage(client, fromDate, toDate, pageId);
    } catch (error) {
      run.error = String(error?.message || error).slice(0, 200);
      break;
    }
    calls += 1;
    run.pages += 1;
    for (const lead of page.leads) {
      const record = remember(map, lead);
      if (!record) continue;
      listed.add(record.id);
      const account = accountForLead(lead, index);
      if (account && accounts.includes(account) && !accounts.includes(record.accountId)) record.accountId = account;
    }
    pageId = page.nextPageId;
    if (!pageId) { run.complete = true; break; }
  }
  run.listed = listed.size;
  if (run.complete) {
    // Records that fell out of the window (and are no longer listed) are dropped.
    for (const [id, record] of map) {
      if (!listed.has(id) && record.creationDate && fromDate && record.creationDate < fromDate) map.delete(id);
    }
  }
  const list = run.complete
    ? { leadsThrough: run.startedAt, complete: true, pages: run.pages, listed: run.listed, at: nowIso, fromDate, toDate, error: null }
    : { ...(base.list || {}), complete: false, pages: run.pages, listed: run.listed, at: nowIso, fromDate, toDate, error: run.error };
  // An incomplete list keeps the previous complete list's leadsThrough time.
  if (!run.complete) list.leadsThrough = base.list?.leadsThrough || null;

  const statusesNow = () => {
    const out = {};
    for (const bucket of buckets) {
      let pending = 0;
      let recheck = 0;
      for (const record of map.values()) {
        if (bucketOf(record) !== bucket || !inWindowDate(record.creationDate, fromDate, toDate)) continue;
        const need = clickNeed(record, now, { refetchDays, recheckHours });
        if (need === 'new') pending += 1;
        else if (need === 'recheck') recheck += 1;
      }
      let status = 'ready';
      if (!run.complete || pending > 0) status = spent[bucket] > 0 ? 'partial' : 'pending';
      out[bucket] = { status, calls: spent[bucket], pending, recheck, failed: failed[bucket] };
    }
    return out;
  };
  const snapshot = () => ({
    cache: { version: HYROS_CACHE_VERSION, leads: [...map.values()], list },
    calls, statuses: statusesNow(), list,
  });
  const progress = () => { if (onProgress) onProgress(snapshot()); };
  progress();

  // 2. Click lookups. New leads first (newest first), then young-lead re-checks.
  // Buckets take turns one lead at a time, each up to accountBudget calls.
  const queues = Object.fromEntries(buckets.map(id => [id, { new: [], recheck: [] }]));
  for (const record of map.values()) {
    if (!inWindowDate(record.creationDate, fromDate, toDate)) continue;
    const need = clickNeed(record, now, { refetchDays, recheckHours });
    if (need) queues[bucketOf(record)][need].push(record);
  }
  for (const bucket of buckets) {
    queues[bucket].new.sort((a, b) => String(b.creationDate || '').localeCompare(String(a.creationDate || '')));
    queues[bucket].recheck.sort((a, b) => String(a.fetchedAt || '').localeCompare(String(b.fetchedAt || '')));
  }
  let stopped = null;
  let done = 0;
  const takeBatch = (queue) => {
    const batch = [];
    let idCount = 0;
    while (queue.length) {
      const record = queue[0];
      const size = Array.isArray(record.hyrosIds) ? Math.min(record.hyrosIds.length, HYROS_CLICK_BATCH) : 0;
      if (batch.length && idCount + size > HYROS_CLICK_BATCH) break;
      queue.shift();
      // Without a Hyros lead id (not listed this run) it waits for the next run.
      if (!size) continue;
      batch.push(record);
      idCount += size;
    }
    return batch;
  };
  for (const kind of ['new', 'recheck']) {
    let moved = true;
    while (moved && !stopped) {
      moved = false;
      for (const bucket of buckets) {
        if (stopped || calls >= cycleCap) break;
        const queue = queues[bucket][kind];
        if (!queue.length || spent[bucket] >= accountBudget) continue;
        const batch = takeBatch(queue);
        moved = true;
        if (!batch.length) continue;
        const byLeadId = new Map();
        const byEmail = new Map();
        const ids = [];
        for (const record of batch) {
          for (const leadId of record.hyrosIds.slice(0, HYROS_CLICK_BATCH)) { byLeadId.set(leadId, record); ids.push(leadId); }
          if (record.email) byEmail.set(record.email, record);
        }
        const room = Math.min(accountBudget - spent[bucket], cycleCap - calls);
        const fetched = await clickBatch(client, ids, room);
        calls += fetched.used;
        spent[bucket] += fetched.used;
        if (fetched.error) {
          failed[bucket] += batch.length;
          if (stopsRun(fetched.error)) stopped = String(fetched.error.message || fetched.error).slice(0, 200);
          continue;
        }
        if (fetched.capped) continue;
        const grouped = new Map(batch.map(record => [record, []]));
        for (const click of fetched.clicks) {
          const owner = byLeadId.get(String(click?.leadId || '')) || byEmail.get(String(click?.email || '').toLowerCase());
          if (owner) grouped.get(owner).push(click);
        }
        for (const [record, clicks] of grouped) {
          record.clicks = clicks.map(normalizeClick);
          record.fetchedAt = nowIso;
          const found = accountForClicks(record.clicks, index);
          if (found && accounts.includes(found)) record.accountId = found;
          done += 1;
        }
        if (done % 500 < batch.length) progress();
      }
      if (calls >= cycleCap) break;
    }
    if (calls >= cycleCap) break;
  }
  if (stopped) list.clickError = stopped;
  progress();
  return snapshot();
}

// One summary for the dashboard, the status file and the UI. complete is true only when
// this run listed every lead in the window and no lead is waiting for its clicks.
export function hyrosSummary(statuses, list) {
  const rows = statuses && typeof statuses === 'object' ? Object.values(statuses) : [];
  const pending = rows.reduce((sum, row) => sum + (Number(row?.pending) || 0), 0);
  const listComplete = list?.complete === true;
  const ready = rows.length > 0 && rows.every(row => row?.status === 'ready');
  return {
    complete: listComplete && ready && pending === 0,
    pending,
    listComplete,
    listedLeads: Number(list?.listed) || 0,
    listPages: Number(list?.pages) || 0,
    leadsThrough: list?.leadsThrough || null,
    listError: list?.error || null,
    clickError: list?.clickError || null,
  };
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
