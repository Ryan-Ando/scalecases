import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildGrid, changeStatus, createCampaignsRouter, publicRateOk, readStatusFile } from '../routes/campaigns.js';

const win = (spend, hyrosLeads, metaLeads = 0) => ({ spend, hyrosLeads, metaLeads, cpl: hyrosLeads ? spend / hyrosLeads : null });

const dashboard = {
  generatedAt: '2026-12-15T15:00:00Z',
  goals: { TX: 300, CA: 400 },
  windows: { d3: { start: '2026-12-13', end: '2026-12-15', days: 3 }, d5: { start: '2026-12-11', end: '2026-12-15', days: 5 }, d30: { start: '2026-11-16', end: '2026-12-15', days: 30 } },
  adsets: [
    {
      id: '2001', name: 'TX set A', campaignId: '1001', campaignName: 'LSS TX', accountId: 'act_1', status: 'ACTIVE', cbo: true, dailyBudget: 500,
      windows: { d3: win(300, 1, 2), d5: win(600, 2, 3), d30: win(3000, 10, 12) },
      ads: [
        { id: '3001', name: 'Ad one', status: 'ACTIVE', windows: { d3: win(200, 1), d5: win(400, 2), d30: win(2000, 8) } },
        { id: '3002', name: 'Ad two', status: 'ACTIVE', windows: { d3: win(100, 0), d5: win(200, 0), d30: win(1000, 2) } },
      ],
    },
    {
      id: '2002', name: 'CA set', campaignId: '1002', campaignName: 'HALO CA', accountId: 'act_2', status: 'ACTIVE', cbo: false, dailyBudget: 150,
      windows: { d3: win(150, 0), d5: win(250, 1), d30: win(900, 4) }, ads: [],
    },
  ],
  stateTotals: {
    campaigns: {
      1001: { id: '1001', name: 'LSS TX', accountId: 'act_1', d3: { spend: 330, hyrosLeads: 1 }, d5: { spend: 660, hyrosLeads: 2 }, d30: { spend: 3300, hyrosLeads: 11 } },
      1003: { id: '1003', name: 'LSS FL', accountId: 'act_1', d3: { spend: 0, hyrosLeads: 0 }, d5: { spend: 0, hyrosLeads: 0 }, d30: { spend: 800, hyrosLeads: 2 } },
    },
  },
};

test('buildGrid shapes campaigns with 3/5/30 day cells, totals, budgets and goals', () => {
  const grid = buildGrid(dashboard);
  assert.equal(grid.ok, true);
  assert.deepEqual(grid.campaigns.map(c => c.id), ['1001', '1002', '1003']);
  const tx = grid.campaigns[0];
  assert.equal(tx.state, 'TX');
  assert.equal(tx.brand, 'LSS');
  assert.equal(tx.goal, 300);
  assert.equal(tx.status, 'ACTIVE');
  assert.equal(tx.cbo, true);
  assert.equal(tx.dailyBudget, 500);
  // all-status totals win over the active sum; meta leads come from the active ad sets
  assert.deepEqual(tx.d3, { spend: 330, leads: 1, metaLeads: 2, cpl: 330 });
  assert.equal(tx.d30.spend, 3300);
  assert.equal(tx.d30.leads, 11);
  assert.equal(tx.adsets[0].ads.length, 2);
  assert.equal(tx.adsets[0].ads[0].d30.cpl, 250);
  const ca = grid.campaigns[1];
  assert.equal(ca.brand, 'Halo');
  assert.equal(ca.dailyBudget, 150);
  assert.equal(ca.d5.cpl, 250);
  const fl = grid.campaigns[2];
  assert.equal(fl.status, 'OFF');
  assert.equal(fl.adsets.length, 0);
  assert.equal(fl.d30.cpl, 400);
});

test('buildGrid applies remembered switches newer than the dashboard, and ignores older ones', () => {
  const overrides = {
    1001: { level: 'campaign', status: 'PAUSED', at: '2026-12-15T16:00:00Z' },
    3002: { level: 'ad', status: 'PAUSED', at: '2026-12-15T16:05:00Z' },
    2002: { level: 'adset', status: 'PAUSED', at: '2026-12-15T14:00:00Z' },   // before the rebuild: stale
    1003: { level: 'campaign', status: 'ACTIVE', at: '2026-12-15T16:10:00Z' },
  };
  const grid = buildGrid(dashboard, { overrides, now: Date.parse('2026-12-15T17:00:00Z') });
  const tx = grid.campaigns.find(c => c.id === '1001');
  assert.equal(tx.status, 'PAUSED');
  assert.equal(tx.adsets[0].status, 'CAMPAIGN_PAUSED');
  assert.equal(tx.adsets[0].ads[0].status, 'CAMPAIGN_PAUSED');
  assert.equal(tx.adsets[0].ads[1].status, 'PAUSED');
  assert.equal(grid.campaigns.find(c => c.id === '1002').adsets[0].status, 'ACTIVE');
  assert.equal(grid.campaigns.find(c => c.id === '1003').status, 'ACTIVE');
  assert.equal(grid.pending, 3);
});

test('buildGrid without a dashboard says so', () => {
  const grid = buildGrid(null);
  assert.equal(grid.ok, false);
  assert.deepEqual(grid.campaigns, []);
});

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaigns-'));
  fs.mkdirSync(path.join(dir, 'mva-bot'));
  fs.writeFileSync(path.join(dir, 'mva-bot', 'dashboard.json'), JSON.stringify(dashboard));
  const calls = [];
  const fetchStub = async (url, init) => {
    calls.push({ url, body: Object.fromEntries(init.body.entries()) });
    const id = url.split('/').pop();
    if (id === '9999') return { json: async () => ({ error: { message: '(#200) Permissions error' } }) };
    return { json: async () => ({ success: true }) };
  };
  const app = express();
  app.use(express.json());
  app.use('/api/campaigns', createCampaignsRouter({
    root: () => path.join(dir, 'mva-bot'), file: () => path.join(dir, 'campaign-status.json'),
    now: () => Date.parse('2026-12-15T18:00:00Z'), fetch: fetchStub, token: () => 'write-token',
  }));
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${server.address().port}`, calls, dir); } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

const post = (base, body) => fetch(`${base}/api/campaigns/status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('status route validates, writes to Meta, remembers the change and the grid shows it', async () => {
  await withServer(async (base, calls, dir) => {
    assert.equal((await post(base, { id: 'abc', level: 'ad', status: 'PAUSED' })).status, 400);
    assert.equal((await post(base, { id: '3001', level: 'creative', status: 'PAUSED' })).status, 400);
    assert.equal((await post(base, { id: '3001', level: 'ad', status: 'DELETED' })).status, 400);
    assert.equal(calls.length, 0);

    const ok = await post(base, { id: '2001', level: 'adset', status: 'paused' });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.status, 'PAUSED');
    assert.equal(body.name, 'TX set A');
    assert.equal(body.campaignName, 'LSS TX');
    assert.equal(calls[0].url, 'https://graph.facebook.com/v19.0/2001');
    assert.deepEqual(calls[0].body, { status: 'PAUSED', access_token: 'write-token' });

    const grid = await (await fetch(`${base}/api/campaigns/grid`)).json();
    const set = grid.campaigns.find(c => c.id === '1001').adsets[0];
    assert.equal(set.status, 'PAUSED');
    assert.equal(set.ads[0].status, 'ADSET_PAUSED');
    assert.equal(set.changedAt, '2026-12-15T18:00:00.000Z');

    const saved = readStatusFile(path.join(dir, 'campaign-status.json'));
    assert.equal(saved.overrides['2001'].status, 'PAUSED');
    assert.equal(saved.history.length, 1);
    const history = await (await fetch(`${base}/api/campaigns/history`)).json();
    assert.equal(history.history[0].id, '2001');

    const denied = await post(base, { id: '9999', level: 'campaign', status: 'ACTIVE' });
    assert.equal(denied.status, 502);
    assert.match((await denied.json()).error, /ads_management/);
    assert.equal(readStatusFile(path.join(dir, 'campaign-status.json')).history.length, 1);
  });
});

test('changeStatus refuses unknown ids when knownOnly, corrects the level for known ids, logs the caller', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campaigns-cs-'));
  const file = path.join(dir, 'campaign-status.json');
  const calls = [];
  const fetchStub = async (url, init) => { calls.push(url); return { json: async () => ({ success: true }) }; };
  try {
    const grid = buildGrid(dashboard);
    const unknown = await changeStatus({ id: '424242', level: 'ad', status: 'PAUSED', grid, file, fetch: fetchStub, token: 't', knownOnly: true });
    assert.equal(unknown.code, 404);
    assert.equal(calls.length, 0);
    const fixed = await changeStatus({ id: '3002', level: 'campaign', status: 'paused', grid, file, fetch: fetchStub, token: 't', knownOnly: true, ip: '203.0.113.9', now: Date.parse('2026-12-15T18:00:00Z') });
    assert.equal(fixed.code, 200);
    assert.equal(fixed.body.level, 'ad');
    assert.equal(fixed.body.name, 'Ad two');
    assert.equal(calls[0], 'https://graph.facebook.com/v19.0/3002');
    assert.equal(readStatusFile(file).history[0].ip, '203.0.113.9');
    const noToken = await changeStatus({ id: '3001', level: 'ad', status: 'ACTIVE', grid, file, fetch: fetchStub, token: '' });
    assert.equal(noToken.code, 502);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('public rate guard allows max changes per window then refuses, and forgets old ones', () => {
  const rate = { max: 2, windowMs: 1000 };
  assert.equal(publicRateOk(1000, rate), true);
  assert.equal(publicRateOk(1100, rate), true);
  assert.equal(publicRateOk(1200, rate), false);
  assert.equal(publicRateOk(2500, rate), true);
});
