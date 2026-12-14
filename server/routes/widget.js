// Read-only data for home-screen widgets that cannot send an Authorization header
// (the Claude app's widgets, Scriptable).
//
// Two forms of the same data:
//   /api/widget/u/<slug>/hyros-state-cpl.json   unlisted path, no query key. The Claude app's
//   /api/widget/u/<slug>/hyros-state-cpl.txt    widget builder refuses URLs with key= in them.
//   /api/widget/hyros-state-cpl?key=<slug>      keyed form, for scripts.
// <slug> is widgetKey(): derived from APP_PASSWORD, so changing the password rotates every link.
// Anyone holding the exact URL can read the state totals; nothing else on the site is reachable.
import { Router } from 'express';
import { widgetKey } from './auth.js';
import { snapshot, textSummary } from '../mva/hyrosStateCpl.js';

// Public form, no secret anywhere (Levi, Dec 14, 2026: the Claude app's widget builder refuses
// any URL that carries a key). Only the aggregate state numbers are served: state, CPL, leads,
// spend, goals, windows, timestamps. No ad names, no ids, no errors with internal detail.
//   /api/widget/public/hyros-state-cpl.json
//   /api/widget/public/hyros-state-cpl.txt
export function publicView(doc) {
  const cell = c => c ? { cpl: c.cpl == null ? null : Math.round(c.cpl * 100) / 100, leads: c.leads, spend: c.spend } : null;
  if (!doc?.generatedAt) return { ok: false, generatedAt: null, windows: null, states: [], all: null, note: 'No report yet.' };
  return {
    ok: true,
    generatedAt: doc.generatedAt,
    windows: doc.windows || null,
    goals: doc.goals || {},
    states: (doc.states || []).map(row => ({ state: row.state, goal: doc.goals?.[row.state] ?? null, d1: cell(row.d1), d5: cell(row.d5) })),
    all: doc.all ? { d1: cell(doc.all.d1), d5: cell(doc.all.d5) } : null,
    note: doc.spendAvailable === false ? 'Hyros returned no spend field.' : 'Hyros ad spend / Hyros Last Click leads by campaign state, Pacific days: d1 = today, d5 = last 5 days including today.',
  };
}

export function createWidgetRouter({ key = widgetKey, getSnapshot = snapshot } = {}) {
  const router = Router();
  const send = (res, format) => {
    res.set('Cache-Control', 'no-store');
    const doc = getSnapshot();
    if (format === 'text' || format === 'txt') return res.type('text/plain').send(textSummary(doc));
    res.json(doc);
  };
  router.get('/public/hyros-state-cpl.:ext(json|txt)', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    const doc = getSnapshot();
    if (req.params.ext === 'txt') return res.type('text/plain').send(textSummary({ ...doc, lastError: null }));
    res.json(publicView(doc));
  });
  router.get('/u/:slug/hyros-state-cpl.:ext(json|txt)', (req, res) => {
    if (req.params.slug !== key()) return res.status(404).json({ error: 'Not found' });
    send(res, req.params.ext);
  });
  router.use((req, res, next) => {
    if (String(req.query.key || '') !== key()) return res.status(401).json({ error: 'Bad or missing widget key' });
    next();
  });
  router.get('/hyros-state-cpl', (req, res) => send(res, req.query.format));
  return router;
}

export default createWidgetRouter();
