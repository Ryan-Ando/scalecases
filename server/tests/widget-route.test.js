import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createWidgetRouter, publicCampaigns, textCampaigns } from '../routes/widget.js';
import { textSummary } from '../mva/hyrosStateCpl.js';

const doc = {
  generatedAt: '2026-12-14T20:00:00Z', windows: { d1: { start: '2026-12-14', end: '2026-12-14' }, d5: { start: '2026-12-10', end: '2026-12-14' } },
  goals: { CA: 300 },
  states: [{ state: 'CA', d1: { spend: 100, leads: 1, cpl: 100 }, d5: { spend: 900, leads: 3, cpl: 300 } }],
  all: { d1: { spend: 100, leads: 1, cpl: 100 }, d5: { spend: 900, leads: 3, cpl: 300 } },
  spendAvailable: true,
};

const grid = {
  ok: true, generatedAt: '2026-12-15T15:00:00Z', goals: { TX: 300 }, note: 'Meta spend.',
  windows: { d3: { start: '2026-12-13', end: '2026-12-15' }, d5: { start: '2026-12-11', end: '2026-12-15' }, d30: { start: '2026-11-16', end: '2026-12-15' } },
  campaigns: [{
    id: '1001', name: 'LSS TX', accountId: 'act_55', state: 'TX', brand: 'LSS', status: 'ACTIVE', goal: 300, cbo: true, dailyBudget: 500,
    d3: { spend: 330, leads: 1, metaLeads: 2, cpl: 330 }, d5: { spend: 660, leads: 2, metaLeads: 3, cpl: 330 }, d30: { spend: 3300, leads: 11, metaLeads: 12, cpl: 300 },
    adsets: [{ id: '2001', name: 'TX set A', status: 'ACTIVE', dailyBudget: null, d3: { spend: 300, leads: 1, metaLeads: 2, cpl: 300 }, d5: { spend: 600, leads: 2, metaLeads: 3, cpl: 300 }, d30: { spend: 3000, leads: 10, metaLeads: 12, cpl: 300 },
      ads: [{ id: '3001', name: 'Secret ad name', status: 'ACTIVE' }] }],
  }],
};

const statusCalls = [];
let rateAllowed = true;
async function fakeStatus(args) {
  statusCalls.push(args);
  const id = String(args.id || '');
  if (!/^\d+$/.test(id)) return { code: 400, body: { ok: false, error: 'bad id' } };
  const known = grid.campaigns.some(c => c.id === id || c.adsets.some(s => s.id === id));
  if (args.knownOnly && !known) return { code: 404, body: { ok: false, error: 'unknown' } };
  return { code: 200, body: { ok: true, id, level: args.level, status: String(args.status).toUpperCase() } };
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/widget', createWidgetRouter({ key: () => 'k1', getSnapshot: () => doc, getGrid: () => grid, setStatus: fakeStatus, rateOk: () => rateAllowed }));
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('widget route refuses a bad key and serves JSON and text with the right key', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/widget/hyros-state-cpl`)).status, 401);
    assert.equal((await fetch(`${base}/api/widget/hyros-state-cpl?key=nope`)).status, 401);
    const json = await (await fetch(`${base}/api/widget/hyros-state-cpl?key=k1`)).json();
    assert.equal(json.states[0].state, 'CA');
    const text = await (await fetch(`${base}/api/widget/hyros-state-cpl?key=k1&format=text`)).text();
    assert.ok(text.includes('CA (goal $300): today CPL $100 (1 leads, $100 spend); last 5 days CPL $300'));
    assert.ok(text.includes('All states: today CPL $100'));
    assert.equal((await fetch(`${base}/api/widget/u/wrong/hyros-state-cpl.json`)).status, 404);
    assert.equal((await (await fetch(`${base}/api/widget/u/k1/hyros-state-cpl.json`)).json()).all.d5.leads, 3);
    assert.ok((await (await fetch(`${base}/api/widget/u/k1/hyros-state-cpl.txt`)).text()).startsWith('Hyros CPL by state'));
    const pub = await (await fetch(`${base}/api/widget/public/hyros-state-cpl.json`)).json();
    assert.equal(pub.states[0].goal, 300);
    assert.equal(pub.all.d5.cpl, 300);
    assert.equal('lastError' in pub, false);
    assert.equal('spendField' in pub, false);
    assert.ok((await (await fetch(`${base}/api/widget/public/hyros-state-cpl.txt`)).text()).includes('CA (goal $300)'));
  });
});

test('public campaign grid serves campaigns and ad sets with links, never ads', async () => {
  await withServer(async (base) => {
    const pub = await (await fetch(`${base}/api/widget/public/campaigns-grid.json`)).json();
    assert.equal(pub.ok, true);
    assert.equal(pub.campaigns[0].name, 'LSS TX');
    assert.equal(pub.campaigns[0].d5.cpl, 330);
    assert.equal(pub.campaigns[0].adsets[0].d5.leads, 2);
    assert.equal(pub.campaigns[0].adsManagerUrl, 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=55&selected_campaign_ids=1001');
    assert.equal(pub.campaigns[0].adsets[0].adsManagerUrl, 'https://adsmanager.facebook.com/adsmanager/manage/adsets?act=55&selected_campaign_ids=1001&selected_adset_ids=2001');
    assert.equal(pub.campaigns[0].adsets[0].switchesUrl, 'scriptable:///run?scriptName=Campaigns');
    assert.equal(pub.campaigns[0].adsets[0].offUrl, '/api/widget/public/campaigns-status.json?id=2001&status=PAUSED');
    assert.equal(pub.campaigns[0].onUrl, '/api/widget/public/campaigns-status.json?id=1001&status=ACTIVE');
    assert.ok(pub.switches.how.includes('campaigns-status.json'));
    assert.equal(JSON.stringify(pub).includes('Secret ad name'), false);
    assert.equal('ads' in pub.campaigns[0].adsets[0], false);
    const text = await (await fetch(`${base}/api/widget/public/campaigns-grid.txt`)).text();
    assert.ok(text.includes('LSS TX [On, goal $300, $500/day]: 3d CPL $330 (1 leads, $330); 5d CPL $330'));
    assert.ok(text.includes('  - TX set A [On]: 3d CPL $300'));
    assert.equal(text.includes('Secret ad name'), false);
  });
});

test('public switch accepts GET and POST without a key, only for ids in the grid, and honours the rate guard', async () => {
  await withServer(async (base) => {
    statusCalls.length = 0;
    const get = await fetch(`${base}/api/widget/public/campaigns-status.json?id=2001&status=PAUSED`);
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), { ok: true, id: '2001', level: 'campaign', status: 'PAUSED' });
    assert.equal(statusCalls[0].knownOnly, true);
    assert.equal(statusCalls[0].grid.campaigns[0].id, '1001');
    const post = await fetch(`${base}/api/widget/public/campaigns-status.json`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: '1001', level: 'campaign', status: 'ACTIVE' }) });
    assert.equal(post.status, 200);
    assert.equal((await post.json()).status, 'ACTIVE');
    assert.equal((await fetch(`${base}/api/widget/public/campaigns-status.json?id=777&status=PAUSED`)).status, 404);
    assert.equal((await fetch(`${base}/api/widget/public/campaigns-status.json`, { method: 'OPTIONS' })).status, 204);
    rateAllowed = false;
    try { assert.equal((await fetch(`${base}/api/widget/public/campaigns-status.json?id=2001&status=PAUSED`)).status, 429); }
    finally { rateAllowed = true; }
  });
});

test('public campaign grid without a dashboard says so', () => {
  assert.equal(publicCampaigns({ ok: false, note: 'No dashboard yet.' }).campaigns.length, 0);
  assert.equal(textCampaigns(null), 'Campaigns: no data yet.');
});

test('text summary without a report says so', () => {
  assert.equal(textSummary({ lastError: 'HTTP 500' }), 'Hyros CPL by state: no report yet (HTTP 500).');
});
