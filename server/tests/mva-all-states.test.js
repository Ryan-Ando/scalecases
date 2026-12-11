import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import {
  allStatesPaths, allStatesRunning, ALL_STATES_COOLDOWN_MS, createAllStatesRouter, runAllStatesRefresh,
} from '../mva/allStatesTotals.js';
import { createMetaClient } from '../mva/metaRead.js';
import { refreshRunning, runRefresh } from '../mva/refresh.js';
import { createMvaRouter } from '../routes/mva.js';
import authRoutes, { requireLogin } from '../routes/auth.js';
import { readJson } from '../mva/store.js';
import { allWindows } from '../mva/time.js';

const NOW = new Date('2026-12-08T23:00:00Z'); // 3 PM PT
const W = allWindows(NOW);
const ACCT = 'act_1125965718442560';
const range = key => ({ date_start: W[key].start, date_stop: W[key].end });

function totalsMeta(counter = { n: 0 }) {
  return createMetaClient({
    token: 't', callCap: 20, sleep: async () => {},
    fetch: async (url) => ({ json: async () => {
      counter.n += 1;
      if (url.includes('level=campaign')) {
        return { data: [
          { campaign_id: 'camp1', campaign_name: 'LSS TX', spend: '300', ...range('d3') },
          { campaign_id: 'camp1', campaign_name: 'LSS TX', spend: '500', ...range('d5') },
          { campaign_id: 'camp1', campaign_name: 'LSS TX', spend: '3000', ...range('d30') },
          { campaign_id: 'camp2', campaign_name: 'CBO CA paused', spend: '1000', ...range('d30') },
        ] };
      }
      if (url.includes('level=adset')) return { data: [{ adset_id: 'set1', campaign_id: 'camp1' }, { adset_id: 'set2', campaign_id: 'camp2' }] };
      if (url.includes('/ads?')) return { data: [{ id: 'ad1', name: 'Ad', effective_status: 'ACTIVE', adset_id: 'set1', campaign_id: 'camp1', created_time: '2026-12-01T00:00:00Z' }] };
      if (url.includes('lifetime_budget')) return { camp1: { id: 'camp1', name: 'LSS TX', effective_status: 'ACTIVE', daily_budget: '1000' } };
      if (url.includes('ids=')) return { set1: { id: 'set1', name: 'Set', effective_status: 'ACTIVE', campaign_id: 'camp1' } };
      return { data: [] };
    } }),
  });
}

// 6 leads: 4 on the live TX ad set, 2 on the paused CA ad set. Ids L1..L6.
function hyros({ delay = 0 } = {}) {
  const leads = Array.from({ length: 6 }, (_, i) => ({ id: `L${i + 1}`, email: `p${i + 1}@x.test`, creationDate: '2026-12-07T09:00:00-08:00' }));
  const seen = [];
  return {
    seen,
    calls: () => seen.length,
    async get(p) {
      seen.push(p);
      if (delay) await new Promise(r => setTimeout(r, delay));
      if (p.startsWith('leads?')) return { result: leads, nextPageId: '' };
      const ids = (new URLSearchParams(p.split('?')[1]).get('leadIds') || '').split(',').map(v => v.replace(/"/g, ''));
      return { result: ids.map(id => {
        const n = Number(id.slice(1));
        const adsetId = n <= 4 ? 'set1' : 'set2';
        return { leadId: id, date: 'Mon Dec 07 18:00:00 UTC 2026', trackedUrl: 'https://x.test/next-steps', parsedParameters: { fbc_id: adsetId, fbclid: 'f' } };
      }) };
    },
  };
}

function hashDir(dir) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const file = path.join(d, name);
      if (fs.statSync(file).isDirectory()) walk(file);
      else out[path.relative(dir, file).split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  walk(dir);
  return out;
}
const pick = (hashes, keep) => Object.fromEntries(Object.entries(hashes).filter(([name]) => keep(name)));
const isTotals = name => name.startsWith('all-states');

test('before the first press GET says not refreshed; a run writes only all-states/ files and the row counts paused ad sets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-all-'));
  const router = createAllStatesRouter({ root: () => dir });
  const srv = await serve([['/api/mva/all-states', router]]);
  try {
    const before = await (await fetch(`${srv.base}/api/mva/all-states`)).json();
    assert.equal(before.refreshed, false);
    assert.equal(before.result, null);

    const hy = hyros();
    const out = await runAllStatesRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: hy });
    assert.equal(out.ok, true);
    assert.deepEqual(Object.keys(hashDir(dir)).sort(), ['all-states/leads.json', 'all-states/result.json']);
    assert.equal(out.row.d30.spend, 4000, 'all-status spend, paused campaign included');
    assert.equal(out.row.d30.hyrosLeads, 6, 'leads on paused ad sets count');
    assert.equal(out.row.d30.cpl, 4000 / 6);
    assert.equal(out.row.d3.spend, 300);
    assert.equal(out.complete, true);
    assert.equal(out.calls.hyros, 2, 'one list page and one batched clicks call');
    assert.ok(hy.seen[0].includes('pageSize=250'));

    const after = await (await fetch(`${srv.base}/api/mva/all-states`)).json();
    assert.equal(after.refreshed, true);
    assert.equal(after.result.row.d30.hyrosLeads, 6);
    assert.equal(after.result.generatedAt, NOW.toISOString());
  } finally { await srv.close(); }
});

test('a failed totals run keeps the last good row and reports the error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-all-'));
  await runAllStatesRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: hyros() });
  const bad = createMetaClient({ token: 't', sleep: async () => {}, fetch: async () => ({ json: async () => ({ error: { message: 'boom' } }) }) });
  const out = await runAllStatesRefresh({ dir, now: new Date(NOW.getTime() + 3600e3), accounts: [ACCT], metaClient: bad, hyrosClient: hyros() });
  assert.equal(out.ok, false);
  const doc = readJson(allStatesPaths(dir).result);
  assert.equal(doc.row.d30.hyrosLeads, 6);
  assert.equal(doc.lastRun.ok, false);
  assert.match(doc.lastRun.error, /boom/);
});

test('independence: main refresh and totals refresh run at once with separate locks, budgets and files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-indep-'));
  const mainHy = hyros({ delay: 5 });
  const totalsHy = hyros({ delay: 5 });
  const main = runRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: mainHy });
  const totals = runAllStatesRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: totalsHy });
  assert.equal(refreshRunning(), true);
  assert.equal(allStatesRunning(), true, 'both locks held at the same time');
  const [m, t] = await Promise.all([main, totals]);
  assert.equal(m.ok, true);
  assert.equal(t.ok, true);
  assert.equal(mainHy.calls(), m.calls.hyros, 'each path counts only its own Hyros calls');
  assert.equal(totalsHy.calls(), t.calls.hyros);
  // Same leads and spend -> the totals row equals the main state table's All-states sum.
  const dash = readJson(path.join(dir, 'dashboard.json'));
  assert.equal(dash.stateTotals.all.d30.hyrosLeads, t.row.d30.hyrosLeads);
  assert.equal(dash.stateTotals.all.d30.spend, t.row.d30.spend);

  // Each alone: neither changes the other's files.
  const snap1 = hashDir(dir);
  await runAllStatesRefresh({ dir, now: new Date(NOW.getTime() + 600e3), accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: hyros() });
  const snap2 = hashDir(dir);
  assert.deepEqual(pick(snap2, n => !isTotals(n)), pick(snap1, n => !isTotals(n)), 'totals run left main files untouched');
  assert.notDeepEqual(pick(snap2, isTotals), pick(snap1, isTotals));
  await runRefresh({ dir, now: new Date(NOW.getTime() + 1200e3), accounts: [ACCT], metaClient: totalsMeta(), hyrosClient: hyros() });
  const snap3 = hashDir(dir);
  assert.deepEqual(pick(snap3, isTotals), pick(snap2, isTotals), 'main run left all-states/ untouched');
  assert.equal(Object.keys(snap3).some(n => !isTotals(n) && /all-states/.test(n)), false);
});

async function serve(mounts, { auth = false } = {}) {
  const app = express();
  app.use(express.json());
  if (auth) app.use('/api', requireLogin);
  app.use('/api/auth', authRoutes);
  for (const [at, router] of mounts) app.use(at, router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(resolve => server.close(resolve)) };
}

test('totals POST: 202, 409 while running, 429 in its own cooldown; the main refresh cooldown and lock are separate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-all-'));
  let clock = 1_000_000;
  let totalsBusy = false;
  let release;
  const totalsRouter = createAllStatesRouter({
    run: async () => { totalsBusy = true; await new Promise(r => { release = r; }); totalsBusy = false; return { ok: true }; },
    isRunning: () => totalsBusy, state: () => ({ startedAt: 'x' }), now: () => clock, root: () => dir,
  });
  let mainStarts = 0;
  const mainRouter = createMvaRouter({
    run: async () => { mainStarts += 1; return { ok: true }; },
    isRunning: () => false, progress: () => ({}), now: () => clock, root: () => dir, schedule: () => null,
  });
  // Mounted in the same order as index.js.
  const srv = await serve([['/api/mva', mainRouter], ['/api/mva/all-states', totalsRouter]]);
  try {
    const post = p => fetch(`${srv.base}${p}`, { method: 'POST' });
    assert.equal((await post('/api/mva/all-states/refresh')).status, 202);
    assert.equal((await post('/api/mva/all-states/refresh')).status, 409);
    assert.equal((await post('/api/mva/refresh')).status, 202, 'main refresh is not blocked by the totals run');
    release();
    await new Promise(r => setTimeout(r, 10));
    const cool = await post('/api/mva/all-states/refresh');
    assert.equal(cool.status, 429);
    assert.ok((await cool.json()).retryAfterSeconds > 0);
    clock += 30_000;
    assert.equal((await post('/api/mva/refresh')).status, 429, 'main has its own cooldown from its own start');
    clock += ALL_STATES_COOLDOWN_MS;
    assert.equal((await post('/api/mva/all-states/refresh')).status, 202);
    assert.equal(mainStarts, 1);
    release();
  } finally { await srv.close(); }
});

test('the totals endpoints sit behind the same login as the other /api/mva routes', async () => {
  const previous = process.env.APP_PASSWORD;
  process.env.APP_PASSWORD = 'unit-test-password';
  const srv = await serve([['/api/mva/all-states', createAllStatesRouter({ run: async () => ({ ok: true }), root: () => os.tmpdir() })]], { auth: true });
  try {
    assert.equal((await fetch(`${srv.base}/api/mva/all-states`)).status, 401);
    assert.equal((await fetch(`${srv.base}/api/mva/all-states/refresh`, { method: 'POST' })).status, 401);
  } finally {
    await srv.close();
    if (previous === undefined) delete process.env.APP_PASSWORD; else process.env.APP_PASSWORD = previous;
  }
});

test('index.js mounts the totals router under /api/mva after the login guard', () => {
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.ok(src.indexOf("app.use('/api', requireLogin)") < src.indexOf("'/api/mva/all-states'"));
});
