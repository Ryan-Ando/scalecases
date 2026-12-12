import test from 'node:test';
import assert from 'node:assert/strict';
import { addReviewHistory } from '../mva/review.js';

function run(i, status = 'ready', action = 'Watch') {
  return { ruleVersion: 'v2.6-levi', generatedAt: new Date(i * 7200000).toISOString(),
    adsets: [{ id: 'a', hyrosStatus: status, action, windows: { d3: { spend: 160, cpl: null } } }] };
}

test('compare only matching ad sets with ready leads in consecutive runs of one rule version', () => {
  const old = run(1);
  const now = run(2, 'ready', 'Kill');
  addReviewHistory(now, old);
  assert.equal(now.adsets[0].previousAction, 'Watch');
  assert.equal(now.comparedAt, old.generatedAt);
  for (const previous of [undefined, run(2), run(1,'partial'), { ...old, adsets: [] }, { ...old, ruleVersion:'legacy' }]) {
    addReviewHistory(now, previous);
    assert.equal(now.adsets[0].previousAction, null);
  }
  const pending = run(2, 'pending');
  addReviewHistory(pending, old);
  assert.equal(pending.adsets[0].previousAction, null);
  assert.deepEqual(pending.adsets[0].reviewHistory, []);
});

test('repeated publishes preserve one sample per pull, retain 18 samples and exclude unavailable leads', () => {
  let previous;
  for (let i = 1; i <= 24; i++) {
    const next = run(i, i === 23 ? 'partial' : 'ready');
    addReviewHistory(next, previous);
    addReviewHistory(next, previous);
    previous = next;
  }
  const history = previous.adsets[0].reviewHistory;
  assert.equal(history.length, 18);
  assert.equal(history.at(-2).at, run(22).generatedAt);
  assert.equal(history.at(-1).cpl, null);
});

test('five-day trends never reinterpret legacy three-day samples', () => {
  const prev = run(1), now = run(2);
  prev.adsets[0].reviewHistory = [{spend:160,cpl:null}];
  now.adsets[0].windows.d5 = {spend:500,cpl:250,hyrosLeads:2};
  addReviewHistory(now,prev);
  const [old,last] = now.adsets[0].reviewHistory;
  assert.equal(old.d5,undefined);
  assert.deepEqual(last.d5,{spend:500,cpl:250});
  assert.equal(last.spend,160);
});
