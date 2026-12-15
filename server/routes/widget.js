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
import { changeStatus, currentGrid, publicRateOk, statusFile } from './campaigns.js';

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

// Public campaign grid and switches for the Claude app widget (Levi, Dec 15, 2026: "make them
// both public", after being told anyone holding the URL can read the names and numbers AND pause
// or resume the ads). The grid is /api/campaigns/grid minus the ads. The switch accepts GET or
// POST with no key, only for ids that appear in the current grid, at most PUBLIC_RATE changes per
// window; every change is logged with the caller's address (GET /api/campaigns/history).
//   /api/widget/public/campaigns-grid.json
//   /api/widget/public/campaigns-grid.txt
//   /api/widget/public/campaigns-status.json?id=<meta id>&status=ACTIVE|PAUSED   (GET or POST JSON)
// Each row also links to the Scriptable full view and to Meta Ads Manager.
const ADS_MANAGER = 'https://adsmanager.facebook.com/adsmanager/manage';
export const SWITCHES_URL = 'scriptable:///run?scriptName=Campaigns';
export const PUBLIC_STATUS_PATH = '/api/widget/public/campaigns-status.json';

// Render fronts the server with a proxy; the first forwarded address is the caller.
function callerIp(req) {
  return (req.get('x-forwarded-for') || '').split(',')[0].trim() || req.ip || '';
}

function acctNumber(id) {
  return String(id || '').replace(/^act_/, '');
}

export function publicCampaigns(grid) {
  const cell = c => c ? { spend: c.spend, leads: c.leads, cpl: c.cpl, metaLeads: c.metaLeads } : null;
  if (!grid?.ok) return { ok: false, generatedAt: null, windows: null, campaigns: [], note: grid?.note || 'No data yet.' };
  return {
    ok: true,
    generatedAt: grid.generatedAt,
    windows: grid.windows,
    goals: grid.goals || {},
    switches: {
      url: PUBLIC_STATUS_PATH,
      how: 'GET or POST ' + PUBLIC_STATUS_PATH + '?id=<campaign, ad set or ad id>&status=PAUSED (off) or ACTIVE (on). Answers {ok, id, level, status, name}. Only ids in this grid are accepted.',
      scriptable: SWITCHES_URL,
    },
    campaigns: (grid.campaigns || []).map(c => {
      const act = acctNumber(c.accountId);
      return {
        id: c.id, name: c.name, state: c.state, brand: c.brand, status: c.status, goal: c.goal ?? null,
        dailyBudget: c.dailyBudget ?? null, cbo: Boolean(c.cbo), changedAt: c.changedAt || null,
        d3: cell(c.d3), d5: cell(c.d5), d30: cell(c.d30),
        offUrl: `${PUBLIC_STATUS_PATH}?id=${c.id}&status=PAUSED`, onUrl: `${PUBLIC_STATUS_PATH}?id=${c.id}&status=ACTIVE`,
        switchesUrl: SWITCHES_URL,
        adsManagerUrl: act ? `${ADS_MANAGER}/campaigns?act=${act}&selected_campaign_ids=${c.id}` : null,
        adsets: (c.adsets || []).map(s => ({
          id: s.id, name: s.name, status: s.status, dailyBudget: s.dailyBudget ?? null, changedAt: s.changedAt || null,
          d3: cell(s.d3), d5: cell(s.d5), d30: cell(s.d30),
          offUrl: `${PUBLIC_STATUS_PATH}?id=${s.id}&status=PAUSED`, onUrl: `${PUBLIC_STATUS_PATH}?id=${s.id}&status=ACTIVE`,
          switchesUrl: SWITCHES_URL,
          adsManagerUrl: act ? `${ADS_MANAGER}/adsets?act=${act}&selected_campaign_ids=${c.id}&selected_adset_ids=${s.id}` : null,
        })),
      };
    }),
    note: grid.note,
  };
}

export function textCampaigns(grid) {
  if (!grid?.ok) return 'Campaigns: no data yet' + (grid?.note ? ' (' + grid.note + ')' : '') + '.';
  const money = v => v == null ? 'n/a' : '$' + Math.round(v).toLocaleString('en-US');
  const w = c => `3d CPL ${money(c.d3?.cpl)} (${c.d3?.leads ?? 0} leads, ${money(c.d3?.spend)}); 5d CPL ${money(c.d5?.cpl)} (${c.d5?.leads ?? 0} leads, ${money(c.d5?.spend)}); 30d CPL ${money(c.d30?.cpl)} (${c.d30?.leads ?? 0} leads, ${money(c.d30?.spend)})`;
  const status = s => s === 'ACTIVE' ? 'On' : s === 'OFF' ? 'Off' : s;
  const out = [`Campaigns, updated ${grid.generatedAt}. Meta spend / Hyros Last Click leads, Pacific days ending today (3d ${grid.windows?.d3?.start}, 5d ${grid.windows?.d5?.start}, 30d ${grid.windows?.d30?.start}, all to ${grid.windows?.d3?.end}).`];
  for (const c of grid.campaigns || []) {
    out.push(`${c.name} [${status(c.status)}${c.goal != null ? `, goal ${money(c.goal)}` : ''}${c.dailyBudget != null ? `, ${money(c.dailyBudget)}/day` : ''}]: ${w(c)}`);
    for (const s of c.adsets || []) out.push(`  - ${s.name} [${status(s.status)}]: ${w(s)}`);
  }
  out.push(`Switch: ${PUBLIC_STATUS_PATH}?id=<id>&status=PAUSED or ACTIVE.`);
  return out.join('\n');
}

export function createWidgetRouter({ key = widgetKey, getSnapshot = snapshot, getGrid = () => currentGrid(), setStatus = changeStatus, rateOk = publicRateOk } = {}) {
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
  // The public switch. GET so a widget that can only open an address can use it; POST too.
  const publicStatus = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    const q = { ...(req.query || {}), ...(req.body && typeof req.body === 'object' ? req.body : {}) };
    if (!rateOk()) return res.status(429).json({ ok: false, error: 'Too many switch changes; wait a few minutes' });
    // level is taken from the grid for a known id; the query's level is only a fallback.
    const { code, body } = await setStatus({ id: q.id, level: q.level || 'campaign', status: q.status, grid: getGrid(), ip: callerIp(req), knownOnly: true, token: process.env.FB_WRITE_TOKEN || process.env.FB_ACCESS_TOKEN });
    res.status(code).json(body);
  };
  router.options('/public/campaigns-status.json', (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.sendStatus(204);
  });
  router.get('/public/campaigns-status.json', publicStatus);
  router.post('/public/campaigns-status.json', publicStatus);
  router.get('/public/campaigns-grid.:ext(json|txt)', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    const grid = getGrid();
    if (req.params.ext === 'txt') return res.type('text/plain').send(textCampaigns(grid));
    res.json(publicCampaigns(grid));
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
