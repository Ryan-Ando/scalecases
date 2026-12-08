import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMetaClient, pullMeta, selectAccounts } from '../mva/metaRead.js';
import { metaPublishDecision, orderAccounts, runRefresh } from '../mva/refresh.js';
import { readJson, writeJson } from '../mva/store.js';

const GOOD = 'act_111';
const BAD = 'act_758516163121709';
const BIG = 'act_big';
const windows = { d3: { start: '2026-12-05', end: '2026-12-07' } };
const PERMISSION = '(#200) Ad account owner has NOT grant ads_management or ads_read permission';

function insightRow(level) {
  return {
    ad_id: level === 'ad' ? 'ad' : undefined,
    ad_name: 'Ad',
    adset_id: 'set',
    adset_name: 'Set',
    campaign_id: 'camp',
    campaign_name: 'LSS - CA',
    spend: '10',
    impressions: '100',
    date_start: windows.d3.start,
    date_stop: windows.d3.end,
  };
}

function page(url) {
  if (url.includes(BAD) || url.includes(BIG)) return { error: { message: PERMISSION } };
  if (url.includes('/ads?')) {
    return { data: [{ id: 'ad', name: 'Ad', effective_status: 'ACTIVE', adset_id: 'set', campaign_id: 'camp', created_time: '2026-12-01T00:00:00+0000' }] };
  }
  if (url.includes('/insights') && url.includes('level=adset')) return { data: [insightRow('adset')] };
  if (url.includes('/insights')) return { data: [insightRow('ad')] };
  if (url.includes('lifetime_budget')) return { camp: { id: 'camp', name: 'LSS - CA', effective_status: 'ACTIVE', daily_budget: '20000' } };
  if (url.includes('ids=')) return { set: { id: 'set', name: 'Set', effective_status: 'ACTIVE', campaign_id: 'camp' } };
  return { data: [] };
}

function client(handler, options = {}) {
  return createMetaClient({
    token: 'read-token',
    callCap: 80,
    sleep: async () => {},
    ...options,
    fetch: async (url) => ({ json: async () => handler(url) }),
  });
}

test('active-only reads stay on the allowlist and a delivered account is five GETs', async () => {
  const urls = [];
  const one = await pullMeta({
    client: client(url => { urls.push(url); return page(url); }),
    accounts: [GOOD],
    windows,
    token: 'read-token',
  });
  assert.equal(one.succeeded, 1);
  assert.equal(one.calls, 5);
  assert.equal(urls.length, 5);
  assert.ok(urls.some(url => url.includes('/ads?') && url.includes('effective_status') && url.includes('ACTIVE')));
  assert.ok(urls.some(url => url.includes('level=ad&') && url.includes('ad.effective_status')));
  assert.ok(urls.some(url => url.includes('level=adset') && url.includes('adset.effective_status')));
  assert.equal(urls.some(url => url.includes('time_range=') && !url.includes('time_ranges=')), false);
  assert.deepEqual(selectAccounts(
    ['act_1125965718442560', 'act_398928359758242', 'act_758516163121709', 'act_29300658139571561'],
    ['1125965718442560', 'act_758516163121709'],
  ), ['act_1125965718442560', 'act_758516163121709']);
});

test('an unreadable account is skipped, a finished account is published, and a capped account does not discard it', async () => {
  let calls = 0;
  const meta = await pullMeta({
    client: client(url => { calls += 1; return page(url); }),
    accounts: [BAD, GOOD],
    windows,
    token: 'read-token',
  });
  assert.equal(meta.succeeded, 1);
  assert.equal(meta.campaigns.length, 1);
  assert.equal(meta.accountCounts[GOOD], 1);
  assert.equal(calls, 6);
  assert.match(meta.unavailable[0].reason, /ads_read permission/);
  const decision = metaPublishDecision(meta);
  assert.equal(decision.publish, true);
  assert.equal(decision.notes[0], `account unavailable: ${BAD}: ${PERMISSION}`);

  const partialClient = () => {
    let insightCalls = 0;
    return client(url => {
      if (!url.includes('/insights')) return page(url);
      insightCalls += 1;
      if (insightCalls === 1) return { data: [insightRow('ad')], paging: { next: `${url}&after=cursor` } };
      return { error: { message: 'Please reduce the amount of data' } };
    });
  };
  const partial = await pullMeta({ client: partialClient(), accounts: [GOOD], windows, token: 'read-token' });
  assert.equal(partial.succeeded, 0);
  assert.match(partial.unavailable[0].reason, /^partial:/);
  assert.equal(metaPublishDecision(partial).publish, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-refresh-'));
  const dashboardPath = path.join(dir, 'dashboard.json');
  writeJson(dashboardPath, { ready: true, marker: 'previous' });
  const kept = await runRefresh({
    dir,
    now: new Date('2026-12-07T20:00:00Z'),
    accounts: [GOOD],
    metaClient: partialClient(),
    hyrosClient: { calls: () => 0, get: async () => { throw new Error('hyros should not run'); } },
  });
  assert.equal(kept.ok, false);
  assert.match(kept.error, /account unavailable: act_111: partial:/);
  assert.equal(readJson(dashboardPath).marker, 'previous');

  let bigPages = 0;
  const capped = await pullMeta({
    client: client(url => {
      if (url.includes(BIG) && url.includes('/ads?')) {
        return { data: [{ id: 'big-ad', name: 'Big', effective_status: 'ACTIVE', adset_id: 'big-set', campaign_id: 'big-camp' }] };
      }
      if (url.includes(BIG) && url.includes('/insights')) {
        bigPages += 1;
        return { data: [], paging: { next: `${url}&after=${bigPages}` } };
      }
      if (url.includes('/insights')) return { data: [] };
      return { data: [] };
    }, { perAccountBudget: 2, callCap: 20 }),
    accounts: [BIG, GOOD],
    windows,
    token: 'read-token',
  });
  assert.equal(capped.succeeded, 1);
  assert.equal(capped.accountCounts[GOOD], 0);
  assert.match(capped.unavailable[0].reason, /^cap:/);
  assert.equal(metaPublishDecision(capped).publish, true);
  assert.deepEqual(orderAccounts(
    [BIG, GOOD, BAD],
    { accountCounts: { [BIG]: 40, [GOOD]: 1 }, unavailableAccounts: [`account unavailable: ${BAD}: cap: budget`] },
  ), [GOOD, BIG, BAD]);
});
