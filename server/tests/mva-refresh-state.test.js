import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMetaClient } from '../mva/metaRead.js';
import { advanceHyros, buildIdIndex } from '../mva/hyrosRead.js';
import { refreshProgress, refreshRunning, runRefresh } from '../mva/refresh.js';
import { computeStateTotals, hyrosProgress } from '../mva/stateTotals.js';
import { readJson } from '../mva/store.js';
import { allWindows } from '../mva/time.js';

const NOW = new Date('2026-12-08T18:00:00Z');
const W = allWindows(NOW);
const ACCT = 'act_758516163121709';

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function metaClient(handler) {
  return createMetaClient({ token: 't', callCap: 80, sleep: async () => {}, fetch: async (url) => ({ json: async () => handler(url) }) });
}
const range = key => ({ date_start: W[key].start, date_stop: W[key].end });
function liveHandler(url) {
  if (url.includes('/ads?')) return { data: [{ id: 'ad-live', name: 'Ad', effective_status: 'ACTIVE', adset_id: 's-live', campaign_id: 'c-tx' }] };
  if (url.includes('level=campaign')) return { data: [{ campaign_id: 'c-tx', campaign_name: 'CBO TX', spend: '900', ...range('d3') }] };
  if (url.includes('/insights') && url.includes('level=adset')) return { data: [{ adset_id: 's-live', campaign_id: 'c-tx', spend: '900', ...range('d3') }] };
  if (url.includes('/insights')) return { data: [{ ad_id: 'ad-live', adset_id: 's-live', campaign_id: 'c-tx', spend: '900', ...range('d3') }] };
  if (url.includes('lifetime_budget')) return { 'c-tx': { id: 'c-tx', name: 'CBO TX', effective_status: 'ACTIVE', daily_budget: '400000' } };
  if (url.includes('ids=')) return { 's-live': { id: 's-live', name: 'Live set', effective_status: 'ACTIVE', campaign_id: 'c-tx' } };
  return { data: [] };
}

test('runRefresh records startedAt, finishedAt and lastError, and refuses a second concurrent run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-progress-'));
  const hold = deferred();
  const hyros = { calls: () => 0, get: async () => { await hold.promise; return { result: [], nextPageId: '' }; } };
  const first = runRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: metaClient(liveHandler), hyrosClient: hyros });
  assert.equal(refreshRunning(), true, 'the flag is set synchronously');
  const during = refreshProgress();
  assert.equal(during.running, true);
  assert.ok(during.startedAt);
  assert.equal(during.finishedAt, null);
  const second = await runRefresh({ dir, now: NOW, accounts: [ACCT], metaClient: metaClient(liveHandler), hyrosClient: hyros });
  assert.deepEqual(second, { ok: false, reason: 'already running' });
  assert.equal(refreshProgress().startedAt, during.startedAt, 'the refused call did not reset the run state');
  hold.resolve();
  const result = await first;
  assert.equal(result.ok, true);
  const after = refreshProgress();
  assert.equal(after.running, false);
  assert.ok(after.finishedAt);
  assert.equal(after.lastError, null);

  const failed = await runRefresh({
    dir, now: NOW, accounts: [ACCT], hyrosClient: hyros,
    metaClient: metaClient(() => ({ error: { message: '(#200) no ads_read' } })),
  });
  assert.equal(failed.ok, false);
  const bad = refreshProgress();
  assert.equal(bad.running, false);
  assert.ok(bad.lastError);
  assert.ok(bad.finishedAt);
});

test('stateTotals is incomplete while Hyros is partial and complete once it is ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-partial-'));
  const capped = await runRefresh({
    dir, now: NOW, accounts: [ACCT], metaClient: metaClient(liveHandler),
    hyrosClient: { calls: () => 0, get: async () => { throw new Error('Hyros call cap (360) reached'); } },
  });
  assert.equal(capped.ok, true);
  const partial = readJson(path.join(dir, 'dashboard.json')).stateTotals;
  assert.equal(partial.complete, false);
  assert.equal(partial.hyrosPartial, true);
  assert.deepEqual(partial.unavailableAccounts, []);

  const done = await runRefresh({
    dir, now: NOW, accounts: [ACCT], metaClient: metaClient(liveHandler),
    hyrosClient: { calls: () => 1, get: async () => ({ result: [], nextPageId: '' }) },
  });
  assert.equal(done.ok, true);
  const ready = readJson(path.join(dir, 'dashboard.json')).stateTotals;
  assert.equal(ready.complete, true);
  assert.equal(ready.hyrosPartial, false);
  assert.equal(ready.hyrosPending, 0);
});

test('hyrosProgress and computeStateTotals treat any non-ready status, including the * bucket, as partial', () => {
  assert.deepEqual(hyrosProgress(undefined), { known: false, partial: false, pending: 0, notReady: [] });
  assert.equal(hyrosProgress({ [ACCT]: { status: 'ready', pending: 0 } }).partial, false);
  const star = hyrosProgress({ [ACCT]: { status: 'ready', pending: 0 }, '*': { status: 'partial', pending: 414 } });
  assert.equal(star.partial, true);
  assert.equal(star.pending, 414);
  assert.deepEqual(star.notReady, ['*']);
  const totals = { campaigns: [], adsets: [], unavailable: [] };
  const withStar = computeStateTotals({ totals, leads: [], windows: W, now: NOW, hyros: { '*': { status: 'partial', pending: 414 } } });
  assert.equal(withStar.complete, false);
  assert.equal(withStar.hyrosPending, 414);
  const clean = computeStateTotals({ totals, leads: [], windows: W, now: NOW, hyros: { [ACCT]: { status: 'ready', pending: 0 } } });
  assert.equal(clean.complete, true);
  const unknown = computeStateTotals({ totals, leads: [], windows: W, now: NOW });
  assert.equal(unknown.complete, true, 'no Hyros statuses given: behaves as before');
});

test('the * unclassified bucket is reported partial when the cycle cap stops the run before it is drained', async () => {
  const client = { async get(p) {
    if (p.startsWith('leads?')) {
      return { result: [1, 2, 3].map(n => ({ email: `u${n}@x.test`, creationDate: '2026-12-07T12:00:00Z', currentStage: { name: 'TX' } })), nextPageId: '' };
    }
    return { result: [] };
  } };
  const out = await advanceHyros({
    client, accounts: [ACCT], index: buildIdIndex([], [], []), cache: { leads: [], cursor: {} }, now: NOW,
    fromDate: '2026-10-25', toDate: '2026-12-08', listBudget: 1, accountBudget: 100, cycleCap: 1,
  });
  assert.equal(out.statuses['*'].status, 'pending');
  assert.equal(out.statuses['*'].pending, 3);
  assert.equal(hyrosProgress(out.statuses).partial, true);
});

test('the per-account budget, not the cycle cap, is what leaves the * bucket partial across refreshes', async () => {
  let clicks = 0;
  const client = { async get(p) {
    if (p.startsWith('leads?')) {
      // 120 leads = 3 click batches of 50/50/20; a 2-call budget leaves 20 for the next run.
      return { result: Array.from({ length: 120 }, (_, i) => ({ id: `U${i}`, email: `u${i}@x.test`, creationDate: '2026-12-07T12:00:00Z' })), nextPageId: '' };
    }
    clicks += 1;
    const ids = (new URLSearchParams(p.split('?')[1]).get('leadIds') || '').split(',').map(v => v.replace(/"/g, ''));
    return { result: ids.map(leadId => ({ leadId, date: '2026-12-07', trackedUrl: 'https://x/next-steps' })), nextPageId: '' };
  } };
  let cache = { leads: [], cursor: {} };
  const seen = [];
  for (let run = 0; run < 3; run += 1) {
    const out = await advanceHyros({
      client, accounts: [ACCT], index: buildIdIndex([], [], []), cache, now: NOW,
      fromDate: '2026-10-25', toDate: '2026-12-08', listBudget: 2, accountBudget: 2, cycleCap: 360,
    });
    cache = out.cache;
    seen.push([out.statuses['*']?.status, out.statuses['*']?.pending]);
  }
  assert.equal(seen[0][0], 'partial');
  assert.equal(seen[0][1], 20);
  assert.ok([undefined, 'ready'].includes(seen[2][0]), 'a few refreshes drain the queue, so * is gone or ready');
  assert.ok(!seen[2][1]);
  assert.equal(clicks, 3);
});
