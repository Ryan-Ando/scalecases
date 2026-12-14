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

export function createWidgetRouter({ key = widgetKey, getSnapshot = snapshot } = {}) {
  const router = Router();
  const send = (res, format) => {
    res.set('Cache-Control', 'no-store');
    const doc = getSnapshot();
    if (format === 'text' || format === 'txt') return res.type('text/plain').send(textSummary(doc));
    res.json(doc);
  };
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
