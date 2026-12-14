import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildResult, cplWindows, rollupByState, runStateCpl } from '../mva/hyrosStateCpl.js';
import { reportRows, spendFromRow } from '../mva/nativeLeads.js';

const now = new Date('2026-12-14T20:00:00Z');   // 12:00 PT
const metric = (name, id, result) => ({ metricDTO: { name, id }, result });
const row = (id, campaign, account, leads, extra = {}) => ({
  id, adspendType: 'FACEBOOK', adSpendId: String(id),
  sourceCategory: { name: campaign }, account: { name: account },
  customMetrics: [metric(...({ 'accident connect': ['Leads Acc Con', 54670], 'B2C PPL': ['Leads B2C PPL', 54659], 'Zemsky & Salomon P.C.': ['Leads Zemsky', 54672] })[account], leads)],
  ...extra,
});

test('windows are today and the last 5 Pacific days including today', () => {
  const w = cplWindows(now);
  assert.deepEqual(w.d1, { start: '2026-12-14', end: '2026-12-14', days: 1 });
  assert.deepEqual(w.d5, { start: '2026-12-10', end: '2026-12-14', days: 5 });
});

test('spend is read from the first known field and recorded', () => {
  assert.deepEqual(spendFromRow({ cost: '12.5' }), { spend: 12.5, field: 'cost' });
  assert.deepEqual(spendFromRow({ adSpend: 3 }), { spend: 3, field: 'adSpend' });
  assert.deepEqual(spendFromRow({ name: 'x' }), { spend: null, field: null });
});

test('rows roll up by campaign state with the account-specific lead column', async () => {
  const rows = await reportRows({ start: '2026-12-10', end: '2026-12-14' }, 'SOURCE', async (p) =>
    p === 'generate' ? 'id' : { status: 'SUCCESSFUL', report: { totalRows: 4, rows: [
      row(1, 'LSS CA', 'accident connect', 2, { cost: 300 }),
      row(2, 'HALO CA', 'accident connect', 1, { cost: 150 }),
      row(3, 'Zemsky TX', 'Zemsky & Salomon P.C.', 0, { cost: 80 }),
      row(4, 'Brand only', 'B2C PPL', 1, { cost: 20 }),
    ] } }, async () => {});
  const up = rollupByState(rows);
  assert.equal(up.states.CA.spend, 450);
  assert.equal(up.states.CA.leads, 3);
  assert.equal(up.states.CA.cpl, 150);
  assert.equal(up.states.TX.cpl, null);
  assert.equal(up.states['No state'].leads, 1);
  assert.equal(up.all.spend, 550);
  assert.equal(up.spendField, 'cost');
  const doc = buildResult({ d1: new Map(), d5: rows }, cplWindows(now), now);
  assert.equal(doc.states[0].state, 'CA');
  assert.equal(doc.states[0].d1.spend, 0);
  assert.equal(doc.spendAvailable, true);
});

test('a report without a spend field says so and lists the row fields', async () => {
  const rows = await reportRows({ start: '2026-12-14', end: '2026-12-14' }, 'SOURCE', async (p) =>
    p === 'generate' ? 'id' : { status: 'SUCCESSFUL', report: { totalRows: 1, rows: [row(1, 'LSS FL', 'B2C PPL', 2)] } }, async () => {});
  const doc = buildResult({ d1: rows, d5: rows }, cplWindows(now), now);
  assert.equal(doc.spendAvailable, false);
  assert.ok(doc.rowFields.includes('customMetrics'));
  assert.equal(doc.states[0].d5.spendMissing, 1);
});

test('an empty window is a zero, and the run writes its file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpl-'));
  const request = async (p) => p === 'generate' ? 'id' : { status: 'SUCCESSFUL', report: { totalRows: 0, rows: [] } };
  request.calls = () => 4;
  const result = await runStateCpl({ now, dir, request, wait: async () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.all.d1.leads, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'hyros-state-cpl.json'))).lastRun.ok, true);
});
