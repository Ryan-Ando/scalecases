import test from 'node:test';
import assert from 'node:assert/strict';
import { actionLabel, hyrosState, leadsThroughText, partialNote, rowPartial } from './mvaHyros.js';

test('the server complete flag wins: a finished bucket with an incomplete list is still partial', () => {
  const state = hyrosState({ hyros: { byAccount: { a: { status: 'ready', pending: 0 } }, complete: false, listComplete: false, pending: 0, leadsThrough: '2026-12-08T15:00:00Z' } });
  assert.equal(state.partial, true);
  assert.match(partialNote(state), /did not finish loading/);
  assert.match(partialNote(state), /provisional/);
});

test('older snapshots fall back to byAccount', () => {
  assert.equal(hyrosState({ hyros: { byAccount: { a: { status: 'ready', pending: 0 } } } }).partial, false);
  const old = hyrosState({ hyros: { byAccount: { a: { status: 'ready', pending: 0 }, '*': { status: 'partial', pending: 214 } } } });
  assert.equal(old.partial, true);
  assert.equal(old.pending, 214);
  assert.match(partialNote(old), /214 leads pending/);
  assert.equal(hyrosState(null).partial, false);
});

test('Kill is marked provisional only while partial; other actions are unchanged', () => {
  assert.equal(actionLabel('Kill', true), 'Kill (provisional)');
  assert.equal(actionLabel('Kill', false), 'Kill');
  assert.equal(actionLabel('Watch', true), 'Watch');
});

test('a row is partial when Hyros is partial or its own status is not ready', () => {
  const done = { partial: false };
  assert.equal(rowPartial({ hyrosStatus: 'ready' }, done), false);
  assert.equal(rowPartial({ hyrosStatus: 'partial' }, done), true);
  assert.equal(rowPartial({ hyrosStatus: 'ready' }, { partial: true }), true);
  assert.equal(rowPartial({}, done), false);
});

test('leads through is shown in Pacific time', () => {
  const text = leadsThroughText({ leadsThrough: '2026-12-09T00:09:05Z' }, iso => (iso ? 'Dec 8, 4:09 PM PT' : ''));
  assert.equal(text, 'Leads through Dec 8, 4:09 PM PT');
  assert.equal(leadsThroughText({ leadsThrough: null }, () => 'x'), '');
});
