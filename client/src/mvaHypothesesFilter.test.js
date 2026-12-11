// Unverified hypotheses filter (Levi, Dec 11, 2026): hide open hypotheses where Levi turned an ad
// set / ad off and the bot's initial call was already Kill (agreement, nothing to audit). Show
// turn-offs the bot called Keep / Watch / Scale / Scale hard / Cut 20% (or had no call for), and
// keep non-turn-off changes. Pure helpers run directly; the footer is rendered with
// react-dom/server (no DOM, no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';
import {
  botCallOf, countsLine, filterUnverifiedHypotheses, isKillAgreement, isKillCall, isTurnedOffChange, normalizeList,
} from './mvaHypotheses.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mva-hyp-filter-')), 'bundle.cjs');
await build({
  stdin: {
    resolveDir: here,
    loader: 'jsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import MvaHypotheses from './MvaHypotheses.jsx';
      export const html = element => renderToStaticMarkup(element);
      export { React, MvaHypotheses };
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  loader: { '.js': 'jsx' },
});
const { React, MvaHypotheses, html: toHtml } = createRequire(import.meta.url)(out);


let seq = 0;
function hyp(name, { kind = 'turned_off', level = 'adset', action, category } = {}) {
  seq += 1;
  const cat = category ?? ({ turned_off: 'turned off', archived: 'other', deleted: 'other', budget_raised: 'budget raised', budget_cut: 'budget cut', turned_on: 'other', campaign_paused: 'other' }[kind] || 'other');
  const entry = {
    id: `h${seq}`, level, adsetName: level === 'campaign' ? null : name, campaignName: level === 'campaign' ? name : `LSS ${name.split(' ')[0]}`,
    kind, category: cat, label: kind, changeText: kind === 'turned_off' ? 'Ad set ACTIVE → PAUSED' : kind,
    guess: { text: `guess for ${name}` }, detectedAtPt: 'Dec 11, 2026, 9:21 AM PT',
  };
  if (action !== undefined) entry.botAction = action === null ? null : { action, reason: 'r', source: 'site rules' };
  return entry;
}

const DISAGREE = ['Keep', 'Watch', 'Scale', 'Scale hard', 'Cut 20%'];
const KILL_VARIANTS = ['Kill', 'kill', 'KILL', ' Kill ', 'Kill (provisional)', 'Kill (verify)', 'kill (provisional)'];

test('disagreements are shown: Levi turned it off, bot called Keep / Watch / Scale / Scale hard / Cut 20%', () => {
  for (const action of DISAGREE) {
    const entry = hyp(`FL off ${action}`, { action });
    assert.equal(isKillAgreement(entry), false, action);
    assert.deepEqual(filterUnverifiedHypotheses([entry]).map(e => e.id), [entry.id], action);
  }
  // Missing / unknown bot call: cannot say the bot agreed, so it stays.
  for (const action of [null, undefined, '', 'Pending']) {
    const entry = hyp('TX off unknown', { action });
    assert.equal(isKillAgreement(entry), false, String(action));
  }
  const noField = hyp('TX off no botAction');
  assert.equal(botCallOf(noField), null);
  assert.equal(isKillAgreement(noField), false);
});

test('agreements are hidden: Levi turned it off, bot called Kill or a Kill variant', () => {
  for (const action of KILL_VARIANTS) {
    assert.equal(isKillCall(action), true, action);
    const entry = hyp(`TX off ${action}`, { action });
    assert.equal(isKillAgreement(entry), true, action);
  }
  const list = KILL_VARIANTS.map(action => hyp(`TX off ${action}`, { action }));
  assert.deepEqual(filterUnverifiedHypotheses(list), []);
  // Plain-string botAction and archived / deleted turn-offs are handled too.
  assert.equal(isKillAgreement({ kind: 'turned_off', level: 'adset', botAction: 'Kill' }), true);
  assert.equal(isKillAgreement(hyp('ad archived', { kind: 'archived', level: 'ad', action: 'Kill' })), true);
  assert.equal(isKillAgreement(hyp('adset deleted', { kind: 'deleted', action: 'kill' })), true);
  // Words that merely start with "kill" letters are not Kill calls.
  assert.equal(isKillCall('Killer'), false);
  assert.equal(isKillCall('Watch – morning guard (today partial)'), false);
});

test('non-turn-off changes stay shown even when the bot called Kill; campaign pauses stay shown', () => {
  for (const kind of ['budget_raised', 'budget_cut', 'turned_on']) {
    const entry = hyp(`TX ${kind}`, { kind, action: 'Kill' });
    assert.equal(isTurnedOffChange(entry), false, kind);
    assert.equal(isKillAgreement(entry), false, kind);
  }
  const campaign = hyp('LSS CBO TX 3', { kind: 'campaign_paused', level: 'campaign' });
  assert.equal(isKillAgreement(campaign), false);
  // Older rows without kind fall back to category.
  assert.equal(isKillAgreement({ level: 'adset', category: 'turned off', botAction: { action: 'Kill' } }), true);
  assert.equal(isKillAgreement({ level: 'adset', category: 'budget raised', botAction: { action: 'Kill' } }), false);
});

test('filter keeps order, does not mutate input, tolerates bad input', () => {
  const a = hyp('A', { action: 'Keep' });
  const b = hyp('B', { action: 'Kill' });
  const c = hyp('C', { action: 'Watch' });
  const input = [a, b, c];
  assert.deepEqual(filterUnverifiedHypotheses(input), [a, c]);
  assert.equal(input.length, 3);
  assert.deepEqual(filterUnverifiedHypotheses(undefined), []);
});

const render = initial => toHtml(React.createElement(MvaHypotheses, { api: { list: async () => initial }, initial }));
const rows = html => (html.match(/data-testid="hypothesis-row"/g) || []).length;
const headerCount = html => (html.match(/Hypotheses \(unverified\).*?<span[^>]*>([^<]*)<\/span>/s) || [])[1];

test('footer: disagreements rendered, Kill agreements hidden, header count uses the filtered list', () => {
  const open = [
    ...DISAGREE.map(action => hyp(`Shown ${action.replace(/\W/g, '')}`, { action })),
    hyp('Shown unknown', { action: null }),
    hyp('Shown budget Kill', { kind: 'budget_raised', action: 'Kill' }),
    ...KILL_VARIANTS.map((action, i) => hyp(`Hidden ${i} ${action.replace(/\W/g, '')}`, { action })),
  ];
  const html = render({ open, resolved: [] });
  for (const action of DISAGREE) assert.ok(html.includes(`Shown ${action.replace(/\W/g, '')}`), `${action} shown`);
  assert.ok(html.includes('Shown unknown'));
  assert.ok(html.includes('Shown budget Kill'));
  assert.ok(!html.includes('Hidden '), 'no Kill agreement row rendered');
  assert.equal(rows(html), 7);
  assert.equal(headerCount(html), '7 open (6 turned off, 1 budget raised) · 0 resolved');
  assert.doesNotMatch(html, /No open hypotheses\./);
});

test('footer: empty state and "0 open" when every unverified item is a Kill agreement', () => {
  const open = KILL_VARIANTS.map((action, i) => hyp(`Hidden only ${i}`, { action }));
  const resolved = [{ ...hyp('Resolved one', { action: 'Kill' }), resolution: { outcome: 'approved', by: 'Levi', atPt: 'Dec 11, 2026, 10:00 AM PT' } }];
  const html = render({ open, resolved });
  assert.match(html, /No open hypotheses\./);
  assert.equal(rows(html), 0);
  assert.doesNotMatch(html, /data-testid="hypotheses-open"/);
  assert.equal(headerCount(html), '0 open · 1 resolved');
  // Resolved library is untouched, including a resolved Kill agreement.
  assert.match(html, /Resolved library \(1\)/);
});

test('footer: resolved library still lists resolved entries that would be hidden if open', () => {
  const resolved = [{ ...hyp('Resolved Kill agreement', { action: 'Kill' }), resolution: { outcome: 'corrected', reason: 'copy relaunch', by: 'Levi', atPt: 'x' } }];
  const html = render({ open: [hyp('Open Keep', { action: 'Keep' })], resolved });
  assert.equal(rows(html), 1);
  assert.match(html, /Resolved library \(1\)/);
});

test('seed data: turn-offs the bot called Kill or Kill (verify) are hidden; everything else stays', () => {
  const seed = JSON.parse(fs.readFileSync(path.join(here, '../../server/mva/hypotheses-seed.json'), 'utf8'));
  const entries = Array.isArray(seed) ? seed : seed.entries;
  const shown = filterUnverifiedHypotheses(entries);
  const hidden = entries.filter(isKillAgreement);
  assert.ok(hidden.length > 0);
  assert.ok(hidden.every(e => e.kind === 'turned_off' && isKillCall(e.botAction?.action)));
  assert.equal(shown.length + hidden.length, entries.length);
  assert.ok(shown.some(e => e.kind === 'turned_off' && e.botAction?.action === 'Keep'));
  assert.ok(shown.some(e => e.kind === 'turned_off' && e.botAction?.action === 'Watch'));
  assert.ok(shown.some(e => e.kind === 'turned_off' && !e.botAction));
  assert.ok(shown.filter(e => e.kind !== 'turned_off').length === entries.filter(e => e.kind !== 'turned_off').length);
  const counts = normalizeList({ open: shown, resolved: [] }).counts;
  assert.equal(counts.open, shown.length);
  assert.match(countsLine(counts), new RegExp(`^${shown.length} open`));
});

test('Approve / Correct and voice dictation wiring in the footer are unchanged', () => {
  const src = fs.readFileSync(path.join(here, 'MvaHypotheses.jsx'), 'utf8');
  assert.ok(src.includes('<DictateButton'));
  assert.ok(src.includes('useSpeechToText'));
  const html = render({ open: [hyp('Open Watch', { action: 'Watch' })], resolved: [] });
  assert.match(html, />Approve</);
  assert.match(html, />Correct</);
});
