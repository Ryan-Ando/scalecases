import { inScope, mixedAccount } from '../campaignScope.js';
// Hyros-only cost per lead by state: Hyros ad spend / Hyros Last Click custom
// leads, both read from the same Hyros SOURCE (ad set) report that nativeLeads
// uses for decisions. Meta is not consulted. Two windows: today (Pacific) and
// the last 5 Pacific days including today.
//
// Own cache file (DATA_DIR/mva-bot/hyros-state-cpl.json), own in-flight flag,
// own call budget. Never touches dashboard.json, leads.json or the schedule.
import path from 'path';
import { Router } from 'express';
import { loadConfig } from './config.js';
import { extractState } from './creatives.js';
import { base, leadsFromRow, reportRows } from './nativeLeads.js';
import { mvaRoot, readJson, writeJson } from './store.js';
import { isoDatePT, windowEndingToday } from './time.js';

export const FILE = 'hyros-state-cpl.json';
export const STALE_MS = 10 * 60 * 1000;
export const COOLDOWN_MS = 60 * 1000;
export const CALL_CAP = 200;
export const NO_STATE = 'No state';
export const WINDOW_KEYS = ['d1', 'd5'];

export function cplWindows(now = new Date()) {
  const today = isoDatePT(now);
  return { d1: { start: today, end: today, days: 1 }, d5: windowEndingToday(5, now) };
}

function cell() {
  return { spend: 0, leads: 0, cpl: null, sets: 0, spendMissing: 0 };
}

function finish(c) {
  c.spend = Math.round(c.spend * 100) / 100;
  c.cpl = c.leads > 0 ? c.spend / c.leads : null;
  return c;
}

// rows: Map(adSpendId -> { campaign, account, spend, spendField, <lead column>: n })
export function rollupByState(rows) {
  const states = {};
  const all = cell();
  let spendField = null;
  let fields = null;
  for (const row of rows.values()) {
    if (/^B2C (Term Life|MVA Test)$/i.test(row.account) && !inScope(mixedAccount,row.campaign)) continue;
    const state = extractState(row.campaign) || NO_STATE;
    const leads = leadsFromRow(row);
    const target = states[state] ||= cell();
    for (const c of [target, all]) {
      c.sets += 1;
      if (leads != null) c.leads += leads;
      if (row.spend == null) c.spendMissing += 1; else c.spend += row.spend;
    }
    spendField ||= row.spendField;
    fields ||= row.fields;
  }
  for (const key of Object.keys(states)) finish(states[key]);
  return { states, all: finish(all), spendField, fields };
}

export function buildResult(reports, windows, now = new Date(), goals = {}) {
  const byWindow = Object.fromEntries(WINDOW_KEYS.map(key => [key, rollupByState(reports[key])]));
  const names = new Set();
  for (const key of WINDOW_KEYS) for (const state of Object.keys(byWindow[key].states)) names.add(state);
  const states = [...names]
    .map(state => ({ state, ...Object.fromEntries(WINDOW_KEYS.map(key => [key, byWindow[key].states[state] || finish(cell())])) }))
    .sort((a, b) => b.d5.spend - a.d5.spend || a.state.localeCompare(b.state));
  const spendField = byWindow.d5.spendField || byWindow.d1.spendField;
  return {
    ok: true,
    generatedAt: now.toISOString(),
    source: 'Hyros SOURCE report, Last Click: Hyros ad spend / Hyros custom leads, grouped by the campaign state token',
    windows,
    goals,
    states,
    all: Object.fromEntries(WINDOW_KEYS.map(key => [key, byWindow[key].all])),
    spendField,
    spendAvailable: Boolean(spendField),
    rowFields: spendField ? null : (byWindow.d5.fields || byWindow.d1.fields || null),
  };
}

export function createRequest({ key = process.env.HYROS_API_KEY, callCap = CALL_CAP, deadlineMs = 180000, fetch: doFetch = globalThis.fetch } = {}) {
  let calls = 0;
  const deadline = Date.now() + deadlineMs;
  const request = async (p, data) => {
    if (++calls > callCap || Date.now() >= deadline) throw Error('Report budget exceeded');
    const r = await doFetch(base + p, {
      method: data ? 'POST' : 'GET', headers: { 'API-Key': key, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw Error('Hyros HTTP ' + r.status);
    return (await r.json()).result;
  };
  request.calls = () => calls;
  return request;
}

export function filePath(root = mvaRoot()) {
  return path.join(root, FILE);
}

let running = false;
let lastError = null;
let startedAt = null;

export const isRunning = () => running;

export async function runStateCpl({ now = new Date(), dir, request, wait } = {}) {
  if (running) return { ok: false, reason: 'already running' };
  if (!request && !process.env.HYROS_API_KEY) return { ok: false, error: 'HYROS_API_KEY is not configured' };
  running = true;
  startedAt = new Date().toISOString();
  const file = filePath(dir || mvaRoot());
  const previous = readJson(file, null);
  const req = request || createRequest();
  try {
    const windows = cplWindows(now);
    const reports = {};
    for (const key of WINDOW_KEYS) reports[key] = await reportRows(windows[key], 'SOURCE', req, wait);
    let goals = {};
    try { goals = loadConfig({ dir: dir || mvaRoot() }).goals || {}; } catch { /* goals are decoration */ }
    const result = { ...buildResult(reports, windows, now, goals), calls: req.calls ? req.calls() : null, lastRun: { at: now.toISOString(), ok: true, error: null } };
    writeJson(file, result);
    lastError = null;
    console.log(`[mva state-cpl] d1 ${result.all.d1.leads} leads / $${result.all.d1.spend}, d5 ${result.all.d5.leads} leads / $${result.all.d5.spend}, spend field ${result.spendField || 'none'}, ${result.calls} calls`);
    return result;
  } catch (error) {
    lastError = String(error.message || error).slice(0, 200);
    console.warn('[mva state-cpl] failed', lastError);
    try { writeJson(file, { ...(previous || { ok: false }), lastRun: { at: now.toISOString(), ok: false, error: lastError } }); } catch { /* best effort */ }
    return { ok: false, error: lastError };
  } finally {
    running = false;
  }
}

// GET  /api/mva/hyros-state-cpl          -> last result; starts a refresh when older than 10 min
// POST /api/mva/hyros-state-cpl/refresh  -> 202 started, 409 running, 429 inside the cooldown
// The last result, and a background refresh when it is older than staleMs. Used by the
// logged-in route and by the keyed widget route.
export function snapshot({ run = () => runStateCpl(), root = () => mvaRoot(), now = () => Date.now(), cooldownMs = COOLDOWN_MS, staleMs = STALE_MS } = {}) {
  const doc = readJson(filePath(root()), null);
  const age = doc?.generatedAt ? now() - Date.parse(doc.generatedAt) : Infinity;
  if (!running && age > staleMs && (!doc?.lastRun || doc.lastRun.ok || now() - Date.parse(doc.lastRun.at) > cooldownMs)) {
    Promise.resolve().then(run).catch(error => console.error('[mva state-cpl]', error.message));
  }
  return { ...(doc || { ok: false }), running, startedAt: running ? startedAt : null, lastError: lastError || (doc?.lastRun?.ok === false ? doc.lastRun.error : null) };
}

// Plain-text version of the same numbers, easy for a widget builder to read.
export function textSummary(doc) {
  if (!doc?.generatedAt) return 'Hyros CPL by state: no report yet' + (doc?.lastError ? ' (' + doc.lastError + ')' : '') + '.';
  const money = v => v == null ? 'n/a' : '$' + Math.round(v).toLocaleString('en-US');
  const line = (name, row) => `${name}: today CPL ${money(row.d1?.cpl)} (${row.d1?.leads ?? 0} leads, ${money(row.d1?.spend)} spend); last 5 days CPL ${money(row.d5?.cpl)} (${row.d5?.leads ?? 0} leads, ${money(row.d5?.spend)} spend)`;
  const out = [`Hyros CPL by state, updated ${doc.generatedAt}. Windows (Pacific): today ${doc.windows?.d1?.start}; last 5 days ${doc.windows?.d5?.start} to ${doc.windows?.d5?.end}. Hyros ad spend / Hyros Last Click leads.`];
  for (const row of doc.states || []) if (row.d5?.spend > 0 || row.d5?.leads > 0 || row.d1?.spend > 0 || row.d1?.leads > 0) out.push(line(row.state + (doc.goals?.[row.state] ? ` (goal ${money(doc.goals[row.state])})` : ''), row));
  if (doc.all) out.push(line('All states', doc.all));
  if (doc.spendAvailable === false) out.push('Note: Hyros returned no spend field.');
  return out.join('\n');
}

export function createStateCplRouter({ run = () => runStateCpl(), root = () => mvaRoot(), now = () => Date.now(), cooldownMs = COOLDOWN_MS, staleMs = STALE_MS } = {}) {
  const router = Router();
  let lastManual = 0;
  const start = () => {
    Promise.resolve().then(run).catch(error => console.error('[mva state-cpl]', error.message));
  };
  router.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(snapshot({ run, root, now, cooldownMs, staleMs }));
  });
  router.post('/refresh', (_req, res) => {
    if (running) return res.status(409).json({ ok: false, reason: 'already running', running: true, startedAt });
    const wait = lastManual + cooldownMs - now();
    if (lastManual && wait > 0) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return res.status(429).json({ ok: false, reason: 'cooldown', retryAfterSeconds: Math.ceil(wait / 1000) });
    }
    lastManual = now();
    start();
    res.status(202).json({ ok: true, running: true });
  });
  return router;
}

export default createStateCplRouter();
