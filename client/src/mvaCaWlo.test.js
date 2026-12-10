// CA is website-leads-only (Levi, Dec 10, 2026): renders the real ad set table and the "Cost per lead
// by state" table to HTML (bundled with esbuild, no browser) and checks the exact CA label.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mva-ca-wlo-')), 'bundle.cjs');
await build({
  stdin: {
    resolveDir: here,
    loader: 'jsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { AdsetTable, StateTotalsTable } from './MvaAdsBot.jsx';
      export const html = element => renderToStaticMarkup(element);
      export { React, AdsetTable, StateTotalsTable };
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  loader: { '.js': 'jsx', '.css': 'empty' },
});
const { html, React, AdsetTable, StateTotalsTable } = createRequire(import.meta.url)(out);
const h = React.createElement;
const LABEL = 'website leads only — not used for decisions';
const count = (text, needle) => text.split(needle).length - 1;

const win = (spend, leads) => ({ spend, hyrosLeads: leads, cpl: leads ? spend / leads : null, metaLeads: 3 });
const fb = (state, leads) => ({ state, available: true, leadSource: 'custom-conversion', windows: { d5: { leads, cpl: 100 }, d3: { leads, cpl: 100 }, d30: { leads, cpl: 100 } } });
const rows = [
  { id: 'ca1', name: 'CA set', campaignId: 'c-ca', campaignName: 'LSS CA', state: 'CA', action: 'Keep', reason: '',
    windows: { d5: win(900, 3), d3: win(500, 2), d30: win(3000, 9) },
    // A stale/forced FB payload for CA must never render a number.
    fbcc: { state: 'CA', available: true, leadSource: 'website-leads-only', label: LABEL, windows: { d5: { leads: 77, cpl: 11 }, d3: { leads: 77, cpl: 11 }, d30: { leads: 77, cpl: 11 } } },
    ads: [{ id: 'ca-ad', name: 'CA ad', windows: { d5: win(100, 1), d3: win(50, 1), d30: win(300, 2) } }] },
  { id: 'tx1', name: 'TX set', campaignId: 'c-tx', campaignName: 'CBO TX', state: 'TX', action: 'Keep', reason: '',
    windows: { d5: win(900, 3), d3: win(500, 2), d30: win(3000, 9) }, fbcc: fb('TX', 5), ads: [] },
];

test('CA ad set row: the 6 FB CC cells are one cell with the label, and no FB count', () => {
  const markup = html(h(AdsetTable, { rows, open: new Set(['ca1']), onToggle() {}, onSort() {} }));
  const trs = markup.split('<tr').slice(1);
  const caRow = trs.find(t => t.includes('>CA set<'));
  const txRow = trs.find(t => t.includes('>TX set<'));
  const caAd = trs.find(t => t.includes('CA ad'));
  assert.ok(caRow && txRow && caAd);
  assert.match(caRow, /<td colSpan="6"[^>]*data-testid="fbcc-ca-wlo"/);
  assert.ok(caRow.includes(LABEL));
  assert.ok(!/>77</.test(caRow), 'no CA FB count');
  assert.ok(caAd.includes(LABEL), 'expanded CA ad row also shows the label');
  assert.ok(!txRow.includes(LABEL), 'TX rows have no CA label');
  assert.ok(/>5</.test(txRow), 'TX still shows its FB CC count');
  // Same number of columns on CA and TX rows (colSpan 6 replaces 6 cells).
  const cols = (tr) => [...tr.matchAll(/<td\b([^>]*)>/g)].reduce((n, m) => n + Number((m[1].match(/colSpan="(\d+)"/) || [])[1] || 1), 0);
  assert.equal(cols(caRow), cols(txRow));
});

test('Cost per lead by state: the CA row shows the label next to the state name and in its FB CC cells', () => {
  const st = (state) => ({ state, d5: win(1000, 4), d3: win(600, 2), d30: win(4000, 10) });
  const byState = { states: [st('TX'), st('CA'), st('FL')], source: 'all', unavailableAccounts: [] };
  const doc = { stateTotals: { fbcc: {
    TX: { available: true, windows: { d5: { leads: 6, cpl: 166 }, d3: { leads: 3, cpl: 200 }, d30: { leads: 12, cpl: 333 } } },
    FL: { available: true, windows: { d5: { leads: 6, cpl: 166 }, d3: { leads: 3, cpl: 200 }, d30: { leads: 12, cpl: 333 } } },
    CA: { available: true, leadSource: 'website-leads-only', windows: { d5: { leads: 88, cpl: 12 }, d3: { leads: 88, cpl: 12 }, d30: { leads: 88, cpl: 12 } } },
  } } };
  const markup = html(h(StateTotalsTable, { byState, doc, totalsButton: { label: 'Refresh totals' }, totalsUpdated: '', allRow: { row: {} }, refreshTotals() {} }));
  const trs = markup.split('<tr').slice(1);
  const ca = trs.find(t => /<td[^>]*>CA<span/.test(t));
  const tx = trs.find(t => /<td[^>]*>TX<\/td>/.test(t));
  assert.ok(ca, 'CA row found');
  assert.match(ca, /<td[^>]*>CA<span[^>]*data-testid="ca-wlo-label"[^>]*>website leads only — not used for decisions<\/span><\/td>/, 'label right next to the CA state name');
  assert.match(ca, /<td colSpan="6"[^>]*data-testid="fbcc-state-ca-wlo"/);
  assert.equal(count(ca, LABEL), 2, 'label next to the name and in the FB CC cells');
  assert.ok(!/>88</.test(ca), 'no CA FB count');
  assert.ok(!tx.includes(LABEL));
  assert.ok(/>6</.test(tx), 'TX FB CC count still shown');
});
