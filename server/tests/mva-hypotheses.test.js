import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import authRoutes, { requireLogin } from '../routes/auth.js';
import {
  createHypothesesRouter, detectHypotheses, diffStates, ensureSeeded, guessReason, makeHypotheses, mergeEntries, settlePending,
} from '../mva/hypotheses.js';
import { readJson } from '../mva/store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T0 = '2026-12-10T15:00:00.000Z';
const T1 = '2026-12-10T17:00:00.000Z';
const T2 = '2026-12-10T19:00:00.000Z';
const ACCT = 'act_758516163121709';

const state = (at, adsets, campaigns = {}) => ({ at, adsets, campaigns, ads: {} });
const set = (extra) => ({ name: 'Set', campaignId: 'c1', accountId: ACCT, status: 'ACTIVE', effectiveStatus: 'ACTIVE', dailyBudget: 100, ...extra });

test('diff by ID: off, back on, budget cut/raise, campaign paused', () => {
  const prev = state(T0, { s1: set(), s2: set({ status: 'PAUSED' }), s3: set() }, { c1: { name: 'CBO TX', status: 'ACTIVE', dailyBudget: 1000 } });
  const next = state(T1, { s1: set({ status: 'PAUSED' }), s2: set(), s3: set({ dailyBudget: 80 }), s9: set() }, { c1: { name: 'CBO TX', status: 'PAUSED', dailyBudget: 1200 } });
  const kinds = diffStates(prev, next).map(c => `${c.level}:${c.id}:${c.kind}`).sort();
  assert.deepEqual(kinds, ['adset:s1:turned_off', 'adset:s2:turned_on', 'adset:s3:budget_cut', 'campaign:c1:budget_raised', 'campaign:c1:campaign_paused']);
});

test('guesses are rule based and tagged unverified', () => {
  const g = guessReason({ level: 'adset', kind: 'turned_off' }, { row: { state: 'TX', goal: 400, spend3d: 1536, leads3d: 3, cpl3d: 512, action: 'Kill' } });
  assert.equal(g.tag, 'unverified');
  assert.match(g.text, /3D Hyros CPL \$512 = 1\.28x the \$400 TX goal; likely cut for cost/);
  assert.match(g.text, /bot had it as Kill/);
  assert.match(guessReason({ level: 'adset', kind: 'turned_off' }, { row: { state: 'CA', goal: 300, spend3d: 280, leads3d: 0, cpl3d: null } }).text, /0 Hyros leads on \$280 3D spend/);
  assert.match(guessReason({ level: 'adset', kind: 'turned_off' }, { row: { state: 'CA', goal: 300, spend3d: 600, leads3d: 3, cpl3d: 200 } }).text, /^unclear/);
});

test('a change with a feedback note within ±24h is not a hypothesis (notes win)', () => {
  const prev = state(T0, { s1: set(), s2: set() });
  const next = state(T1, { s1: set({ status: 'PAUSED' }), s2: set({ status: 'PAUSED' }) });
  const notes = [{ id: 'n1', adsetId: 's1', createdAt: '2026-12-10T05:00:00.000Z', text: 'kill this' }];
  const out = makeHypotheses(diffStates(prev, next), { prev, next, notes, at: T1 });
  assert.deepEqual(out.entries.map(e => e.adsetId), ['s2']);
  assert.deepEqual(out.explained.map(e => e.adsetId), ['s1']);
  assert.equal(mergeEntries(out.entries, [], out.entries).added.length, 0, 'dedupe by id');
});

test('noise filter: a change must persist to the next refresh; a reverted flip-flop is dropped', () => {
  const pending = [
    { id: 'p1', level: 'adset', entityId: 's1', change: { field: 'status', after: 'PAUSED' }, pendingSince: T1, detectedAt: T1 },
    { id: 'p2', level: 'adset', entityId: 's2', change: { field: 'status', after: 'PAUSED' }, pendingSince: T1, detectedAt: T1 },
  ];
  const out = settlePending(pending, state(T2, { s1: set({ status: 'PAUSED' }), s2: set({ status: 'ACTIVE' }) }), new Date(T2));
  assert.deepEqual(out.confirmed.map(e => e.id), ['p1']);
  assert.deepEqual(out.reverted.map(e => e.id), ['p2']);
});

function metaOf(adsets) {
  return {
    accountCounts: { [ACCT]: adsets.length },
    campaigns: [{ id: 'c1', name: 'CBO TX', accountId: ACCT, configuredStatus: 'ACTIVE', dailyBudget: 1000 }],
    adsets: adsets.map(id => ({ id, name: `Set ${id}`, campaignId: 'c1', accountId: ACCT, configuredStatus: 'ACTIVE', dailyBudget: 100 })),
    ads: [],
  };
}

test('detection in the refresh: baseline, then pending, then confirmed after a second refresh', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-hyp-'));
  const seed = path.join(root, 'no-seed.json');
  fs.writeFileSync(seed, JSON.stringify({ entries: [] }));
  fs.mkdirSync(path.join(root, 'hypotheses'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hypotheses', 'open.json'), JSON.stringify({ entries: [] }));
  const lookups = [];
  const lookup = async ({ byAccount }) => { lookups.push(byAccount); return { found: new Map([['s2', { status: 'PAUSED', effectiveStatus: 'PAUSED' }]]), failed: [] }; };
  const dash = { adsets: [{ id: 's2', state: 'TX', goal: 400, action: 'Kill', reason: 'x', windows: { d3: { spend: 900, hyrosLeads: 1, cpl: 900 } } }] };
  const first = await detectHypotheses({ root, meta: metaOf(['s1', 's2']), now: new Date(T0), notes: [], lookup });
  assert.equal(first.initialized, true);
  const second = await detectHypotheses({ root, meta: metaOf(['s1']), previousDash: dash, now: new Date(T1), notes: [], lookup });
  assert.deepEqual(lookups[0], { [ACCT]: ['s2'] }, 'only IDs that left the active pull are looked up');
  assert.equal(second.added, 0);
  assert.equal(second.pending, 1);
  const third = await detectHypotheses({ root, meta: metaOf(['s1']), now: new Date(T2), notes: [], lookup });
  assert.equal(third.added, 1);
  const open = readJson(path.join(root, 'hypotheses', 'open.json')).entries;
  assert.equal(open.length, 1);
  assert.equal(open[0].adsetId, 's2');
  assert.equal(open[0].changeText, 'Ad set ACTIVE → PAUSED');
  assert.equal(open[0].guess.tag, 'unverified');
  assert.match(open[0].guess.text, /2\.25x the \$400 TX goal/);
  assert.equal(open[0].detectedAt, T1);
});

test('seed loads once, idempotent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-hyp-seed-'));
  const seed = path.join(root, 'seed.json');
  fs.writeFileSync(seed, JSON.stringify({ entries: [{ id: 'a', detectedAt: T0 }, { id: 'a', detectedAt: T0 }, { id: 'b', detectedAt: T1 }] }));
  assert.equal(ensureSeeded(root, seed).seeded, 2);
  assert.equal(ensureSeeded(root, seed).seeded, 0);
  assert.equal(readJson(path.join(root, 'hypotheses', 'open.json')).entries.length, 2);
});

test('the shipped seed is valid and has no personal data', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'mva', 'hypotheses-seed.json'), 'utf8'));
  assert.ok(doc.entries.length > 0);
  const text = JSON.stringify(doc);
  assert.ok(!/@[\w-]+\.[a-z]{2,}/i.test(text), 'no emails');
  assert.ok(!/\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(text), 'no phone numbers');
  for (const e of doc.entries) {
    assert.ok(e.id && e.entityId && e.changeText && e.detectedAt && e.guess?.tag === 'unverified');
    assert.equal(new Set(doc.entries.map(x => x.id)).size, doc.entries.length);
  }
});

test('routes: list, approve, correct (persisted), behind login', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-hyp-route-'));
  const seed = path.join(root, 'seed.json');
  fs.writeFileSync(seed, JSON.stringify({ entries: [{ id: 'h1', category: 'turned off', detectedAt: T0 }, { id: 'h2', category: 'budget raised', detectedAt: T1 }] }));
  process.env.APP_PASSWORD = 'pw';
  const app = express();
  app.use(express.json());
  app.use('/api', requireLogin);
  app.use('/api/auth', authRoutes);
  app.use('/api/mva/hypotheses', createHypothesesRouter({ root: () => root, seedPath: seed, now: () => new Date(T2) }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/mva/hypotheses`)).status, 401);
    const token = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) })).json()).token;
    const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const list = await (await fetch(`${base}/api/mva/hypotheses`, { headers: h })).json();
    assert.equal(list.open.length, 2);
    assert.equal(list.counts.byCategory['turned off'], 1);
    assert.equal((await fetch(`${base}/api/mva/hypotheses/h1/approve`, { method: 'POST', headers: h, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/api/mva/hypotheses/h1/approve`, { method: 'POST', headers: h, body: '{}' })).status, 409);
    assert.equal((await fetch(`${base}/api/mva/hypotheses/h2/correct`, { method: 'POST', headers: h, body: JSON.stringify({ reason: '' }) })).status, 400);
    const corrected = await (await fetch(`${base}/api/mva/hypotheses/h2/correct`, { method: 'POST', headers: h, body: JSON.stringify({ reason: 'Moved budget from TX 2', by: 'Levi' }) })).json();
    assert.equal(corrected.entry.resolution.outcome, 'corrected');
    assert.equal(corrected.entry.resolution.reason, 'Moved budget from TX 2');
    assert.equal(corrected.entry.resolution.by, 'Levi');
    assert.equal((await fetch(`${base}/api/mva/hypotheses/zzz/approve`, { method: 'POST', headers: h, body: '{}' })).status, 404);
    const after = await (await fetch(`${base}/api/mva/hypotheses`, { headers: h })).json();
    assert.equal(after.open.length, 0);
    assert.deepEqual(after.resolved.map(e => [e.id, e.resolution.outcome]), [['h2', 'corrected'], ['h1', 'approved']]);
    assert.equal(readJson(path.join(root, 'hypotheses', 'resolved.json')).entries.length, 2, 'persisted on disk');
  } finally {
    server.close();
    delete process.env.APP_PASSWORD;
  }
});

test('hypotheses never feed a decision', () => {
  for (const file of ['actions.js', 'metrics.js', 'stateTotals.js', 'audit.js']) {
    const src = fs.readFileSync(path.join(HERE, '..', 'mva', file), 'utf8');
    assert.ok(!/hypothes/i.test(src), `${file} must not read hypotheses`);
  }
});
