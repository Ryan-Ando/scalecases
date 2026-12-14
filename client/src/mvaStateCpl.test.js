import test from 'node:test';
import assert from 'node:assert/strict';
import { rowsOf, statusLine } from './mvaStateCpl.js';

test('status line covers loading, failure, stale and missing spend', () => {
  assert.equal(statusLine(null).tone, 'muted');
  assert.equal(statusLine({ ok: false, lastError: 'HTTP 500' }).tone, 'error');
  const fresh = statusLine({ generatedAt: '2026-12-14T20:00:00Z' }, Date.parse('2026-12-14T20:00:30Z'));
  assert.equal(fresh.tone, 'muted');
  assert.equal(fresh.text.includes('min ago'), false);
  const noSpend = statusLine({ generatedAt: '2026-12-14T20:00:00Z', spendAvailable: false, rowFields: ['id', 'cost2'] }, Date.parse('2026-12-14T20:05:00Z'));
  assert.equal(noSpend.tone, 'warn');
  assert.ok(noSpend.text.includes('cost2'));
});

test('rows with nothing in either window are hidden', () => {
  const doc = { states: [
    { state: 'CA', d1: { spend: 0, leads: 0 }, d5: { spend: 10, leads: 0 } },
    { state: 'WA', d1: { spend: 0, leads: 0 }, d5: { spend: 0, leads: 0 } },
  ] };
  assert.deepEqual(rowsOf(doc).map(r => r.state), ['CA']);
});
