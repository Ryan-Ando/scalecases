import {pauseOverLimit,recentPauses} from './autoPause.js';
import {installCards, addPreferences} from '../mva/flashcards.js';
import { trackingReport } from '../mva/trackingEvents.js';
import { Router } from 'express';
import path from 'path';
import { refreshProgress, refreshRunning, runRefresh } from '../mva/refresh.js';
import { facebookQuiet, startMvaSchedule as start } from '../mva/schedule.js';
import { mvaRoot, readJson } from '../mva/store.js';

// Minimum gap between two manual starts. The scheduler is not limited by it.
export const MANUAL_COOLDOWN_MS = 2 * 60 * 1000;

let bound = null;

// Dependencies are injectable so tests can drive the guards without Meta or Hyros.
export function createMvaRouter({
  run = () => runRefresh({afterPublish:pauseOverLimit}),
  isRunning = refreshRunning,
  progress = refreshProgress,
  now = () => Date.now(),
  cooldownMs = MANUAL_COOLDOWN_MS,
  root = () => mvaRoot(),
  schedule = () => bound?.status() || null,
} = {}) {
  const router = Router();
  installCards(router,root,now);
  let lastManual = 0;

  router.get('/tracking-leads', async (req,res) => {
    const {start,end,mode='submission'} = req.query;
    const valid = v => typeof v === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)
      && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
    if (!['touches','submission'].includes(mode) || !valid(start) || !valid(end) || start>end || end>new Date().toISOString().slice(0,10)) {
      return res.status(400).json({error:'Choose a valid reporting period ending today or earlier.'});
    }
    res.set('Cache-Control','no-store');
    try { res.json(trackingReport(root(),start,end,mode)); }
    catch (err) {
      console.warn('[tracking] Hyros report unavailable',err.name);
      res.status(503).json({error:'Hyros report unavailable. Retry in a minute.'});
    }
  });

  // The keyed widget link for the logged-in user to paste into the Claude app or Scriptable.
  router.get('/widget-link', async (req, res) => {
    const { widgetKey } = await import('./auth.js');
    const proto = req.get('x-forwarded-proto') || req.protocol;
    const base = process.env.PUBLIC_SERVER_URL || `${proto}://${req.get('host')}`;
    const unlisted = `${base}/api/widget/u/${widgetKey()}/hyros-state-cpl`;
    res.set('Cache-Control', 'no-store');
    // json/text: unlisted paths with no key parameter (the Claude app refuses key= URLs).
    // url/json/text: the public form with no secret (the Claude app refuses any URL with a key).
    const pub = `${base}/api/widget/public/hyros-state-cpl`;
    res.json({ url: `${pub}.json`, json: `${pub}.json`, text: `${pub}.txt`, unlisted: `${unlisted}.json`, keyed: `${base}/api/widget/hyros-state-cpl?key=${widgetKey()}` });
  });

  router.get('/dashboard', (_req, res) => {
    const doc = readJson(path.join(root(), 'dashboard.json'), null);
    res.set('Cache-Control', 'no-store');
    if(doc) {
      doc.autoPauses=recentPauses(root(),now());
      const paused=new Set(doc.autoPauses.filter(e=>e.status==='confirmed' && e.snapshot===doc.generatedAt).map(e=>e.id));
      for(const row of doc.adsets||[]) if(paused.has(row.id)) row.alreadyOff=true;
      try { addPreferences(root(),doc); } catch { console.warn('[mva] flashcard preferences unavailable'); }
    }
    res.json(doc || { ready: false });
  });

  router.get('/audit', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(readJson(path.join(root(), 'audit.json'), { calls: [], accuracy: {} }));
  });

  // running / startedAt / finishedAt / lastError describe the latest run in this process,
  // whoever started it (the scheduler or the Refresh data button).
  router.get('/status', (_req, res) => {
    const file = readJson(path.join(root(), 'status.json'), { ok: false });
    const live = progress();
    res.set('Cache-Control', 'no-store');
    res.json({
      ...file,
      running: Boolean(isRunning()),
      startedAt: live.startedAt || null,
      finishedAt: live.finishedAt || null,
      lastError: live.lastError || (file.ok === false && file.error ? String(file.error) : null),
      schedule: schedule(),
    });
  });

  // Manual "Refresh data". Starts the same runRefresh the scheduler uses and returns at once;
  // the client polls GET /status. One run at a time, and one manual start per cooldown.
  router.post('/refresh', (_req, res) => {
    if (isRunning()) {
      const live = progress();
      return res.status(409).json({ ok: false, reason: 'already running', running: true, startedAt: live.startedAt || null });
    }
    const wait = lastManual + cooldownMs - now();
    if (lastManual && wait > 0) {
      const retryAfterSeconds = Math.ceil(wait / 1000);
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({ ok: false, reason: 'cooldown', retryAfterSeconds });
    }
    lastManual = now();
    // runRefresh sets its running flag before its first await, so the guard above holds
    // for any request that arrives after this line.
    let started;
    try { started = Promise.resolve(run()); } catch (error) { started = Promise.reject(error); }
    started
      .then(result => { if (result && result.ok === false) console.error('[mva]', result.error || result.reason); })
      .catch(error => console.error('[mva]', error.message));
    res.status(202).json({ ok: true, running: true, startedAt: progress().startedAt || null });
  });

  return router;
}

export function startMvaSchedule() {
  try {
    bound = start({ run: () => runRefresh({afterPublish:pauseOverLimit}), gate: facebookQuiet });
  } catch (error) {
    console.error('[mva] scheduler failed to start', error.message);
  }
}

export default createMvaRouter();
