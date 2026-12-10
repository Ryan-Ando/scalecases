import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FBCC_NOTE, WEBSITE_LEADS_ONLY_LABEL, fbccCell, fbccStateCell, fbccTag, isWebsiteLeadsOnly } from './mvaFbcc.js';

const tx = { state: 'TX', fbcc: { state: 'TX', available: true, conversion: 'Custom conversion: tx', resultType: 'custom', windows: { d3: { leads: 4, spend: 1000, cpl: 250 }, d5: { leads: 0, spend: 50, cpl: null }, d30: null } } };

test('FB CC cells show for TX/FL/CA only, "—" otherwise', () => {
  assert.deepEqual(fbccCell(tx, 'd3'), { leads: 4, cpl: 250 });
  assert.deepEqual(fbccCell(tx, 'd5'), { leads: 0, cpl: null });
  assert.equal(fbccCell(tx, 'd30'), null);
  assert.equal(fbccCell({ state: 'SC', fbcc: { state: null, available: false, windows: {} } }, 'd3'), null);
  assert.equal(fbccCell({ state: 'CA', fbcc: { state: 'CA', available: false, windows: { d3: { leads: 1 } } } }, 'd3'), null, 'CA without a reported conversion shows —');
  assert.equal(fbccCell({}, 'd3'), null);
});

test('result-type tag: custom conversion, or Website lead (not used)', () => {
  assert.equal(fbccTag(tx).text, 'Custom conversion: tx');
  assert.equal(fbccTag({ fbcc: { state: 'CA', resultType: 'website_lead', available: false } }).text, WEBSITE_LEADS_ONLY_LABEL, 'CA: website leads only');
  assert.equal(fbccTag({ fbcc: { state: null, resultType: 'website_lead' } }).text, 'Website lead (not used)');
  assert.equal(fbccTag({ fbcc: { state: null, resultType: 'custom' } }), null);
});

test('state totals cell', () => {
  const doc = { stateTotals: { fbcc: { TX: { available: true, windows: { d3: { leads: 60, cpl: 400 } } }, CA: { available: false, windows: {} } } } };
  assert.deepEqual(fbccStateCell(doc, 'TX', 'd3'), { leads: 60, cpl: 400 });
  assert.equal(fbccStateCell(doc, 'CA', 'd3'), null);
  assert.equal(fbccStateCell(doc, 'SC', 'd3'), null);
});

test('the page shows the display-only header note and never uses FB CC for the action chip', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'MvaAdsBot.jsx'), 'utf8');
  assert.match(FBCC_NOTE, /display-only/);
  assert.ok(src.includes('data-testid="fbcc-note"'));
  assert.ok(!/action=\{[^}]*fbcc/i.test(src), 'the Chip action never comes from fbcc');
});

test('CA is website-leads-only: label text is exact and CA never yields an FB cell', () => {
  assert.equal(WEBSITE_LEADS_ONLY_LABEL, 'website leads only \u2014 not used for decisions');
  assert.equal(isWebsiteLeadsOnly('CA'), true);
  assert.equal(isWebsiteLeadsOnly('TX'), false);
  // Even a dashboard that marks CA as available with counts gives no FB cell.
  const ca = { state: 'CA', fbcc: { state: 'CA', available: true, windows: { d3: { leads: 4, spend: 800, cpl: 200 } } } };
  for (const key of ['d5', 'd3', 'd30']) assert.equal(fbccCell(ca, key), null);
  const doc = { stateTotals: { fbcc: { CA: { available: true, windows: { d3: { leads: 9, cpl: 300 } } } } } };
  assert.equal(fbccStateCell(doc, 'CA', 'd3'), null);
});
