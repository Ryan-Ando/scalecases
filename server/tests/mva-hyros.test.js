import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMetaClient } from '../mva/metaRead.js';
import { advanceHyros, orderBySpend } from '../mva/hyrosRead.js';
import { runRefresh } from '../mva/refresh.js';
import { readJson } from '../mva/store.js';

const index = { adIds: { ad: 'act_busy', other: 'act_quiet' }, adsetIds: { set: 'act_busy' }, campaignIds: {} };

function lead(id, adset) {
  return {
    email: id,
    creationDate: '2026-10-01T12:00:00Z',
    lastSource: { adSource: { adSourceId: adset } },
  };
}

function clicksFor(adId) {
  return { result: [{ date: '2026-12-06T18:00:00Z', trackedUrl: 'https://x.test/next-steps', parsedParameters: { h_ad_id: adId, fbc_id: 'set', fbclid: 'x' } }] };
}

test('each account stops at its click budget and the next run fetches the rest without repeating a cached lead', async () => {
  // 120 leads on act_busy: 3 batches of 50/50/20. A budget of 2 calls fetches 100.
  const busy = Array.from({ length: 120 }, (_, i) => ({ ...lead(`l${i}@x.test`, 'set'), id: `H${i}` }));
  const idsOf = path => (new URLSearchParams(path.split('?')[1]).get('leadIds') || '').split(',').map(v => v.replace(/"/g, ''));
  const answer = ids => ({ result: ids.map(id => ({ ...clicksFor('ad').result[0], leadId: id })) });
  const client = {
    async get(path) {
      if (path.startsWith('leads?')) return { result: busy, nextPageId: '' };
      return answer(idsOf(path));
    },
  };
  const first = await advanceHyros({
    client, accounts: ['act_busy', 'act_quiet'], index, cache: { leads: [] },
    now: new Date('2026-12-07T20:00:00Z'), fromDate: '2026-09-24', toDate: '2026-12-07',
    listBudget: 5, accountBudget: 2, cycleCap: 20,
  });
  assert.equal(first.statuses.act_busy.status, 'partial');
  assert.equal(first.statuses.act_busy.calls, 2);
  assert.equal(first.statuses.act_busy.pending, 20);
  assert.equal(first.list.complete, true);
  const fetched = new Set(first.cache.leads.filter(row => row.fetchedAt).flatMap(row => row.hyrosIds));
  assert.equal(fetched.size, 100);

  const again = [];
  const second = await advanceHyros({
    client: {
      async get(path) {
        if (path.startsWith('leads?')) return { result: busy, nextPageId: '' };
        const ids = idsOf(path);
        again.push(...ids);
        return answer(ids);
      },
    },
    accounts: ['act_busy', 'act_quiet'], index, cache: first.cache,
    now: new Date('2026-12-07T20:00:00Z'), fromDate: '2026-09-24', toDate: '2026-12-07',
    listBudget: 5, accountBudget: 2, cycleCap: 20,
  });
  assert.equal(second.statuses.act_busy.status, 'ready');
  assert.equal(again.length, 20);
  assert.equal(again.some(id => fetched.has(id)), false);
});

test('the busiest Meta account is fetched first', () => {
  assert.deepEqual(orderBySpend(['act_quiet', 'act_busy'], [
    { accountId: 'act_quiet', metrics: { d3: { spend: 10 } } },
    { accountId: 'act_busy', metrics: { d3: { spend: 90 } } },
  ]), ['act_busy', 'act_quiet']);
});

test('a Hyros cap still publishes the Meta table with Hyros marked pending', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-hyros-'));
  const metaClient = createMetaClient({
    token: 't', sleep: async () => {},
    fetch: async (url) => ({ json: async () => {
      if (url.includes('/ads?')) return { data: [{ id: 'ad', name: 'Ad', effective_status: 'ACTIVE', adset_id: 'set', campaign_id: 'camp', created_time: '2026-12-01T00:00:00Z' }] };
      if (url.includes('lifetime_budget')) return { camp: { id: 'camp', name: 'LSS - CA', effective_status: 'ACTIVE', daily_budget: '1000' } };
      if (url.includes('ids=')) return { set: { id: 'set', name: 'Set', effective_status: 'ACTIVE', campaign_id: 'camp' } };
      return { data: [] };
    } }),
  });
  const result = await runRefresh({
    dir,
    now: new Date('2026-12-07T20:00:00Z'),
    accounts: ['act_1125965718442560'],
    metaClient,
    hyrosClient: { calls: () => 0, get: async () => { throw new Error('Hyros call cap (400) reached'); } },
  });
  assert.equal(result.ok, true);
  const dashboard = readJson(path.join(dir, 'dashboard.json'));
  assert.equal(dashboard.ready, true);
  assert.equal(dashboard.adsets.length, 1);
  assert.equal(dashboard.hyros.byAccount.act_1125965718442560.status, 'pending');
  assert.equal(dashboard.adsets[0].hyrosStatus, 'pending');
});
