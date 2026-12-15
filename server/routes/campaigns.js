// Campaign grid for the "Campaigns" home-screen widget (Scriptable) and any other client:
// every campaign that spent in the last 30 days, with Meta spend and Hyros Last Click leads
// for 3, 5 and 30 Pacific days, its active ad sets and ads, and an on/off switch per
// campaign, ad set and ad.
//
// Reads: DATA_DIR/mva-bot/dashboard.json, rebuilt by the MVA scheduler every two hours
// (7,9,...,23 PT). No Meta or Hyros call is made for a read, so the grid is at most two hours old.
// Writes: POST /status sets status=ACTIVE|PAUSED on a Meta object with FB_WRITE_TOKEN (the
// unpublished app's ads_management token, same as the Telegram "kill N" command). Each change is
// remembered in DATA_DIR/campaign-status.json so the grid shows it until the next dashboard rebuild.
//
// Lives outside server/mva on purpose: that module must never hold a write token
// (tests/mva-isolation.test.js).
import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { extractBrand, extractState } from '../mva/creatives.js';
import { mvaRoot, readJson, writeJson } from '../mva/store.js';

const FB_API = 'https://graph.facebook.com/v19.0';
export const WINDOW_KEYS = ['d3', 'd5', 'd30'];
export const LEVELS = ['campaign', 'adset', 'ad'];
export const STATUSES = ['ACTIVE', 'PAUSED'];
// A remembered change older than this is dropped even if no dashboard rebuild happened.
export const OVERRIDE_TTL_MS = 36 * 3600 * 1000;
export const HISTORY_CAP = 500;

export function statusFile(dataDir = process.env.DATA_DIR || './data') {
  return path.join(dataDir, 'campaign-status.json');
}

export function readStatusFile(file = statusFile()) {
  const doc = readJson(file, null);
  return { overrides: doc?.overrides && typeof doc.overrides === 'object' ? doc.overrides : {}, history: Array.isArray(doc?.history) ? doc.history : [] };
}

export function rememberStatus({ file = statusFile(), id, level, status, name, campaignName, at = new Date().toISOString(), ip = '' }) {
  const doc = readStatusFile(file);
  doc.overrides[id] = { level, status, at, name: name || '', campaignName: campaignName || '' };
  doc.history.push({ id, level, status, at, name: name || '', campaignName: campaignName || '', ip: ip || '' });
  if (doc.history.length > HISTORY_CAP) doc.history = doc.history.slice(-HISTORY_CAP);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, doc);
  return doc;
}

function cell(spend = 0, leads = 0, metaLeads = 0) {
  return { spend: Math.round((Number(spend) || 0) * 100) / 100, leads: Number(leads) || 0, metaLeads: Number(metaLeads) || 0, cpl: null };
}

function finish(c) {
  c.spend = Math.round(c.spend * 100) / 100;
  c.cpl = c.leads > 0 ? Math.round((c.spend / c.leads) * 100) / 100 : null;
  return c;
}

function add(target, w) {
  target.spend += Number(w?.spend) || 0;
  target.leads += Number(w?.hyrosLeads) || 0;
  target.metaLeads += Number(w?.metaLeads) || 0;
}

function fromWindows(windows) {
  const out = {};
  for (const key of WINDOW_KEYS) {
    const c = cell();
    add(c, windows?.[key]);
    out[key] = finish(c);
  }
  return out;
}

// Remembered switch changes newer than the dashboard, and younger than the TTL, win over the
// dashboard's status. Older ones are ignored: the next rebuild already reflects them.
function liveOverrides(overrides, generatedAt, now) {
  const since = generatedAt ? Date.parse(generatedAt) : 0;
  const out = {};
  for (const [id, o] of Object.entries(overrides || {})) {
    const at = Date.parse(o?.at || '');
    if (!Number.isFinite(at) || at <= since || now - at > OVERRIDE_TTL_MS) continue;
    if (!STATUSES.includes(o.status)) continue;
    out[id] = o;
  }
  return out;
}

// dashboard: the MVA dashboard.json. Its `adsets` are the ACTIVE ad sets with ACTIVE ads;
// `stateTotals.campaigns` are all-status campaign totals (paused and ended ad sets included).
export function buildGrid(dashboard, { overrides = {}, now = Date.now() } = {}) {
  if (!dashboard?.generatedAt) return { ok: false, generatedAt: null, windows: null, goals: {}, campaigns: [], note: 'No dashboard yet. The MVA scheduler builds it every two hours from 7 AM PT.' };
  const live = liveOverrides(overrides, dashboard.generatedAt, now);
  const totals = dashboard.stateTotals?.campaigns || {};
  const byId = new Map();
  const ensure = (id, name, accountId) => {
    if (!byId.has(id)) {
      byId.set(id, {
        id, name: name || '', accountId: accountId || '', state: extractState(name) || null, brand: extractBrand(name),
        status: 'OFF', cbo: false, dailyBudget: null, lifetimeBudget: null, adsets: [], _sum: Object.fromEntries(WINDOW_KEYS.map(k => [k, cell()])),
      });
    }
    const c = byId.get(id);
    if (!c.name && name) { c.name = name; c.state = extractState(name) || null; c.brand = extractBrand(name); }
    if (!c.accountId && accountId) c.accountId = accountId;
    return c;
  };

  for (const row of dashboard.adsets || []) {
    if (!row?.campaignId) continue;
    const campaign = ensure(row.campaignId, row.campaignName, row.accountId);
    const ads = (row.ads || []).map(ad => ({
      id: ad.id, name: ad.name || '', status: ad.status || 'ACTIVE', createdTime: ad.createdTime || null,
      thumbnailUrl: ad.thumbnailUrl || null, ...fromWindows(ad.windows),
    }));
    const adset = {
      id: row.id, name: row.name || '', status: row.status || 'ACTIVE', createdTime: row.createdTime || null,
      dailyBudget: row.cbo ? null : (row.dailyBudget ?? null), action: row.action || null, reason: row.reason || null,
      ...fromWindows(row.windows), ads,
    };
    campaign.adsets.push(adset);
    for (const key of WINDOW_KEYS) add(campaign._sum[key], row.windows?.[key]);
    if (row.cbo) { campaign.cbo = true; campaign.dailyBudget = row.dailyBudget ?? campaign.dailyBudget; campaign.lifetimeBudget = row.lifetimeBudget ?? campaign.lifetimeBudget; }
    else if (row.dailyBudget != null) campaign.dailyBudget = (campaign.dailyBudget || 0) + Number(row.dailyBudget);
  }

  for (const [id, t] of Object.entries(totals)) {
    const campaign = ensure(id, t.name, t.accountId);
    campaign._totals = t;
  }

  const campaigns = [];
  for (const c of byId.values()) {
    const windows = {};
    for (const key of WINDOW_KEYS) {
      // All-status totals (paused ad sets included) when the dashboard has them; else the active sum.
      const t = c._totals?.[key];
      const w = t ? cell(t.spend, t.hyrosLeads, c._sum[key].metaLeads) : cell(c._sum[key].spend, c._sum[key].leads, c._sum[key].metaLeads);
      // Hyros can credit a paused ad set; never show fewer leads than the active ad sets carry.
      if (t && c._sum[key].leads > w.leads) w.leads = c._sum[key].leads;
      windows[key] = finish(w);
    }
    const anyActive = c.adsets.some(a => /^ACTIVE$/i.test(a.status));
    const status = anyActive ? 'ACTIVE' : 'OFF';
    const out = {
      id: c.id, name: c.name, accountId: c.accountId, state: c.state, brand: c.brand, status, cbo: c.cbo,
      dailyBudget: c.dailyBudget, lifetimeBudget: c.lifetimeBudget, goal: c.state && dashboard.goals ? dashboard.goals[c.state] ?? null : null,
      ...windows,
      adsets: c.adsets.sort((a, b) => b.d3.spend - a.d3.spend || b.d30.spend - a.d30.spend),
    };
    applyOverrides(out, live);
    if (WINDOW_KEYS.some(k => out[k].spend > 0 || out[k].leads > 0) || out.adsets.length) campaigns.push(out);
  }
  campaigns.sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || b.d3.spend - a.d3.spend || b.d30.spend - a.d30.spend || a.name.localeCompare(b.name));

  const windows = Object.fromEntries(WINDOW_KEYS.map(k => [k, dashboard.windows?.[k] || null]));
  return {
    ok: true,
    generatedAt: dashboard.generatedAt,
    windows,
    goals: dashboard.goals || {},
    campaigns,
    pending: Object.values(live).length,
    note: 'Meta spend, all statuses, with Hyros Last Click leads credited to the campaign\'s ad sets. Pacific days ending today. Rebuilt every two hours.',
  };
}

function applyOverrides(campaign, live) {
  const own = live[campaign.id];
  if (own) campaign.status = own.status === 'PAUSED' ? 'PAUSED' : 'ACTIVE';
  campaign.changedAt = own?.at || null;
  for (const adset of campaign.adsets) {
    const o = live[adset.id];
    if (o) adset.status = o.status;
    adset.changedAt = o?.at || null;
    if (campaign.status === 'PAUSED' && adset.status === 'ACTIVE') adset.status = 'CAMPAIGN_PAUSED';
    for (const ad of adset.ads) {
      const a = live[ad.id];
      if (a) ad.status = a.status;
      ad.changedAt = a?.at || null;
      if (/PAUSED/.test(adset.status) && ad.status === 'ACTIVE') ad.status = adset.status === 'PAUSED' ? 'ADSET_PAUSED' : adset.status;
    }
  }
  if (own && own.status === 'ACTIVE' && campaign.status === 'ACTIVE' && !campaign.adsets.length) campaign.status = 'ACTIVE';
}

// Finds the names behind an id so the history reads well, and whether the grid knows the id.
export function describe(grid, id) {
  for (const c of grid.campaigns || []) {
    if (c.id === id) return { known: true, level: 'campaign', name: c.name, campaignName: c.name };
    for (const s of c.adsets) {
      if (s.id === id) return { known: true, level: 'adset', name: s.name, campaignName: c.name };
      for (const a of s.ads) if (a.id === id) return { known: true, level: 'ad', name: a.name, campaignName: c.name };
    }
  }
  return { known: false, level: null, name: '', campaignName: '' };
}

// Public (keyless) callers get at most this many changes per window, process-wide.
export const PUBLIC_RATE = { max: 40, windowMs: 10 * 60 * 1000 };
const publicHits = [];
export function publicRateOk(now = Date.now(), rate = PUBLIC_RATE) {
  while (publicHits.length && now - publicHits[0] > rate.windowMs) publicHits.shift();
  if (publicHits.length >= rate.max) return false;
  publicHits.push(now);
  return true;
}

// One status change: validation, the Meta write, the memory file. Shared by the logged-in
// route and the public widget route. Returns { code, body } for the HTTP answer.
export async function changeStatus({ id, level, status, grid, file = statusFile(), now = Date.now(), fetch: doFetch = globalThis.fetch, token, ip = '', knownOnly = false }) {
  id = String(id || '').trim();
  level = String(level || '').trim();
  status = String(status || '').trim().toUpperCase();
  if (!/^\d{1,30}$/.test(id)) return { code: 400, body: { ok: false, error: 'id must be a Meta object id' } };
  if (!LEVELS.includes(level)) return { code: 400, body: { ok: false, error: 'level must be campaign, adset or ad' } };
  if (!STATUSES.includes(status)) return { code: 400, body: { ok: false, error: 'status must be ACTIVE or PAUSED' } };
  const names = describe(grid, id);
  if (knownOnly && !names.known) return { code: 404, body: { ok: false, error: 'That id is not in the current grid' } };
  if (names.known && names.level !== level) level = names.level;
  try {
    await setMetaStatus({ id, status, fetch: doFetch, token });
  } catch (error) {
    console.warn('[campaigns] status change failed', id, status, error.message);
    return { code: 502, body: { ok: false, error: error.message } };
  }
  rememberStatus({ file, id, level, status, at: new Date(now).toISOString(), name: names.name, campaignName: names.campaignName, ip });
  console.log(`[campaigns] ${status} ${level} ${id} ${names.name} [${names.campaignName}]${ip ? ' from ' + ip : ''}`);
  return { code: 200, body: { ok: true, id, level, status, name: names.name, campaignName: names.campaignName } };
}

function publicError(message) {
  return String(message || 'unknown error').replace(/access_token=[^&\s]+/gi, 'access_token=redacted').slice(0, 300);
}

export async function setMetaStatus({ id, status, fetch: doFetch = globalThis.fetch, token = process.env.FB_WRITE_TOKEN || process.env.FB_ACCESS_TOKEN }) {
  if (!token) throw new Error('FB_WRITE_TOKEN is not configured');
  const r = await doFetch(`${FB_API}/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ status, access_token: token }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await r.json().catch(() => ({}));
  if (!body?.success) {
    const msg = body?.error?.message || JSON.stringify(body).slice(0, 160);
    const perm = /permission|#200|#10\b|requires/i.test(msg);
    throw new Error(perm ? 'The write token (FB_WRITE_TOKEN) lacks ads_management on this ad account' : publicError(msg));
  }
  return true;
}

export function currentGrid({ root = () => mvaRoot(), file = () => statusFile(), now = () => Date.now() } = {}) {
  return buildGrid(readJson(path.join(root(), 'dashboard.json'), null), { overrides: readStatusFile(file()).overrides, now: now() });
}

export function createCampaignsRouter({
  root = () => mvaRoot(), file = () => statusFile(), now = () => Date.now(),
  fetch: doFetch = globalThis.fetch, token = () => process.env.FB_WRITE_TOKEN || process.env.FB_ACCESS_TOKEN,
} = {}) {
  const router = Router();
  const grid = () => currentGrid({ root, file, now });

  // GET /api/campaigns/grid
  router.get('/grid', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(grid());
  });

  // GET /api/campaigns/history -> the switch changes made from here, newest last
  router.get('/history', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ history: readStatusFile(file()).history });
  });

  // POST /api/campaigns/status { id, level: campaign|adset|ad, status: ACTIVE|PAUSED }
  router.post('/status', async (req, res) => {
    const { code, body } = await changeStatus({ ...(req.body || {}), grid: grid(), file: file(), now: now(), fetch: doFetch, token: token(), ip: (req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip });
    res.status(code).json(body);
  });

  return router;
}

export default createCampaignsRouter();
