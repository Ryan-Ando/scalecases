// Read-only data for home-screen widgets that cannot send an Authorization header
// (the Claude app's widgets, Scriptable). Every route checks ?key=<widgetKey()>; the key is
// shown to a logged-in user by GET /api/widget/link so it never has to be typed.
import { Router } from 'express';
import { widgetKey } from './auth.js';
import { snapshot, textSummary } from '../mva/hyrosStateCpl.js';

export function createWidgetRouter({ key = widgetKey, getSnapshot = snapshot } = {}) {
  const router = Router();
  router.use((req, res, next) => {
    if (String(req.query.key || '') !== key()) return res.status(401).json({ error: 'Bad or missing widget key' });
    res.set('Cache-Control', 'no-store');
    next();
  });
  // GET /api/widget/hyros-state-cpl?key=...            JSON
  // GET /api/widget/hyros-state-cpl?key=...&format=text plain text, one line per state
  router.get('/hyros-state-cpl', (req, res) => {
    const doc = getSnapshot();
    if (req.query.format === 'text') return res.type('text/plain').send(textSummary(doc));
    res.json(doc);
  });
  return router;
}

export default createWidgetRouter();
