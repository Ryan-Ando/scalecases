import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMetaClient, pullMeta } from '../mva/metaRead.js';
import { metaPublishDecision, runRefresh } from '../mva/refresh.js';
import { readJson, writeJson } from '../mva/store.js';

const GOOD = 'act_111';
const BAD = 'act_758516163121709';
const windows = { d3: { start: '2026-12-05', end: '2026-12-07' } };
const PERMISSION = '(#200) Ad account owner has NOT grant ads_management or ads_read permission';

function client(handler) {
  return createMetaClient({
    token: 'read-token',
    callCap: 40,
    sleep: async () => {},
    fetch: async (url) => ({ json: async () => handler(url) }),
  });
}

function page(url, insights) {
  if (url.includes(BAD)) return { error: { message: PERMISSION } };
  if (url.includes('/campaigns')) return { data: [{ id: 'camp', name: 'LSS - CA', effective_status: 'ACTIVE', daily_budget: '20000' }] };
  if (url.includes('/adsets')) return { data: [{ id: 'set', name: 'Set', effective_status: 'ACTIVE', campaign_id: 'camp' }] };
  if (url.includes('/ads?')) return { data: [{ id: 'ad', name: 'Ad', effective_status: 'ACTIVE', adset_id: 'set', campaign_id: 'camp' }] };
  return insights ? insights(url) : { data: [] };
}

test('an account that rejects the first read is skipped and named, and a later page keeps the previous dashboard', async () => {
  const meta = await pullMeta({
    client: client(url => page(url)),
    accounts: [BAD, GOOD],
    windows,
    token: 'read-token',
  });
  assert.equal(meta.succeeded, 1);
  assert.equal(meta.partial, null);
  assert.equal(meta.campaigns.length, 1);
  assert.equal(meta.unavailable.length, 1);
  assert.match(meta.unavailable[0].reason, /ads_read permission/);
  const decision = metaPublishDecision(meta);
  assert.equal(decision.publish, true);
  assert.equal(decision.notes[0], `account unavailable: ${BAD}: ${PERMISSION}`);

  const partialPages = () => {
    let insightCalls = 0;
    return client(url => page(url, () => {
      insightCalls += 1;
      if (insightCalls === 1) {
        return { data: [{ ad_id: 'ad', adset_id: 'set', spend: '10' }], paging: { next: `${url}&after=cursor` } };
      }
      return { error: { message: 'Please reduce the amount of data' } };
    }));
  };
  const partial = await pullMeta({
    client: partialPages(),
    accounts: [GOOD],
    windows,
    token: 'read-token',
  });
  assert.equal(partial.partial.account, GOOD);
  assert.match(partial.partial.error, /reduce the amount of data/);
  assert.equal(metaPublishDecision(partial).publish, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-refresh-'));
  const dashboardPath = path.join(dir, 'dashboard.json');
  writeJson(dashboardPath, { ready: true, marker: 'previous' });
  const result = await runRefresh({
    dir,
    now: new Date('2026-12-07T20:00:00Z'),
    accounts: [GOOD],
    metaClient: partialPages(),
    hyrosClient: { calls: () => 0, get: async () => { throw new Error('hyros should not run'); } },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Meta pages incomplete/);
  assert.equal(readJson(dashboardPath).marker, 'previous');

  const published = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-refresh-'));
  const ok = await runRefresh({
    dir: published,
    now: new Date('2026-12-07T20:00:00Z'),
    accounts: [BAD, GOOD],
    hyAccounts: [],
    metaClient: client(url => page(url)),
    hyrosClient: { calls: () => 0, get: async () => ({ result: [] }) },
  });
  assert.equal(ok.ok, true);
  const dashboard = readJson(path.join(published, 'dashboard.json'));
  assert.equal(dashboard.ready, true);
  assert.equal(dashboard.unavailableAccounts[0], `account unavailable: ${BAD}: ${PERMISSION}`);
  assert.equal(JSON.stringify(dashboard).includes('read-token'), false);
});
