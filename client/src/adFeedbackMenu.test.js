// Renders the real components to HTML (no browser, no jsdom) by bundling them with esbuild, which
// ships with Vite. Click-through behaviour is covered by the pure helpers in adFeedback.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ad-feedback-menu-')), 'bundle.cjs');

await build({
  stdin: {
    resolveDir: here,
    loader: 'jsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import AdFeedbackMenu from './AdFeedbackMenu.jsx';
      import { AdsetTable } from './MvaAdsBot.jsx';
      export const html = element => renderToStaticMarkup(element);
      export { React, AdFeedbackMenu, AdsetTable };
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  loader: { '.js': 'jsx' },
});
const { html, React, AdFeedbackMenu, AdsetTable } = createRequire(import.meta.url)(out);
const h = React.createElement;

const ROW = {
  id: 'set1', name: 'Set One', campaignId: 'c1', campaignName: 'Test NC', state: 'NC', action: 'Kill', reason: 'r',
  windows: { d3: { spend: 406, hyrosLeads: 0, cpl: null }, d5: {}, d30: {} },
  ads: [{ id: 'ad1', name: 'Ad One', windows: { d3: { spend: 100, hyrosLeads: 2, cpl: 50 } } }],
};
const NOTES = [
  { id: 'n2', createdAt: '2026-12-08T21:00:00.000Z', text: 'Second note, newest', tag: 'disagree', botAction: 'Watch' },
  { id: 'n1', createdAt: '2026-12-08T20:00:00.000Z', text: 'First note', tag: 'good', botAction: 'Keep' },
];

test('closed: only the ⋯ button shows, with an accessible name', () => {
  const markup = html(h(AdFeedbackMenu, { row: ROW }));
  assert.match(markup, /aria-label="Options for Set One"/);
  assert.match(markup, /aria-expanded="false"/);
  assert.equal(markup.includes('Feedback</label>'), false);
});

test('open: textarea, three tags, Submit, bot call, metrics and notes newest first', () => {
  const markup = html(h(AdFeedbackMenu, { row: ROW, initialOpen: true, initialNotes: NOTES }));
  assert.match(markup, /role="dialog"/);
  assert.match(markup, />Feedback<\/label>/);
  assert.match(markup, /<textarea/);
  for (const label of ['Good', 'Bad', "Disagree with the bot&#x27;s call"]) assert.ok(markup.includes(`>${label}</button>`), label);
  assert.match(markup, />Submit<\/button>/);
  assert.match(markup, /bot says <strong[^>]*>Kill<\/strong>/);
  assert.match(markup, /3D \$406 · 0 Hyros · CPL —/);
  assert.match(markup, /Past notes \(2\)/);
  assert.ok(markup.indexOf('Second note, newest') < markup.indexOf('First note'), 'list order follows the (newest first) array');
  assert.match(markup, /Disagree with the bot&#x27;s call · bot said Watch/);
  assert.match(markup, /0 \/ 2000/);
});

test('open with no notes: empty message; Submit is disabled until text is typed', () => {
  const markup = html(h(AdFeedbackMenu, { row: ROW, initialOpen: true, initialNotes: [] }));
  assert.match(markup, /No notes yet for this ad set\./);
  assert.match(markup, /<button type="submit" disabled=""/);
});

test('an ad menu is labelled as an ad and shows the ad name and its own metrics', () => {
  const markup = html(h(AdFeedbackMenu, { row: ROW, ad: ROW.ads[0], initialOpen: true, initialNotes: [] }));
  assert.match(markup, /aria-label="Feedback on Ad One"/);
  assert.match(markup, /Ad · NC/);
  assert.match(markup, /3D \$100 · 2 Hyros · CPL \$50/);
  assert.match(markup, /No notes yet for this ad\./);
});

test('while notes load the menu says so', () => {
  const markup = html(h(AdFeedbackMenu, { row: ROW, initialOpen: true }));
  assert.match(markup, /Loading…/);
});

test('every ad set row in the campaign table gets a menu, and expanded ads get their own', () => {
  const collapsed = html(h(AdsetTable, { rows: [ROW, { ...ROW, id: 'set2', name: 'Set Two' }], open: new Set(), onToggle() {}, onSort() {} }));
  assert.match(collapsed, /aria-label="Options for Set One"/);
  assert.match(collapsed, /aria-label="Options for Set Two"/);
  assert.equal(collapsed.includes('Options for Ad One'), false);
  const expanded = html(h(AdsetTable, { rows: [ROW], open: new Set(['set1']), onToggle() {}, onSort() {} }));
  assert.match(expanded, /aria-label="Options for Ad One"/);
  assert.doesNotMatch(expanded, /Test NC/, 'the campaign name line under the ad set name is removed (compact rows, Dec 10)');
});

test('the menu only talks to /api/mva/feedback', () => {
  const sources = ['AdFeedbackMenu.jsx', 'adFeedback.js'].map(name => fs.readFileSync(path.join(here, name), 'utf8')).join('\n');
  assert.ok(sources.includes('/api/mva/feedback'));
  for (const banned of ['/api/hyros', '/api/ghl', '/api/sheets', '/api/digest', '/api/facebook', '/refresh', '/sync']) {
    assert.equal(sources.includes(banned), false, banned);
  }
});
