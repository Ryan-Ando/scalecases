import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createWidgetRouter } from '../routes/widget.js';
import { textSummary } from '../mva/hyrosStateCpl.js';

const doc = {
  generatedAt: '2026-12-14T20:00:00Z', windows: { d1: { start: '2026-12-14', end: '2026-12-14' }, d5: { start: '2026-12-10', end: '2026-12-14' } },
  goals: { CA: 300 },
  states: [{ state: 'CA', d1: { spend: 100, leads: 1, cpl: 100 }, d5: { spend: 900, leads: 3, cpl: 300 } }],
  all: { d1: { spend: 100, leads: 1, cpl: 100 }, d5: { spend: 900, leads: 3, cpl: 300 } },
  spendAvailable: true,
};

async function withServer(fn) {
  const app = express();
  app.use('/api/widget', createWidgetRouter({ key: () => 'k1', getSnapshot: () => doc }));
  const server = app.listen(0);
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('widget route refuses a bad key and serves JSON and text with the right key', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/api/widget/hyros-state-cpl`)).status, 401);
    assert.equal((await fetch(`${base}/api/widget/hyros-state-cpl?key=nope`)).status, 401);
    const json = await (await fetch(`${base}/api/widget/hyros-state-cpl?key=k1`)).json();
    assert.equal(json.states[0].state, 'CA');
    const text = await (await fetch(`${base}/api/widget/hyros-state-cpl?key=k1&format=text`)).text();
    assert.ok(text.includes('CA (goal $300): today CPL $100 (1 leads, $100 spend); last 5 days CPL $300'));
    assert.ok(text.includes('All states: today CPL $100'));
    assert.equal((await fetch(`${base}/api/widget/u/wrong/hyros-state-cpl.json`)).status, 404);
    assert.equal((await (await fetch(`${base}/api/widget/u/k1/hyros-state-cpl.json`)).json()).all.d5.leads, 3);
    assert.ok((await (await fetch(`${base}/api/widget/u/k1/hyros-state-cpl.txt`)).text()).startsWith('Hyros CPL by state'));
    const pub = await (await fetch(`${base}/api/widget/public/hyros-state-cpl.json`)).json();
    assert.equal(pub.states[0].goal, 300);
    assert.equal(pub.all.d5.cpl, 300);
    assert.equal('lastError' in pub, false);
    assert.equal('spendField' in pub, false);
    assert.ok((await (await fetch(`${base}/api/widget/public/hyros-state-cpl.txt`)).text()).includes('CA (goal $300)'));
  });
});

test('text summary without a report says so', () => {
  assert.equal(textSummary({ lastError: 'HTTP 500' }), 'Hyros CPL by state: no report yet (HTTP 500).');
});
