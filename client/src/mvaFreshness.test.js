import test from 'node:test';
import assert from 'node:assert/strict';
import { describeFreshness, relativeAge } from './mvaFreshness.js';

const NOW = new Date('2026-12-08T01:00:00Z');

function dashboard(overrides = {}) {
  return {
    ready: true,
    generatedAt: '2026-12-08T00:37:00Z',
    adsets: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    accountCounts: {
      act_1125965718442560: 2,
      act_758516163121709: 1,
    },
    hyros: {
      byAccount: {
        act_1125965718442560: { status: 'ready', pending: 0 },
        act_758516163121709: { status: 'ready', pending: 0 },
      },
    },
    ...overrides,
  };
}

test('a fresh complete snapshot is neutral and names the accounts', () => {
  const view = describeFreshness({
    status: { ok: true, schedule: { lastSuccessAt: '2026-12-08T00:37:00Z', slots: '07,09,11,13,15,17,19,21,23' } },
    dashboard: dashboard(),
    now: NOW,
  });
  assert.equal(view.empty, false);
  assert.equal(view.tone, 'neutral');
  assert.match(view.lines[0], /3 ad sets/);
  assert.match(view.lines[0], /2 accounts/);
  assert.match(view.lines[0], /B2C PPL 2560: 2/);
  assert.match(view.lines[0], /Zemsky 1709: 1/);
  assert.equal(view.lines[1], 'Hyros complete');
  assert.match(view.lines[2], /Last pulled Dec 7, 4:37 PM PT · 23 min ago/);
  assert.equal(view.lines[3], 'Next slot 7:00 PM PT');
});

test('partial Hyros names the pending leads', () => {
  const view = describeFreshness({
    dashboard: dashboard({
      hyros: { byAccount: { act_1125965718442560: { status: 'partial', pending: 40 } } },
    }),
    now: NOW,
  });
  assert.equal(view.lines[1], 'Hyros partial, 40 leads pending');
});

test('age crosses amber at 2h15m and red at 4h, and an error is red immediately', () => {
  const amber = describeFreshness({
    dashboard: dashboard({ generatedAt: new Date(NOW.getTime() - (2 * 60 + 16) * 60000).toISOString() }),
    now: NOW,
  });
  const red = describeFreshness({
    dashboard: dashboard({ generatedAt: new Date(NOW.getTime() - 4 * 60 * 60000 - 1000).toISOString() }),
    now: NOW,
  });
  const failed = describeFreshness({
    status: { ok: false, error: 'Hyros call cap (400) reached', schedule: { lastError: 'Hyros call cap (400) reached', slots: '07,09' } },
    dashboard: dashboard(),
    now: NOW,
  });
  assert.equal(amber.tone, 'amber');
  assert.equal(red.tone, 'red');
  assert.equal(failed.tone, 'red');
  assert.match(failed.error, /Hyros call cap/);
  assert.equal(relativeAge(dashboard().generatedAt, NOW), '23 min ago');
});

test('nothing pulled yet is an empty banner and does not invent a next slot', () => {
  const view = describeFreshness({ status: { ok: false, schedule: null }, dashboard: { ready: false }, now: NOW });
  assert.equal(view.empty, true);
  assert.equal(view.headline, 'No data pulled yet');
  assert.equal(view.lines.length, 0);
});

test('the unclassified * bucket counts toward the Hyros pending line', () => {
  const view = describeFreshness({
    status: { ok: true, schedule: { lastSuccessAt: '2026-12-08T00:37:00Z' } },
    dashboard: dashboard({ hyros: { byAccount: {
      act_1125965718442560: { status: 'ready', pending: 0 },
      act_758516163121709: { status: 'ready', pending: 0 },
      '*': { status: 'partial', pending: 314 },
    } } }),
    now: NOW,
  });
  assert.ok(view.lines.includes('Hyros partial, 314 leads pending'));
});
