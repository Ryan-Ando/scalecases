import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { writeJson } from '../mva/store.js';
import { createMvaRouter, MANUAL_COOLDOWN_MS } from '../routes/mva.js';
import authRoutes, { requireLogin } from '../routes/auth.js';

async function serve(router, { auth = false } = {}) {
  const app = express();
  app.use(express.json());
  if (auth) app.use('/api', requireLogin);
  app.use('/api/auth', authRoutes);
  app.use('/api/mva', router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(resolve => server.close(resolve)) };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('POST /api/mva/refresh starts one run, answers 409 while it runs, 429 inside the cooldown, 202 after it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-manual-'));
  let clock = 1_000_000;
  let running = false;
  let starts = 0;
  let gate = deferred();
  const router = createMvaRouter({
    run: async () => { starts += 1; running = true; await gate.promise; running = false; return { ok: true }; },
    isRunning: () => running,
    progress: () => ({ startedAt: '2026-12-08T18:00:00.000Z', finishedAt: null, lastError: null }),
    now: () => clock,
    root: () => dir,
    schedule: () => null,
  });
  const api = await serve(router);
  try {
    const first = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
    assert.equal(first.status, 202);
    assert.equal((await first.json()).ok, true);
    assert.equal(starts, 1);

    const second = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
    assert.equal(second.status, 409, 'a run is in flight');
    const body = await second.json();
    assert.equal(body.reason, 'already running');
    assert.equal(body.running, true);
    assert.equal(starts, 1, 'no second pipeline was started');

    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    clock += 30_000;
    const cooling = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
    assert.equal(cooling.status, 429);
    const cool = await cooling.json();
    assert.equal(cool.reason, 'cooldown');
    assert.equal(cool.retryAfterSeconds, 90);
    assert.equal(cooling.headers.get('retry-after'), '90');
    assert.equal(starts, 1);

    clock += MANUAL_COOLDOWN_MS;
    gate = deferred();
    gate.resolve();
    const again = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
    assert.equal(again.status, 202);
    assert.equal(starts, 2);
  } finally {
    gate.resolve();
    await api.close();
  }
});

test('the manual cooldown is two minutes', () => {
  assert.equal(MANUAL_COOLDOWN_MS, 120_000);
});

test('a run that throws or reports failure does not break the endpoint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-manual-'));
  let clock = 5_000_000;
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  const outcomes = [() => { throw new Error('sync boom'); }, async () => { throw new Error('async boom'); }, async () => ({ ok: false, error: 'no meta' })];
  const router = createMvaRouter({
    run: () => outcomes.shift()(),
    isRunning: () => false,
    progress: () => ({}),
    now: () => clock,
    root: () => dir,
  });
  const api = await serve(router);
  try {
    for (let i = 0; i < 3; i += 1) {
      const response = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
      assert.equal(response.status, 202);
      clock += MANUAL_COOLDOWN_MS + 1;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally {
    console.error = original;
    await api.close();
  }
  assert.ok(errors.some(line => line.includes('sync boom')));
  assert.ok(errors.some(line => line.includes('async boom')));
  assert.ok(errors.some(line => line.includes('no meta')));
});

test('the endpoint needs the login token once APP_PASSWORD is set', async () => {
  const previous = process.env.APP_PASSWORD;
  process.env.APP_PASSWORD = 'unit-test-password';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-manual-'));
  let starts = 0;
  const router = createMvaRouter({ run: async () => { starts += 1; return { ok: true }; }, isRunning: () => false, progress: () => ({}), root: () => dir });
  const api = await serve(router, { auth: true });
  try {
    const anonymous = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST' });
    assert.equal(anonymous.status, 401);
    const wrong = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST', headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
    assert.equal(starts, 0);
    const login = await fetch(`${api.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'unit-test-password' }),
    });
    const { token } = await login.json();
    const ok = await fetch(`${api.base}/api/mva/refresh`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(ok.status, 202);
    assert.equal(starts, 1);
    assert.equal((await fetch(`${api.base}/api/mva/status`)).status, 401);
  } finally {
    if (previous === undefined) delete process.env.APP_PASSWORD; else process.env.APP_PASSWORD = previous;
    await api.close();
  }
});

test('GET /api/mva/status exposes running, startedAt, finishedAt and lastError', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-manual-'));
  writeJson(path.join(dir, 'status.json'), { ok: true, at: '2026-12-08T17:00:00.000Z', calls: { meta: 7, hyros: 3 } });
  let state = { running: true, startedAt: '2026-12-08T18:00:00.000Z', finishedAt: null, lastError: null };
  const router = createMvaRouter({ run: async () => ({ ok: true }), isRunning: () => state.running, progress: () => state, root: () => dir, schedule: () => ({ slots: '07' }) });
  const api = await serve(router);
  try {
    let status = await (await fetch(`${api.base}/api/mva/status`)).json();
    assert.equal(status.running, true);
    assert.equal(status.startedAt, '2026-12-08T18:00:00.000Z');
    assert.equal(status.finishedAt, null);
    assert.equal(status.lastError, null);
    assert.equal(status.calls.meta, 7, 'the last published status fields are still there');
    assert.equal(status.schedule.slots, '07');

    state = { running: false, startedAt: '2026-12-08T18:00:00.000Z', finishedAt: '2026-12-08T18:03:00.000Z', lastError: 'Meta is down' };
    status = await (await fetch(`${api.base}/api/mva/status`)).json();
    assert.equal(status.running, false);
    assert.equal(status.finishedAt, '2026-12-08T18:03:00.000Z');
    assert.equal(status.lastError, 'Meta is down');

    // After a restart there is no in-memory run; a failed status.json still surfaces its error.
    writeJson(path.join(dir, 'status.json'), { ok: false, at: 'x', error: 'old failure' });
    state = { running: false, startedAt: null, finishedAt: null, lastError: null };
    status = await (await fetch(`${api.base}/api/mva/status`)).json();
    assert.equal(status.lastError, 'old failure');
    assert.equal(status.startedAt, null);
  } finally {
    await api.close();
  }
});
