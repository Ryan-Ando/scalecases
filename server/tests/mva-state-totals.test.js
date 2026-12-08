import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMetaClient, pullTotals } from '../mva/metaRead.js';
import { runRefresh } from '../mva/refresh.js';
import { computeStateTotals, stateFromStage } from '../mva/stateTotals.js';
import { readJson } from '../mva/store.js';
import { allWindows } from '../mva/time.js';

const NOW = new Date('2026-12-08T18:00:00Z');
const W = allWindows(NOW);
const ACCT = 'act_758516163121709';

function metaClient(handler, options = {}) {
  return createMetaClient({ token: 't', callCap: 80, sleep: async () => {}, ...options, fetch: async (url) => ({ json: async () => handler(url) }) });
}
const range = key => ({ date_start: W[key].start, date_stop: W[key].end });

function totalsHandler(urls) {
  return (url) => {
    urls.push(url);
    if (url.includes('level=campaign')) {
      return { data: [
        { campaign_id: 'c-tx2', campaign_name: 'CBO TX 2', spend: '1430', ...range('d3') },
        { campaign_id: 'c-tx2', campaign_name: 'CBO TX 2', spend: '3325', ...range('d5') },
        { campaign_id: 'c-tx2', campaign_name: 'CBO TX 2', spend: '101624', ...range('d30') },
        { campaign_id: 'c-tx', campaign_name: 'CBO TX', spend: '9234', ...range('d3') },
        { campaign_id: 'c-tx', campaign_name: 'CBO TX', spend: '15756', ...range('d5') },
        { campaign_id: 'c-tx', campaign_name: 'CBO TX', spend: '58059', ...range('d30') },
      ] };
    }
    if (url.includes('level=adset')) {
      return { data: [
        { adset_id: 's-paused', campaign_id: 'c-tx2', campaign_name: 'CBO TX 2', ...range('d30') },
        { adset_id: 's-live', campaign_id: 'c-tx', campaign_name: 'CBO TX', ...range('d30') },
      ] };
    }
    return { data: [] };
  };
}

test('pullTotals is two unfiltered GETs per account: campaign spend for 3 windows and a 30D ad set index', async () => {
  const urls = [];
  const out = await pullTotals({ client: metaClient(totalsHandler(urls)), accounts: [ACCT], windows: W, token: 't' });
  assert.equal(urls.length, 2);
  for (const url of urls) assert.equal(new URL(url).searchParams.get('filtering'), null, 'no status filter');
  const campaignUrl = new URL(urls[0]);
  assert.equal(campaignUrl.searchParams.get('level'), 'campaign');
  const ranges = JSON.parse(campaignUrl.searchParams.get('time_ranges'));
  assert.deepEqual(ranges, [W.d3, W.d5, W.d30].map(w => ({ since: w.start, until: w.end })));
  assert.equal(ranges[0].until, '2026-12-08', 'windows end today, same as the active pull');
  const adsetUrl = new URL(urls[1]);
  assert.equal(adsetUrl.searchParams.get('level'), 'adset');
  assert.deepEqual(JSON.parse(adsetUrl.searchParams.get('time_ranges')), [{ since: W.d30.start, until: W.d30.end }]);
  const tx2 = out.campaigns.find(c => c.id === 'c-tx2');
  assert.deepEqual(tx2.spend, { d3: 1430, d5: 3325, d30: 101624 });
  assert.equal(tx2.accountId, ACCT);
  assert.deepEqual(out.adsets.map(a => [a.id, a.campaignId]), [['s-paused', 'c-tx2'], ['s-live', 'c-tx']]);
  assert.deepEqual(out.unavailable, []);
});

test('a failing account is reported, not thrown', async () => {
  const out = await pullTotals({
    client: metaClient(() => ({ error: { message: '(#200) no ads_read' } })), accounts: [ACCT], windows: W, token: 't',
  });
  assert.equal(out.campaigns.length, 0);
  assert.equal(out.unavailable[0].account, ACCT);
});

function lead(id, state, clicks, created = '2026-11-01') {
  return { id, state, creationDate: created, fetchedAt: 'x', clicks };
}
const ns = (date, adId, adsetId) => ({ date, trackedUrl: 'https://x/next-steps', adId: adId || '', adsetId: adsetId || '', facebook: !!(adId || adsetId) });

test('paused ad set leads count for their campaign; unattributed leads count in their Hyros state', () => {
  const totals = {
    campaigns: [
      { id: 'c-tx2', name: 'CBO TX 2', accountId: ACCT, spend: { d3: 1430, d5: 3325, d30: 101624 } },
      { id: 'c-tx', name: 'CBO TX', accountId: ACCT, spend: { d3: 9234, d5: 15756, d30: 58059 } },
      { id: 'c-ca', name: 'LSS CBO CA', accountId: ACCT, spend: { d3: 1000, d5: 1000, d30: 1000 } },
    ],
    adsets: [{ id: 's-paused', campaignId: 'c-tx2' }],
    unavailable: [],
  };
  const active = { campaigns: [{ id: 'c-tx', name: 'CBO TX', accountId: ACCT }], adsets: [{ id: 's-live', campaignId: 'c-tx' }], ads: [{ id: 'ad-live', campaignId: 'c-tx' }] };
  const leads = [
    lead('paused', 'TX', [ns('2026-12-07', 'ad-gone', 's-paused')]),
    lead('live', 'TX', [ns('2026-12-07', 'ad-live', 's-live')]),
    lead('noclick', 'TX', [{ date: '2026-12-07', trackedUrl: 'https://x/next-steps', adId: '', adsetId: '', facebook: false }]),
    lead('deleted', 'CA', [ns('2026-12-07', 'ad-x', 's-deleted')]),
    lead('old', 'TX', [ns('2026-11-20', 'ad-live', 's-live')]),
  ];
  const out = computeStateTotals({ totals, active, leads, windows: W, now: NOW });
  const tx = out.states.find(s => s.state === 'TX');
  assert.equal(tx.d3.spend, 1430 + 9234);
  assert.equal(tx.d3.attributedLeads, 2, 'live and paused ad set leads both count');
  assert.equal(tx.d3.unattributedLeads, 1);
  assert.equal(tx.d3.hyrosLeads, 3);
  assert.equal(tx.d3.cpl, (1430 + 9234) / 3);
  assert.equal(tx.d30.hyrosLeads, 4);
  const ca = out.states.find(s => s.state === 'CA');
  assert.equal(ca.d3.attributedLeads, 0);
  assert.equal(ca.d3.unattributedLeads, 1, 'ad set missing from every index is unmapped, counted by Hyros state');
  assert.deepEqual(out.unattributed.d3, { total: 2, noFacebookClick: 1, unmapped: 1, byState: { TX: 1, CA: 1 } });
  assert.equal(out.campaigns['c-tx2'].d3.hyrosLeads, 1);
  assert.equal(out.campaigns['c-tx2'].d3.cpl, 1430);
  assert.equal(out.all.state, 'All states');
  assert.equal(out.all.d3.spend, 1430 + 9234 + 1000);
  assert.equal(out.all.d3.hyrosLeads, 4);
  assert.equal(out.complete, true);
  assert.deepEqual(out.states.map(s => s.state), ['TX', 'CA']);
});

test('missing accounts mark the totals incomplete', () => {
  const out = computeStateTotals({ totals: { campaigns: [], adsets: [], unavailable: [{ account: ACCT, reason: 'x' }] }, leads: [], windows: W, now: NOW });
  assert.equal(out.complete, false);
  assert.deepEqual(out.unavailableAccounts, [ACCT]);
  assert.equal(out.all.d30.cpl, null);
});

test('Hyros state comes from the current stage name only when it is a US state', () => {
  assert.equal(stateFromStage({ currentStage: { name: 'tx' } }), 'TX');
  assert.equal(stateFromStage({ currentStage: { name: 'Signed' } }), '');
  assert.equal(stateFromStage({}), '');
});

test('refresh publishes stateTotals beside the unchanged live ad set rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-totals-'));
  const urls = [];
  const totals = totalsHandler([]);
  const client = metaClient(url => {
    urls.push(url);
    if (url.includes('/ads?')) return { data: [{ id: 'ad-live', name: 'Ad', effective_status: 'ACTIVE', adset_id: 's-live', campaign_id: 'c-tx' }] };
    if (url.includes('/insights') && !url.includes('filtering')) return totals(url);
    if (url.includes('/insights') && url.includes('level=adset')) return { data: [{ adset_id: 's-live', campaign_id: 'c-tx', spend: '9234', ...range('d3') }] };
    if (url.includes('/insights')) return { data: [{ ad_id: 'ad-live', adset_id: 's-live', campaign_id: 'c-tx', spend: '9234', ...range('d3') }] };
    if (url.includes('lifetime_budget')) return { 'c-tx': { id: 'c-tx', name: 'CBO TX', effective_status: 'ACTIVE', daily_budget: '400000' } };
    if (url.includes('ids=')) return { 's-live': { id: 's-live', name: 'Live set', effective_status: 'ACTIVE', campaign_id: 'c-tx' } };
    return { data: [] };
  });
  const result = await runRefresh({
    dir, now: NOW, accounts: [ACCT], metaClient: client,
    hyrosClient: { calls: () => 0, get: async () => { throw new Error('Hyros call cap (400) reached'); } },
  });
  assert.equal(result.ok, true);
  assert.equal(result.calls.meta, 7, 'five active-only GETs plus two all-status GETs');
  const dashboard = readJson(path.join(dir, 'dashboard.json'));
  assert.equal(dashboard.adsets.length, 1, 'live rows unchanged');
  assert.equal(dashboard.adsets[0].windows.d3.spend, 9234);
  const tx = dashboard.stateTotals.states.find(s => s.state === 'TX');
  assert.equal(tx.d3.spend, 1430 + 9234, 'paused CBO TX 2 spend is in the state total');
  assert.equal(tx.d30.spend, 101624 + 58059);
  assert.ok(dashboard.stateTotals.campaigns['c-tx2']);
});

test('lead records keep their Hyros state, and a paused ad set in the index classifies the lead to its account', async () => {
  const { advanceHyros, buildIdIndex } = await import('../mva/hyrosRead.js');
  const index = buildIdIndex([], [{ id: 's-paused', accountId: ACCT }], []);
  const out = await advanceHyros({
    client: { async get(p) {
      if (p.startsWith('leads?')) return { result: [{ email: 'a@x.test', creationDate: '2026-12-07T12:00:00Z', currentStage: { name: 'TX' }, lastSource: { adSource: { adSourceId: 's-paused' } } }], nextPageId: '' };
      return { result: [] };
    } },
    accounts: [ACCT], index, cache: { leads: [], cursor: {} }, now: NOW, fromDate: '2026-10-25', toDate: '2026-12-08',
    listBudget: 2, accountBudget: 2, cycleCap: 10,
  });
  const record = out.cache.leads[0];
  assert.equal(record.state, 'TX');
  assert.equal(record.accountId, ACCT);
});
