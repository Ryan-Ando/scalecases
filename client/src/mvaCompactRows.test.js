// Compact ad set / ad rows (layout only, Dec 10, 2026): the campaign line under the name is gone,
// the 5D / 3D / 30D stat blocks render in that order under the name, and the FB lead data follows them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mva-compact-')), 'bundle.cjs');
await build({
  stdin: {
    resolveDir: here,
    loader: 'jsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { AdsetTable, SortControl } from './MvaAdsBot.jsx';
      export const html = element => renderToStaticMarkup(element);
      export { React, AdsetTable, SortControl };
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  loader: { '.js': 'jsx', '.css': 'empty' },
});
const { html, React, AdsetTable, SortControl } = createRequire(import.meta.url)(out);
const h = React.createElement;
const LABEL = 'website leads only — not used for decisions';

const win = (spend, leads, cpl) => ({ spend, hyrosLeads: leads, cpl, metaLeads: 2, cpm: 40, cpulc: 3 });
const tx = {
  id: 'tx1', name: 'TX set', campaignId: 'c-tx', campaignName: 'CBO TX UNIQUE', state: 'TX', action: 'Watch', reason: 'why text',
  windows: { d5: win(1000, 4, 250), d3: win(600, 2, 300), d30: win(4000, 10, 400) },
  fbcc: { state: 'TX', available: true, conversion: 'Custom conversion: tx', resultType: 'custom', windows: { d5: { leads: 5, cpl: 200 }, d3: { leads: 3, cpl: 200 }, d30: { leads: 12, cpl: 333 } } },
  cpm: 40, cpulc: 3, hyrosRevenue: 900, velocity: 12, ctrDecay: 1.1, hookRate: 0.3, sparkline: [],
  ads: [{ id: 'tx-ad', name: 'TX ad', windows: { d5: win(100, 1, 100), d3: win(50, 1, 50), d30: win(300, 2, 150) } }],
};
const ca = { ...tx, id: 'ca1', name: 'CA set', campaignName: 'LSS CA UNIQUE', state: 'CA',
  fbcc: { state: 'CA', available: false, leadSource: 'website-leads-only', windows: {} }, ads: [] };

const pos = (text, needle, from = 0) => { const i = text.indexOf(needle, from); assert.ok(i >= 0, `missing ${needle}`); return i; };

test('ad set row: no campaign line; name on top; 5D, 3D, 30D blocks in order; FB data after them', () => {
  const markup = html(h(AdsetTable, { rows: [tx], open: new Set(['tx1']), onToggle() {} }));
  const trs = markup.split('<tr').slice(1);
  const row = trs.find(t => t.includes('data-testid="adset-row"'));
  assert.ok(!markup.includes('CBO TX UNIQUE'), 'campaign name line removed');
  const nameLine = pos(row, 'data-testid="row-line-name"');
  const name = pos(row, 'data-testid="row-name"');
  const statsLine = pos(row, 'data-testid="row-line-stats"');
  assert.ok(nameLine < name && name < statsLine, 'name is on the top line, stats line below');
  const d5 = pos(row, 'data-testid="stat-block" data-window="d5"');
  const d3 = pos(row, 'data-testid="stat-block" data-window="d3"');
  const d30 = pos(row, 'data-testid="stat-block" data-window="d30"');
  const fb = pos(row, 'data-testid="fb-block"');
  assert.ok(statsLine < d5 && d5 < d3 && d3 < d30 && d30 < fb, 'order: 5D, 3D, 30D, FB');
  // Each block: CPL, leads, spend with the old formats.
  const b5 = row.slice(d5, d3);
  assert.ok(b5.indexOf('CPL') < b5.indexOf('leads') && b5.indexOf('leads') < b5.indexOf('$1,000'));
  assert.ok(b5.includes('$250') && b5.includes('>4<'));
  // FB: TX custom-conversion leads and CPL per window.
  const fbText = row.slice(fb);
  assert.ok(fbText.includes('>5<') && fbText.includes('$200'));
  // Other fields still present with the same values; action and reason tooltip.
  for (const label of ['CPM', 'Cost / unique click', 'Hyros revenue', 'Velocity', 'CTR decay', 'Hook rate', 'State']) assert.ok(row.includes(label), label);
  assert.ok(row.includes('$900'));
  assert.ok(!row.includes('Meta leads 3D'), 'Meta leads 3D column removed');
  assert.match(row, /data-testid="row-action" title="why text"/);
  assert.ok(row.includes('Watch'));
  assert.match(row, /aria-label="Options for TX set"/);
  // Expanded ad row follows the same layout.
  const ad = trs.find(t => t.includes('data-testid="ad-row"'));
  assert.ok(ad);
  const a5 = pos(ad, 'data-window="d5"'), a3 = pos(ad, 'data-window="d3"'), a30 = pos(ad, 'data-window="d30"'), afb = pos(ad, 'data-testid="fb-block"');
  assert.ok(pos(ad, 'data-testid="row-name"') < a5 && a5 < a3 && a3 < a30 && a30 < afb);
  assert.match(ad, /aria-label="Options for TX ad"/);
});

test('CA row: the FB block after the stat blocks shows the website-leads-only label', () => {
  const markup = html(h(AdsetTable, { rows: [ca], open: new Set(), onToggle() {} }));
  assert.ok(!markup.includes('LSS CA UNIQUE'));
  const d30 = pos(markup, 'data-window="d30"');
  const fb = pos(markup, 'data-testid="fb-block"');
  assert.ok(d30 < fb);
  assert.ok(markup.slice(fb).includes(LABEL));
});

test('compact sort control offers every old column sort key', () => {
  const markup = html(h(SortControl, { sort: { key: 'action', dir: 1 }, onSort() {}, onDir() {} }));
  for (const key of ['action', 'name', 'cpl5', 'cpl3', 'cpl30', 'leads5', 'leads3', 'leads30', 'fbccLeads5', 'fbccLeads3', 'fbccLeads30', 'fbccCpl5', 'fbccCpl3', 'fbccCpl30', 'spend5', 'spend3', 'spend30', 'cpm', 'cpulc', 'hyrosRevenue', 'velocity', 'ctrDecay', 'hookRate', 'state']) {
    assert.ok(markup.includes(`value="${key}"`), key);
  }
});

test('Dec 11 layout: action first, MetaLeads 3D gone, the metric items sit directly after the FB 5D/3D/30D block', () => {
  const markup = html(h(AdsetTable, { rows: [tx, ca], open: new Set(['tx1']), onToggle() {} }));
  assert.ok(!markup.includes('Meta leads 3D') && !markup.includes('MetaLeads'), 'Meta leads 3D removed everywhere in the rows');
  assert.ok(!markup.includes('value="meta"'));
  const trs = markup.split('<tr').slice(1);
  const row = trs.find(t => t.includes('data-testid="adset-row"'));
  // Recommendation badge is the first thing in the row, directly before the ad set name.
  const action = pos(row, 'data-testid="row-action"'), name = pos(row, 'data-testid="row-name"');
  assert.ok(pos(row, 'data-testid="row-line-name"') < action && action < name, 'action before name');
  assert.ok(!row.slice(action, name).includes('data-testid="row-name"'));
  assert.ok(row.slice(action, name).includes('Watch'), 'badge text sits between row start and the name');
  assert.ok(pos(row, 'aria-label="Options for TX set"') > name, 'feedback menu stays after the name');
  // Line 2: 5D, 3D, 30D, FB, then the metric items directly beside the FB block, in order.
  const fbAt = pos(row, 'data-testid="fb-block"');
  const extras = pos(row, 'data-testid="extra-stats"');
  assert.ok(pos(row, 'data-window="d30"') < fbAt && fbAt < extras, 'extra stats directly after the FB block');
  assert.ok(!row.slice(0, fbAt).includes('data-testid="extra-stats"'), 'no metric items before the FB block');
  assert.ok(row.slice(extras).indexOf('data-testid="row-line-name"') < 0);
  const labels = ['CPM', 'Cost / unique click', 'Hyros revenue', 'Velocity', 'CTR decay', 'Hook rate', 'State'];
  let at = extras;
  for (const label of labels) { const i = row.indexOf(label, at); assert.ok(i >= 0, label); at = i; }
  // Nothing else sits between the FB block and the metric items.
  const between = row.slice(fbAt, extras);
  assert.ok(!between.includes('stat-block') && !between.includes('row-action'));
  // Expanded ad rows: empty action slot first, name, FB then metrics.
  const ad = trs.find(t => t.includes('data-testid="ad-row"'));
  assert.ok(pos(ad, 'data-testid="row-action-spacer"') < pos(ad, 'data-testid="row-name"'));
  assert.ok(!ad.includes('Meta leads 3D'));
  assert.ok(pos(ad, 'data-testid="fb-block"') < pos(ad, 'data-testid="extra-stats"'));
  // CA keeps the website-leads-only label in the FB block, then the metric items.
  const caRow = markup.split('<tr').slice(1).find(t => t.includes('>CA set<'));
  assert.ok(pos(caRow, LABEL) < pos(caRow, 'data-testid="extra-stats"'));
});

test('campaign grouping and state totals are untouched by the row layout', () => {
  const src = fs.readFileSync(path.join(here, 'MvaAdsBot.jsx'), 'utf8');
  const board = fs.readFileSync(path.join(here, 'MvaReviewBoard.jsx'), 'utf8');
  assert.ok(src.includes('DetailRows={AdsetTable}') && board.includes('groupByAccountCampaign(visible)') && board.includes('c.rows.map(renderRow)'));
  assert.ok(src.includes('<StateTotalsTable'), 'state totals table still rendered');
  for (const name of ['B2C PPL', 'Zemsky', 'Accident Connect']) assert.ok(fs.readFileSync(path.join(here, 'mvaLayout.js'), 'utf8').includes(name) || src.includes(name), name);
});
