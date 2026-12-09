import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { allStatesButton, allStatesRow, allStatesUpdated } from './mvaAllStates.js';
import { formatPt, relativeAge } from './mvaFreshness.js';

const payload = {
  refreshed: true,
  running: false,
  result: {
    generatedAt: '2026-12-09T01:40:00.000Z',
    complete: true,
    hyros: { pending: 0 },
    row: {
      d5: { spend: 147000, hyrosLeads: 480, cpl: 306.25, unattributedLeads: 40 },
      d3: { spend: 87000, hyrosLeads: 280, cpl: 310.71 },
      d30: { spend: 862000, hyrosLeads: 2780, cpl: 310.07 },
    },
  },
};

test('before the first press the row is blank and the line says Not refreshed yet', () => {
  const view = allStatesRow({ refreshed: false, result: null });
  assert.equal(view.refreshed, false);
  assert.equal(view.row.state, 'All states');
  assert.equal(view.row.d30.cpl, null);
  assert.equal(allStatesUpdated({ refreshed: false }, new Date(), { formatPt, relativeAge }), 'Not refreshed yet');
  assert.equal(allStatesRow(null).refreshed, false);
});

test('after a refresh the row shows the separate result and its own Updated line', () => {
  const view = allStatesRow(payload);
  assert.equal(view.row.d30.hyrosLeads, 2780);
  assert.equal(view.row.d5.unattributedLeads, 40);
  assert.equal(view.partial, false);
  const line = allStatesUpdated(payload, new Date('2026-12-09T01:43:00.000Z'), { formatPt, relativeAge });
  assert.match(line, /^Updated Dec 8, 5:40 PM PT · 3 min ago$/);
  assert.equal(allStatesRow({ ...payload, result: { ...payload.result, complete: false, hyros: { pending: 12 } } }).pending, 12);
});

test('button: busy while the server runs it, cooldown and failure messages', () => {
  assert.equal(allStatesButton({ payload }).label, 'Refresh totals');
  assert.equal(allStatesButton({ payload: { ...payload, running: true } }).disabled, true);
  assert.equal(allStatesButton({ flow: { phase: 'cooldown', message: 'wait' }, payload }).tone, 'warn');
  const failed = allStatesButton({ payload: { ...payload, lastError: 'Meta spend unavailable' } });
  assert.equal(failed.tone, 'error');
  assert.match(failed.message, /last good numbers/);
});

test('the page draws the All-states row from the separate refresh, not from the main state table', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(dir, 'MvaAdsBot.jsx'), 'utf8');
  assert.equal(src.includes('[...byState.states, byState.all]'), false, 'main table no longer appends its own All-states row');
  assert.ok(src.includes('/api/mva/all-states/refresh'));
  assert.ok(src.includes('data-testid="refresh-totals"'));
  assert.ok(src.includes('allStatesRow('));
});
