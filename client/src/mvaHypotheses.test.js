import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { applyResolved, countsLine, createHypothesesApi, entryTitle, normalizeList, outcomeLabel, reasonProblem } from './mvaHypotheses.js';

const open = [
  { id: 'h1', level: 'adset', adsetName: 'A', category: 'turned off' },
  { id: 'h2', level: 'campaign', campaignName: 'CBO TX', category: 'budget raised' },
];

test('counts and titles', () => {
  const list = normalizeList({ open, resolved: [{ id: 'h0', resolution: { outcome: 'approved' } }] });
  assert.equal(countsLine(list.counts), '2 open (1 turned off, 1 budget raised) · 1 resolved');
  assert.equal(entryTitle(open[1]), 'CBO TX');
  assert.equal(entryTitle({ level: 'ad', adName: 'x', adsetName: 'y' }), 'x (ad in y)');
});

test('outcomes, reason validation, local move', () => {
  assert.equal(outcomeLabel({ resolution: { outcome: 'corrected', reason: 'relaunched as a copy' } }), 'Corrected: relaunched as a copy');
  assert.equal(outcomeLabel({ resolution: { outcome: 'approved' } }), 'Approved: guess was right');
  assert.ok(reasonProblem('  '));
  assert.equal(reasonProblem('ok'), null);
  const moved = applyResolved({ open, resolved: [] }, { ...open[0], resolution: { outcome: 'approved' } });
  assert.deepEqual(moved.open.map(e => e.id), ['h2']);
  assert.deepEqual(moved.resolved.map(e => e.id), ['h1']);
});

test('api posts to approve / correct', async () => {
  const calls = [];
  const api = createHypothesesApi('http://x', async (url, init) => { calls.push([url, init?.method, init?.body]); return { ok: true, json: async () => ({ ok: true, entry: {} }) }; });
  await api.approve('h1');
  await api.correct('h2', ' moved budget to TX 3 ');
  assert.equal(calls[0][0], 'http://x/api/mva/hypotheses/h1/approve');
  assert.equal(calls[1][0], 'http://x/api/mva/hypotheses/h2/correct');
  assert.equal(JSON.parse(calls[1][2]).reason, 'moved budget to TX 3');
});

test('the Hypotheses footer is the last element of the Mva Ads Bot page and the open list is not collapsible', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const page = fs.readFileSync(path.join(dir, 'MvaAdsBot.jsx'), 'utf8');
  const view = page.slice(page.indexOf('export function MvaAdsBotView'));
  const tail = view.slice(view.lastIndexOf('<MvaHypotheses />'));
  assert.match(tail, /^<MvaHypotheses \/>\s*<\/div>}\s*<\/div>\s*\);\s*}/, 'nothing renders after the footer');
  assert.ok(view.indexOf('Self-audit') < view.lastIndexOf('<MvaHypotheses />'));
  assert.ok(view.indexOf('data-testid="refresh-totals"') < view.lastIndexOf('<MvaHypotheses />'));
  const footer = fs.readFileSync(path.join(dir, 'MvaHypotheses.jsx'), 'utf8');
  assert.ok(footer.includes('data-testid="hypotheses-open"'));
  assert.ok(!/showOpen|openCollapsed/.test(footer), 'only the resolved library collapses');
});
