import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { IDLE, refreshView, runRefreshFlow, updatedLine } from './mvaRefresh.js';
import { formatPt, relativeAge } from './mvaFreshness.js';

const reply = (status, body = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const noSleep = async () => {};

function harness({ post, statuses, reloadFails = false } = {}) {
  const queue = [...statuses];
  const log = { phases: [], posts: 0, polls: 0, reloads: 0 };
  return {
    log,
    options: {
      post: async () => { log.posts += 1; return post(); },
      getStatus: async () => {
        log.polls += 1;
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      reload: async () => { log.reloads += 1; if (reloadFails) throw new Error('reload failed'); },
      onChange: state => log.phases.push(state.phase),
      sleep: noSleep,
      pollMs: 1,
    },
  };
}

test('click: POST once, show Refreshing, poll until it stops, then reload', async () => {
  const h = harness({
    post: () => reply(202, { ok: true }),
    statuses: [{ running: true }, { running: true }, { running: false, finishedAt: 'x', lastError: null }],
  });
  const result = await runRefreshFlow(h.options);
  assert.equal(result.phase, 'done');
  assert.equal(h.log.posts, 1);
  assert.equal(h.log.polls, 3);
  assert.equal(h.log.reloads, 1);
  assert.deepEqual(h.log.phases, ['starting', 'running', 'done']);
});

test('a refresh that ends with lastError shows the error inline and still reloads', async () => {
  const h = harness({ post: () => reply(202), statuses: [{ running: false, lastError: 'account unavailable: act_1: no ads_read' }] });
  const result = await runRefreshFlow(h.options);
  assert.equal(result.phase, 'error');
  assert.match(result.message, /Refresh failed: account unavailable/);
  assert.equal(h.log.reloads, 1);
});

test('409 joins the run that is already going instead of failing', async () => {
  const h = harness({ post: () => reply(409, { reason: 'already running' }), statuses: [{ running: true }, { running: false }] });
  const result = await runRefreshFlow(h.options);
  assert.equal(result.phase, 'done');
  assert.equal(h.log.posts, 1);
  assert.equal(h.log.polls, 2);
});

test('429 reports the cooldown, reloads the current data and does not poll', async () => {
  const h = harness({ post: () => reply(429, { reason: 'cooldown', retryAfterSeconds: 75 }), statuses: [{ running: false }] });
  const result = await runRefreshFlow(h.options);
  assert.equal(result.phase, 'cooldown');
  assert.match(result.message, /75 s/);
  assert.equal(h.log.polls, 0);
  assert.equal(h.log.reloads, 1);
});

test('401, 500 and a network failure all end as an inline error without polling', async () => {
  for (const make of [() => reply(401, { error: 'Not logged in' }), () => reply(500, {}), () => { throw new Error('Failed to fetch'); }]) {
    const h = harness({ post: make, statuses: [{ running: false }] });
    const result = await runRefreshFlow(h.options);
    assert.equal(result.phase, 'error');
    assert.match(result.message, /^Refresh could not start/);
    assert.equal(h.log.polls, 0);
  }
  const signedOut = await runRefreshFlow(harness({ post: () => reply(401), statuses: [{}] }).options);
  assert.match(signedOut.message, /signed out/);
});

test('a few failed status polls are tolerated; three in a row end the wait', async () => {
  const ok = harness({ post: () => reply(202), statuses: [new Error('x'), new Error('y'), { running: false }] });
  assert.equal((await runRefreshFlow(ok.options)).phase, 'done');
  const lost = harness({ post: () => reply(202), statuses: [new Error('down')] });
  const result = await runRefreshFlow(lost.options);
  assert.equal(result.phase, 'error');
  assert.match(result.message, /Lost contact/);
  assert.equal(lost.log.polls, 3);
});

test('polling gives up after the max wait', async () => {
  const h = harness({ post: () => reply(202), statuses: [{ running: true }] });
  const result = await runRefreshFlow({ ...h.options, pollMs: 5, maxWaitMs: 20 });
  assert.equal(result.phase, 'error');
  assert.match(result.message, /still running/);
  assert.equal(h.log.polls, 4);
});

test('follow mode never POSTs', async () => {
  const h = harness({ post: () => reply(202), statuses: [{ running: true }, { running: false }] });
  const result = await runRefreshFlow({ ...h.options, follow: true });
  assert.equal(result.phase, 'done');
  assert.equal(h.log.posts, 0);
});

test('the button is disabled and says Refreshing while a run is in flight, whoever started it', () => {
  assert.deepEqual(
    (({ busy, disabled, label }) => ({ busy, disabled, label }))(refreshView({ flow: IDLE, status: { running: false } })),
    { busy: false, disabled: false, label: 'Refresh data' },
  );
  for (const input of [{ flow: { phase: 'starting' } }, { flow: { phase: 'running', message: 'x' } }, { flow: IDLE, status: { running: true } }]) {
    const view = refreshView(input);
    assert.equal(view.disabled, true);
    assert.equal(view.label, 'Refreshing…');
  }
  const failed = refreshView({ flow: { phase: 'error', message: 'Refresh failed: boom' }, status: { running: false } });
  assert.equal(failed.disabled, false);
  assert.equal(failed.tone, 'error');
  assert.equal(failed.message, 'Refresh failed: boom');
});

test('the updated line shows the pull time in Pacific time and its age', () => {
  const now = new Date('2026-12-08T23:30:00Z');
  const line = updatedLine('2026-12-08T23:00:17Z', now, { formatPt, relativeAge });
  assert.equal(line, 'Updated Dec 8, 3:00 PM PT · 29 min ago');
  assert.equal(updatedLine(null, now, { formatPt, relativeAge }), '');
});

test('the component places the button in the header and the client never touches a writer endpoint', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const view = fs.readFileSync(path.join(here, 'MvaAdsBot.jsx'), 'utf8');
  const flow = fs.readFileSync(path.join(here, 'mvaRefresh.js'), 'utf8');
  assert.ok(view.indexOf('data-testid="refresh-data"') < view.indexOf('<FreshnessBanner'), 'button is above the banner');
  assert.ok(view.includes('`${BASE}/api/mva/refresh`'));
  assert.ok(view.includes("method: 'POST'"));
  // Two POSTs: the main refresh and the separate All-states totals refresh. Nothing else writes.
  assert.equal((view.match(/method: 'POST'/g) || []).length, 2, 'the only POSTs are the two refreshes');
  assert.ok(view.includes('`${BASE}/api/mva/all-states/refresh`'));
  for (const phrase of ['/api/hyros', '/api/ghl', '/api/sheets', '/api/digest', '/api/facebook', 'sync-cpl', 'run-all', 'refresh-cpl']) {
    assert.equal(view.includes(phrase) || flow.includes(phrase), false, phrase);
  }
  assert.ok(view.includes('data-testid="hyros-loading"'));
});
