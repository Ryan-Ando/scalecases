import test from 'node:test';
import assert from 'node:assert/strict';
import { createMvaSchedule, dashboardNeedsCatchup } from '../mva/schedule.js';
import { slotFor } from '../mva/time.js';

const silent = { error() {} };

test('slots stay on Pacific local hours across winter and summer', () => {
  assert.equal(slotFor(new Date('2027-01-07T14:59:00Z')), null);
  assert.equal(slotFor(new Date('2027-01-07T15:00:00Z')), '2027-01-07T07');
  assert.equal(slotFor(new Date('2026-07-07T14:00:00Z')), '2026-07-07T07');
  assert.equal(slotFor(new Date('2027-01-08T07:00:00Z')), '2027-01-07T23');
  assert.equal(slotFor(new Date('2027-01-07T16:00:00Z')), null);
});

test('the timer runs once per slot and retries a failure without a second success', async () => {
  let now = new Date('2027-01-07T15:00:00Z');
  let calls = 0;
  const saved = [];
  const schedule = createMvaSchedule({
    now: () => now,
    log: silent,
    save: (state) => saved.push(state.lastSlot),
    run: async () => { calls += 1; },
  });
  await schedule.tick();
  await schedule.tick();
  assert.equal(calls, 1);
  now = new Date('2027-01-07T17:00:00Z');
  await schedule.tick();
  assert.equal(calls, 2);
  assert.equal(saved.at(-1), '2027-01-07T09');
});

test('a refresh that returns ok:false does not mark the slot successful', async () => {
  let now = new Date('2027-01-07T15:00:00Z');
  let calls = 0;
  const schedule = createMvaSchedule({
    now: () => now,
    log: silent,
    save() {},
    run: async () => {
      calls += 1;
      return { ok: false, error: 'Meta pages incomplete for act_758516163121709: permission' };
    },
  });
  await schedule.tick();
  assert.equal(calls, 1);
  assert.equal(schedule.status().lastSlot, null);
  assert.equal(schedule.status().lastSuccessAt, null);
  assert.match(schedule.status().lastError, /758516163121709/);
  assert.ok(schedule.status().nextRetryAt >= now.getTime() + 15 * 60 * 1000);
  await schedule.tick();
  assert.equal(calls, 1);
  now = new Date(now.getTime() + 16 * 60 * 1000);
  await schedule.tick();
  assert.equal(calls, 2);
  assert.equal(schedule.status().lastSlot, null);
});

test('boot catch-up reruns a slot that was saved as a success while the dashboard is down', async () => {
  assert.equal(dashboardNeedsCatchup({ ready:true, ruleVersion:'v2.6-levi' }, {ok:true}),true);
  assert.equal(dashboardNeedsCatchup({ ready:true, ruleVersion:'v3.1-auto-pause' }, {ok:true}),false);
  assert.equal(dashboardNeedsCatchup(null, null), true);
  assert.equal(dashboardNeedsCatchup({ ready: false }, { ok: true }), true);
  assert.equal(dashboardNeedsCatchup({ ready: true }, { ok: false }), true);
  assert.equal(dashboardNeedsCatchup({ ready: true }, { ok: true }), false);

  let now = new Date('2026-12-07T23:00:00Z');
  let calls = 0;
  const schedule = createMvaSchedule({
    now: () => now,
    log: silent,
    save() {},
    load: () => ({ lastSlot: '2026-12-07T15', lastSuccessAt: '2026-12-07T23:49:27.954Z', lastError: null, nextRetryAt: 0 }),
    needsCatchup: () => true,
    run: async () => { calls += 1; return { ok: true }; },
  });
  await schedule.tick();
  await schedule.tick();
  assert.equal(calls, 1);
  assert.equal(schedule.status().lastSlot, '2026-12-07T15');
  assert.equal(schedule.status().lastError, null);

  calls = 0;
  now = new Date('2026-12-08T08:00:00Z');
  const overnight = createMvaSchedule({
    now: () => now, log: silent, save() {}, needsCatchup: () => true,
    run: async () => { calls += 1; },
  });
  await overnight.tick();
  assert.equal(calls, 0);

  now = new Date('2026-12-07T23:00:00Z');
  const cooling = createMvaSchedule({
    now: () => now, log: silent, save() {},
    load: () => ({ lastSlot: '2026-12-07T15', nextRetryAt: now.getTime() + 60 * 60 * 1000 }),
    needsCatchup: () => true,
    run: async () => { calls += 1; },
  });
  await cooling.tick();
  assert.equal(calls, 0);
});

test('three failures skip the slot and a quiet gate can postpone', async () => {
  let now = new Date('2026-07-07T14:00:00Z');
  let calls = 0;
  const failing = createMvaSchedule({
    now: () => now, log: silent, save() {},
    run: async () => { calls += 1; throw new Error('meta incomplete'); },
  });
  await failing.tick();
  await failing.tick();
  assert.equal(calls, 1);
  now = new Date(now.getTime() + 16 * 60 * 1000);
  await failing.tick();
  now = new Date(now.getTime() + 16 * 60 * 1000);
  await failing.tick();
  now = new Date(now.getTime() + 16 * 60 * 1000);
  await failing.tick();
  assert.equal(calls, 3);
  assert.equal(failing.status().lastError, 'meta incomplete');

  now = new Date('2026-07-07T16:00:00Z');
  let waits = 0;
  const gated = createMvaSchedule({
    now: () => now, log: silent, save() {},
    gate: async () => ({ wait: true, reason: 'queue' }),
    run: async () => { waits += 1; },
  });
  await gated.tick();
  assert.equal(waits, 0);
  assert.equal(gated.status().lastError, 'queue');
});
