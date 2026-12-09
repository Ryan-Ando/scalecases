import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceHyros, buildIdIndex, clickNeed, createHyrosClient, HYROS_CACHE_VERSION, hyrosSummary, migrateCache, ptDate,
} from '../mva/hyrosRead.js';
import { creditsForWindow } from '../mva/leads.js';
import { computeStateTotals } from '../mva/stateTotals.js';

const ACCT = 'act_1';
const NOW = new Date('2026-12-08T23:00:00Z'); // 3 PM PT
const WINDOW = { fromDate: '2026-10-25', toDate: '2026-12-08' };
const index = buildIdIndex([{ id: 'ad1', adsetId: 'set1', campaignId: 'camp1', accountId: ACCT }], [], []);

function apiLead(n, created = '2026-12-08T09:00:00-08:00', adset = 'set1') {
  return { id: `L${n}`, email: `p${n}@x.test`, creationDate: created, lastSource: { adSource: { adSourceId: adset } } };
}
// leadIds="L1","L2" -> ['L1', 'L2']
const idsOf = params => (params.get('leadIds') || '').split(',').map(v => v.replace(/"/g, '')).filter(Boolean);
const nextSteps = { result: [{ date: 'Tue Dec 08 17:00:00 UTC 2026', trackedUrl: 'https://x.test/next-steps', parsedParameters: { h_ad_id: 'ad1', fbc_id: 'set1', fbclid: 'f' } }] };

// Pages of 2 leads; pageIds are only valid inside one run (like Hyros).
function pagedHyros(total, { runTag = 'r1', failClicksFor = new Set(), clicks = () => nextSteps } = {}) {
  const leads = Array.from({ length: total }, (_, i) => apiLead(i + 1));
  const seen = [];
  return {
    seen,
    async get(path) {
      seen.push(path);
      const params = new URLSearchParams(path.split('?')[1]);
      if (path.startsWith('leads?')) {
        const pageId = params.get('pageId');
        let start = 0;
        if (pageId) {
          const [tag, offset] = pageId.split(':');
          if (tag !== runTag) { const e = new Error('Hyros leads HTTP 400: The provided pageId is invalid or has expired'); e.status = 400; throw e; }
          start = Number(offset);
        }
        const slice = leads.slice(start, start + 2);
        return { result: slice, nextPageId: start + 2 < leads.length ? `${runTag}:${start + 2}` : '' };
      }
      const ids = idsOf(params);
      assert.ok(ids.length >= 1 && ids.length <= 50, 'clicks are asked for 1 to 50 lead ids per call');
      const out = [];
      for (const id of ids) {
        const email = `p${id.slice(1)}@x.test`;
        if (failClicksFor.has(email)) { const e = new Error('Hyros leads/clicks HTTP 500'); e.status = 500; throw e; }
        for (const click of clicks(email).result) out.push({ ...click, leadId: id, email });
      }
      return { result: out };
    },
  };
}

test('every run lists all pages from page one and never resumes a saved pageId', async () => {
  const first = pagedHyros(7, { runTag: 'r1' });
  const a = await advanceHyros({ client: first, accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW });
  assert.equal(a.list.complete, true);
  assert.equal(a.list.pages, 4);
  assert.equal(a.list.listed, 7);
  assert.equal(a.cache.version, HYROS_CACHE_VERSION);
  assert.equal(a.cache.cursor, undefined, 'no cursor or pageId is persisted');
  assert.equal(JSON.stringify(a.cache).includes('r1:'), false);

  const second = pagedHyros(9, { runTag: 'r2' }); // two new leads since the last run, same day
  const b = await advanceHyros({ client: second, accounts: [ACCT], index, cache: a.cache, now: new Date(NOW.getTime() + 2 * 3600e3), ...WINDOW });
  assert.equal(second.seen.filter(p => p.startsWith('leads?'))[0].includes('pageId'), false, 'run 2 starts at page one');
  assert.equal(b.list.complete, true);
  assert.equal(b.list.listed, 9, 'leads created after the earlier run are picked up');
  assert.equal(b.statuses[ACCT].status, 'ready');
  assert.equal(b.cache.leads.filter(r => r.fetchedAt).length, 9);
});

test('a non-200 list page (expired pageId) is an error, not the end of the list', async () => {
  const hy = pagedHyros(6, { runTag: 'r1' });
  let n = 0;
  const flaky = { async get(path) {
    if (path.startsWith('leads?') && path.includes('pageId')) { n += 1; if (n === 1) { const e = new Error('Hyros leads HTTP 400: expired'); e.status = 400; throw e; } }
    return hy.get(path);
  } };
  const out = await advanceHyros({ client: flaky, accounts: [ACCT], index, cache: { leads: [], list: {} }, now: NOW, ...WINDOW });
  assert.equal(out.list.complete, false);
  assert.match(out.list.error, /400/);
  assert.equal(out.statuses[ACCT].status === 'ready', false, 'never ready while the list is incomplete');
  assert.equal(hyrosSummary(out.statuses, out.list).complete, false);
  assert.equal(out.list.leadsThrough, null, 'no complete list yet, so no leads-through time');
});

test('createHyrosClient throws on any non-200 answer and on a 200 that says ERROR', async () => {
  const hy = createHyrosClient({ key: 'k', fetch: async () => ({ ok: false, status: 400, json: async () => ({ result: 'ERROR', message: ['The provided pageId is invalid or has expired'] }) }) });
  await assert.rejects(() => hy.get('leads?pageId=x'), err => err.status === 400 && /expired/.test(err.message));
  const hy2 = createHyrosClient({ key: 'k', fetch: async () => ({ ok: true, status: 200, json: async () => ({ result: 'ERROR', message: 'bad' }) }) });
  await assert.rejects(() => hy2.get('leads?x=1'), /error: bad/);
  const hy3 = createHyrosClient({ key: 'k', fetch: async () => ({ ok: false, status: 429, json: async () => ({}) }) });
  await assert.rejects(() => hy3.get('leads/clicks?email=a'), err => err.status === 429);
});

test('a failed /leads/clicks call leaves the lead pending (not zero clicks) and the next run retries it', async () => {
  const hy = pagedHyros(3, { failClicksFor: new Set(['p2@x.test']) });
  const out = await advanceHyros({ client: hy, accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW });
  const p2 = out.cache.leads.find(r => r.id === 'p2@x.test');
  assert.equal(p2.fetchedAt, '');
  assert.equal(p2.clicks, null);
  assert.ok(out.statuses[ACCT].pending >= 1);
  assert.notEqual(out.statuses[ACCT].status, 'ready');
  assert.ok(out.list.clickError, 'a 500 stops the click phase for this run');

  const retry = await advanceHyros({ client: pagedHyros(3), accounts: [ACCT], index, cache: out.cache, now: NOW, ...WINDOW });
  assert.equal(retry.cache.leads.find(r => r.id === 'p2@x.test').clicks.length, 1);
  assert.equal(retry.statuses[ACCT].status, 'ready');
});

test('creation dates are stored as Pacific YYYY-MM-DD so created-in-window and young re-checks work', async () => {
  assert.equal(ptDate('2026-12-08T09:00:00-08:00'), '2026-12-08');
  assert.equal(ptDate('2026-12-09T02:00:00Z'), '2026-12-08');
  assert.equal(ptDate('2026-12-08'), '2026-12-08');
  const out = await advanceHyros({ client: pagedHyros(1), accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW });
  const record = out.cache.leads[0];
  assert.equal(record.creationDate, '2026-12-08');
  // Created today (the window end) and clicked today: credited by last Facebook click.
  const [credit] = creditsForWindow([record], { start: '2026-12-06', end: '2026-12-08' });
  assert.equal(credit.via, 'last-fb-click');
  // Young lead with no /next-steps yet: re-checked after 2 hours; with one, after 6.
  const bare = { ...record, clicks: [], fetchedAt: NOW.toISOString() };
  assert.equal(clickNeed(bare, new Date(NOW.getTime() + 3600e3)), null);
  assert.equal(clickNeed(bare, new Date(NOW.getTime() + 2.5 * 3600e3)), 'recheck');
  assert.equal(clickNeed({ ...record, fetchedAt: NOW.toISOString() }, new Date(NOW.getTime() + 3 * 3600e3)), null);
  assert.equal(clickNeed({ ...record, fetchedAt: NOW.toISOString() }, new Date(NOW.getTime() + 7 * 3600e3)), 'recheck');
  assert.equal(clickNeed({ ...record, creationDate: '2026-11-20', fetchedAt: NOW.toISOString() }, new Date(NOW.getTime() + 7 * 3600e3)), null);
});

test('a v1 cache is migrated: cursor dropped, dates normalized, zero-click records looked up again', () => {
  const v1 = {
    leads: [
      { id: 'a@x.test', creationDate: '2026-12-07T14:45:15-08:00', clicks: [{ date: '2026-12-07', trackedUrl: 'https://x/next-steps' }], fetchedAt: '2026-12-07T23:00:00Z', accountId: ACCT },
      { id: 'b@x.test', creationDate: '2026-12-07T10:00:00-08:00', clicks: [], fetchedAt: '2026-12-07T23:00:00Z', accountId: '' },
    ],
    cursor: { fromDate: '2026-10-25', toDate: '2026-12-08', listPageId: 'stale', listDone: true, pending: {}, unclassified: [] },
  };
  const v2 = migrateCache(v1);
  assert.equal(v2.version, HYROS_CACHE_VERSION);
  assert.equal(v2.cursor, undefined);
  assert.deepEqual(v2.list, {});
  assert.equal(v2.leads[0].creationDate, '2026-12-07');
  assert.equal(v2.leads[0].fetchedAt, '2026-12-07T23:00:00Z');
  assert.equal(v2.leads[1].fetchedAt, '');
  assert.equal(v2.leads[1].clicks, null);
});

test('buckets take turns, so a big account queue cannot starve the * bucket', async () => {
  const leads = [
    ...Array.from({ length: 10 }, (_, i) => apiLead(i + 1)),
    ...Array.from({ length: 3 }, (_, i) => apiLead(100 + i, '2026-12-08T09:00:00-08:00', 'unknown-set')),
  ];
  // 120 leads for the account (3 batches) and 3 for '*'. List 1 call + 2 click calls.
  leads.push(...Array.from({ length: 110 }, (_, i) => apiLead(200 + i)));
  const clicked = [];
  const client = { async get(path) {
    if (path.startsWith('leads?')) return { result: leads, nextPageId: '' };
    clicked.push(...idsOf(new URLSearchParams(path.split('?')[1])));
    return { result: [] };
  } };
  const out = await advanceHyros({ client, accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW, cycleCap: 3 });
  const star = clicked.filter(e => /^L10\d$/.test(e)).length;
  assert.equal(star, 3, 'the * bucket got its turns inside a tight cycle cap');
  assert.equal(out.statuses['*'].status, 'ready');
  assert.equal(out.statuses[ACCT].status, 'partial');
  assert.equal(out.statuses[ACCT].pending, 70);
});

test('lists 250 per page by join date and fetches clicks 50 leads per call, matched back by leadId', async () => {
  const hy = pagedHyros(120);
  const out = await advanceHyros({ client: hy, accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW });
  const listCalls = hy.seen.filter(p => p.startsWith('leads?'));
  assert.ok(listCalls.every(p => /pageSize=250/.test(p) && /fromDate=2026-10-25/.test(p) && /toDate=2026-12-08/.test(p)));
  assert.equal(listCalls.some(p => /stage=/.test(p)), false, 'no stage filter (it would drop stage-less leads)');
  const clickCalls = hy.seen.filter(p => p.startsWith('leads/clicks?'));
  assert.equal(clickCalls.length, 3, '120 leads -> 3 batched calls');
  assert.ok(clickCalls.every(p => /pageSize=250/.test(p)));
  assert.equal(out.cache.leads.every(r => r.clicks.length === 1), true, 'each lead got exactly its own click');
  assert.equal(out.statuses[ACCT].status, 'ready');
});

test('a click batch that runs out of budget mid-pagination stays pending', async () => {
  const leads = Array.from({ length: 3 }, (_, i) => apiLead(i + 1));
  const client = { async get(path) {
    if (path.startsWith('leads?')) return { result: leads, nextPageId: '' };
    return { result: [{ leadId: 'L1', date: '2026-12-08', trackedUrl: 'https://x/next-steps' }], nextPageId: 'more' };
  } };
  const out = await advanceHyros({ client, accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW, cycleCap: 3 });
  assert.equal(out.cache.leads.every(r => r.fetchedAt === '' && r.clicks === null), true);
  assert.notEqual(out.statuses[ACCT].status, 'ready');
});

test('state totals still count every lead, paused ad sets included (method unchanged)', async () => {
  const out = await advanceHyros({ client: pagedHyros(4), accounts: [ACCT], index, cache: { leads: [] }, now: NOW, ...WINDOW });
  const windows = { d3: { start: '2026-12-06', end: '2026-12-08' }, d5: { start: '2026-12-04', end: '2026-12-08' }, d30: { start: '2026-11-09', end: '2026-12-08' } };
  const totals = { campaigns: [{ id: 'camp1', name: 'LSS TX', accountId: ACCT, spend: { d3: 400, d5: 400, d30: 400 } }], adsets: [{ id: 'set1', campaignId: 'camp1', accountId: ACCT }], unavailable: [] };
  const st = computeStateTotals({ totals, active: {}, leads: out.cache.leads, windows, now: NOW, hyros: out.statuses });
  const tx = st.states.find(s => s.state === 'TX');
  assert.equal(tx.d30.hyrosLeads, 4);
  assert.equal(tx.d30.cpl, 100);
  assert.equal(st.complete, true);
});

test('runRefresh exposes leadsThrough and complete in the dashboard and status, and a v1 cache is re-listed', async () => {
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  const { createMetaClient } = await import('../mva/metaRead.js');
  const { runRefresh } = await import('../mva/refresh.js');
  const { readJson, writeJson } = await import('../mva/store.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-full-'));
  // A frozen v1 cache: listDone for today, a saved pageId, a zero-click record.
  writeJson(path.join(dir, 'leads.json'), {
    leads: [{ id: 'p1@x.test', creationDate: '2026-12-08T09:00:00-08:00', clicks: [], fetchedAt: '2026-12-08T15:00:00Z', accountId: '' }],
    cursor: { fromDate: '2026-10-25', toDate: '2026-12-08', listPageId: 'stale', listDone: true, pending: {}, unclassified: [] },
  });
  const metaClient = createMetaClient({
    token: 't', sleep: async () => {},
    fetch: async (url) => ({ json: async () => {
      if (url.includes('/ads?')) return { data: [{ id: 'ad1', name: 'Ad', effective_status: 'ACTIVE', adset_id: 'set1', campaign_id: 'camp1', created_time: '2026-12-01T00:00:00Z' }] };
      if (url.includes('lifetime_budget')) return { camp1: { id: 'camp1', name: 'LSS TX', effective_status: 'ACTIVE', daily_budget: '1000' } };
      if (url.includes('ids=')) return { set1: { id: 'set1', name: 'Set', effective_status: 'ACTIVE', campaign_id: 'camp1' } };
      return { data: [] };
    } }),
  });
  const hy = pagedHyros(3);
  let calls = 0;
  const result = await runRefresh({
    dir, now: NOW, accounts: ['act_1125965718442560'], metaClient,
    hyrosClient: { calls: () => calls, get: async (p) => { calls += 1; return hy.get(p); } },
  });
  assert.equal(result.ok, true);
  assert.equal(hy.seen.filter(p => p.startsWith('leads?')).length, 2, 'all pages listed from page one despite the v1 listDone flag');
  assert.equal(hy.seen.some(p => p.includes('pageId=stale')), false);
  const dashboard = readJson(path.join(dir, 'dashboard.json'));
  assert.equal(dashboard.hyros.listComplete, true);
  assert.equal(dashboard.hyros.leadsThrough, NOW.toISOString());
  assert.equal(dashboard.hyros.complete, true);
  const status = readJson(path.join(dir, 'status.json'));
  assert.equal(status.hyros.leadsThrough, NOW.toISOString());
  const cache = readJson(path.join(dir, 'leads.json'));
  assert.equal(cache.version, HYROS_CACHE_VERSION);
  assert.equal(cache.cursor, undefined);
  assert.equal(cache.leads.find(r => r.id === 'p1@x.test').clicks.length, 1, 'the v1 zero-click record was looked up again');
});
