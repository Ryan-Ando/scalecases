import { nativeLeads, reportStatus } from './nativeLeads.js';
// The bottom "All states" row of the Mva Ads Bot tab (spend, Hyros leads and CPL for 5D, 3D
// and 30D), refreshed on its own by Levi's "Refresh totals" button.
//
// Fully independent of the main refresh (refresh.js):
//   files    DATA_DIR/mva-bot/all-states/result.json and .../all-states/leads.json only.
//            It never reads or writes leads.json, dashboard.json, status.json, audit.json or
//            any schedule state, and the main refresh never touches the all-states/ folder.
//   lock     its own in-flight flag (`running` below), not refresh.js's.
//   cooldown its own 2-minute manual cooldown in the router below.
//   budgets  its own Hyros client (360-call cap) and its own Meta client (20-call cap).
//   schedule none. It runs only when the button is pressed.
//
// Native SOURCE counts and all-status Meta spend. The independent click
// cache remains available for fallback if the report cannot be completed.
import path from 'path';
import { Router } from 'express';
import { loadConfig } from './config.js';
import {
  advanceHyros, buildIdIndex, createHyrosClient, HYROS_LIST_PAGES, HYROS_RECHECK_HOURS, hyrosSummary, migrateCache,
} from './hyrosRead.js';
import { adAccounts, createMetaClient, publicError, pullTotals, readToken, selectAccounts } from './metaRead.js';
import { computeStateTotals } from './stateTotals.js';
import { mvaRoot, readJson, writeJson } from './store.js';
import { addDays, allWindows, isoDatePT } from './time.js';

export const ALL_STATES_DIR = 'all-states';
export const ALL_STATES_HYROS_CAP = 360;
export const ALL_STATES_META_CAP = 20;
export const ALL_STATES_COOLDOWN_MS = 2 * 60 * 1000;
export const ALL_STATES_LOOKBACK_DAYS = 44;
const KEYS = ['d5', 'd3', 'd30'];

let running = false;
const progress = { startedAt: null, finishedAt: null, lastError: null };

export function allStatesPaths(root = mvaRoot()) {
  const folder = path.join(root, ALL_STATES_DIR);
  return { folder, result: path.join(folder, 'result.json'), leads: path.join(folder, 'leads.json') };
}

export function allStatesRunning() {
  return running;
}

export function allStatesProgress() {
  return { running, ...progress };
}

export async function runAllStatesRefresh({ now = new Date(), dir, metaClient, hyrosClient, accounts } = {}) {
  if (running) return { ok: false, reason: 'already running' };
  running = true;
  progress.startedAt = new Date().toISOString();
  progress.finishedAt = null;
  progress.lastError = null;
  const root = dir || mvaRoot();
  const files = allStatesPaths(root);
  const previous = readJson(files.result, null);
  console.log('[mva all-states] refresh started');
  try {
    const config = loadConfig({ dir: root });
    const windows = allWindows(now);
    const meta = metaClient || createMetaClient({ token: readToken(), callCap: ALL_STATES_META_CAP });
    const metaAccounts = accounts || selectAccounts(adAccounts(), config.metaAccounts);
    const totals = await pullTotals({ client: meta, accounts: metaAccounts, windows, token: readToken() });
    if (metaAccounts.length && totals.unavailable.length >= metaAccounts.length) {
      throw new Error(`Meta spend unavailable: ${totals.unavailable.map(item => `${item.account}: ${item.reason}`).join('; ')}`);
    }

    const hy = hyrosClient || createHyrosClient({ callCap: ALL_STATES_HYROS_CAP });
    const cache = migrateCache(readJson(files.leads, { leads: [] }));
    const loaded = await advanceHyros({
      // No account buckets: every lead is in '*', and '*' may use the whole budget.
      client: hy, accounts: [], index: buildIdIndex([], totals.adsets, totals.campaigns), cache, now,
      fromDate: addDays(isoDatePT(now), -ALL_STATES_LOOKBACK_DAYS), toDate: isoDatePT(now),
      listBudget: HYROS_LIST_PAGES, accountBudget: ALL_STATES_HYROS_CAP, cycleCap: ALL_STATES_HYROS_CAP,
      refetchDays: 2, recheckHours: HYROS_RECHECK_HOURS,
      onProgress: (next) => writeJson(files.leads, next.cache),
    });
    writeJson(files.leads, loaded.cache);

    const leads = loaded.cache.leads.filter(lead => lead.fetchedAt);
    const native = hyrosClient ? null : await nativeLeads({ windows, sets: totals.adsets, summaryOnly: true });
    const st = computeStateTotals({ native, totals, active: {}, leads, windows, now, hyros: loaded.statuses });
    const hyros = reportStatus(native, hyrosSummary(loaded.statuses, loaded.list), now.toISOString());
    const result = {
      ok: true,
      generatedAt: now.toISOString(),
      source: native?.sets.size ? st.source : 'Separate All-states refresh: campaign-level Meta spend (all statuses) / Hyros Rule L leads (paused and deleted ad sets included)',
      windows: Object.fromEntries(KEYS.map(key => [key, windows[key]])),
      row: Object.fromEntries(KEYS.map(key => [key, st.all[key]])),
      complete: hyros.complete && !totals.unavailable.length,
      hyros,
      unavailableAccounts: totals.unavailable.map(item => item.account),
      calls: { meta: meta.calls ? meta.calls() : null, hyros: loaded.calls + (native?.calls || 0) },
      leadsLoaded: leads.length,
    };
    writeJson(files.result, { ...result, lastRun: { at: now.toISOString(), ok: true, error: null } });
    console.log(`[mva all-states] finished: meta calls=${result.calls.meta} hyros calls=${loaded.calls} d30=${st.all.d30.hyrosLeads} leads complete=${result.complete}`);
    return result;
  } catch (error) {
    const message = publicError(error.message);
    console.error(`[mva all-states] failed: ${message}`);
    progress.lastError = message;
    // Keep the last good numbers; only the lastRun note changes.
    try { writeJson(files.result, { ...(previous || { ok: false }), lastRun: { at: now.toISOString(), ok: false, error: message } }); } catch { /* best effort */ }
    return { ok: false, error: message };
  } finally {
    progress.finishedAt = new Date().toISOString();
    running = false;
  }
}

// GET  /api/mva/all-states          -> last persisted result + this process's run state
// POST /api/mva/all-states/refresh  -> 202 started, 409 already running, 429 inside the cooldown
export function createAllStatesRouter({
  run = () => runAllStatesRefresh(),
  isRunning = allStatesRunning,
  state = allStatesProgress,
  now = () => Date.now(),
  cooldownMs = ALL_STATES_COOLDOWN_MS,
  root = () => mvaRoot(),
} = {}) {
  const router = Router();
  let lastManual = 0;

  router.get('/', (_req, res) => {
    const doc = readJson(allStatesPaths(root()).result, null);
    const live = state();
    res.set('Cache-Control', 'no-store');
    res.json({
      refreshed: Boolean(doc?.row),
      result: doc?.row ? doc : null,
      lastRun: doc?.lastRun || null,
      running: Boolean(isRunning()),
      startedAt: live.startedAt || null,
      finishedAt: live.finishedAt || null,
      lastError: live.lastError || (doc?.lastRun?.ok === false ? doc.lastRun.error : null),
    });
  });

  router.post('/refresh', (_req, res) => {
    if (isRunning()) {
      return res.status(409).json({ ok: false, reason: 'already running', running: true, startedAt: state().startedAt || null });
    }
    const wait = lastManual + cooldownMs - now();
    if (lastManual && wait > 0) {
      const retryAfterSeconds = Math.ceil(wait / 1000);
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({ ok: false, reason: 'cooldown', retryAfterSeconds });
    }
    lastManual = now();
    let started;
    try { started = Promise.resolve(run()); } catch (error) { started = Promise.reject(error); }
    started
      .then(result => { if (result && result.ok === false) console.error('[mva all-states]', result.error || result.reason); })
      .catch(error => console.error('[mva all-states]', error.message));
    res.status(202).json({ ok: true, running: true, startedAt: state().startedAt || null });
  });

  return router;
}

export default createAllStatesRouter();
