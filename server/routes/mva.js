import { Router } from 'express';
import path from 'path';
import { refreshRunning, runRefresh } from '../mva/refresh.js';
import { facebookQuiet, startMvaSchedule as start } from '../mva/schedule.js';
import { mvaRoot, readJson } from '../mva/store.js';

const router = Router();
const COOLDOWN_MS = 20 * 60 * 1000;
let lastManual = 0;
let bound = null;

router.get('/dashboard', (_req, res) => {
  const doc = readJson(path.join(mvaRoot(), 'dashboard.json'), null);
  res.set('Cache-Control', 'no-store');
  res.json(doc || { ready: false });
});

router.get('/audit', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(readJson(path.join(mvaRoot(), 'audit.json'), { calls: [], accuracy: {} }));
});

router.get('/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ...(readJson(path.join(mvaRoot(), 'status.json'), { ok: false })),
    running: refreshRunning(),
    schedule: bound?.status() || null,
  });
});

router.post('/refresh', (_req, res) => {
  if (refreshRunning()) return res.status(409).json({ ok: false, reason: 'already running' });
  if (Date.now() - lastManual < COOLDOWN_MS) return res.status(429).json({ ok: false, reason: 'cooldown' });
  lastManual = Date.now();
  runRefresh().catch(error => console.error('[mva]', error.message));
  res.status(202).json({ ok: true });
});

export function startMvaSchedule() {
  try {
    bound = start({ run: () => runRefresh(), gate: facebookQuiet });
  } catch (error) {
    console.error('[mva] scheduler failed to start', error.message);
  }
}

export default router;
