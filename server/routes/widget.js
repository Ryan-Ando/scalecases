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
import path from 'path';
import { widgetKey } from './auth.js';
import { snapshot, textSummary } from '../mva/hyrosStateCpl.js';
import { buildGrid, readStatusFile, statusFile } from './campaigns.js';
import { mvaRoot, readJson } from '../mva/store.js';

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

// Public campaign grid for the Claude app widget (Levi, Dec 15, 2026): what /api/campaigns/grid
// returns, minus the ads. Campaign and ad set names, Meta ids, spend, Hyros leads, CPL, budgets
// and status are readable by anyone holding the URL. No switch is exposed here: pausing stays
// behind the login (POST /api/campaigns/status). Each row carries two links instead: the
// Scriptable "Campaigns" full view, which is signed in and has the switches, and the object in
// Meta Ads Manager.
//   /api/widget/public/campaigns-grid.json
//   /api/widget/public/campaigns-grid.txt
const ADS_MANAGER = 'https://adsmanager.facebook.com/adsmanager/manage';
export const SWITCHES_URL = 'scriptable:///run?scriptName=Campaigns';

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
    switches: { url: SWITCHES_URL, note: 'On/Off switches live in the Scriptable "Campaigns" script (signed in on the phone). Each row also links to Meta Ads Manager.' },
    campaigns: (grid.campaigns || []).map(c => {
      const act = acctNumber(c.accountId);
      return {
        id: c.id, name: c.name, state: c.state, brand: c.brand, status: c.status, goal: c.goal ?? null,
        dailyBudget: c.dailyBudget ?? null, cbo: Boolean(c.cbo), changedAt: c.changedAt || null,
        d3: cell(c.d3), d5: cell(c.d5), d30: cell(c.d30),
        switchesUrl: SWITCHES_URL,
        adsManagerUrl: act ? `${ADS_MANAGER}/campaigns?act=${act}&selected_campaign_ids=${c.id}` : null,
        adsets: (c.adsets || []).map(s => ({
          id: s.id, name: s.name, status: s.status, dailyBudget: s.dailyBudget ?? null, changedAt: s.changedAt || null,
          d3: cell(s.d3), d5: cell(s.d5), d30: cell(s.d30),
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
  out.push(`Switches: ${SWITCHES_URL} (Scriptable, signed in).`);
  return out.join('\n');
}

function liveGrid() {
  return buildGrid(readJson(path.join(mvaRoot(), 'dashboard.json'), null), { overrides: readStatusFile(statusFile()).overrides, now: Date.now() });
}

export function createWidgetRouter({ key = widgetKey, getSnapshot = snapshot, getGrid = liveGrid } = {}) {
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
