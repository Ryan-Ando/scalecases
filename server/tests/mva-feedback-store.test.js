import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFileStore, selectEntries, validateFeedback } from '../mva/feedback.js';
import { ROW, boot } from './feedback-helpers.js';

test('an empty or missing file lists as empty; a torn line is skipped, not fatal', async () => {
  const t = await boot();
  try {
    assert.deepEqual((await (await t.call('GET', '')).json()).entries, []);
    await t.call('POST', '', { ...ROW, text: 'good line' });
    fs.appendFileSync(t.file, '{"truncated": tru\n');
    await t.call('POST', '', { ...ROW, text: 'after the torn line' });
    const list = await (await t.call('GET', '')).json();
    assert.deepEqual(list.entries.map(e => e.text).sort(), ['after the torn line', 'good line']);
  } finally { await t.close(); }
});

test('entries written before a restart are read back by a fresh store on the same file', async () => {
  const t = await boot();
  try {
    await t.call('POST', '', { ...ROW, text: 'survives restarts' });
    const reopened = createFileStore(t.file);
    assert.deepEqual(reopened.list().map(e => e.text), ['survives restarts']);
  } finally { await t.close(); }
});

test('a failing store returns 500 with no stack or path in the body', async () => {
  const store = { append() { throw new Error('EACCES /var/data/secret-path'); }, list() { throw new Error('EIO /var/data/secret-path'); } };
  const t = await boot({ store });
  try {
    const post = await t.call('POST', '', { ...ROW, text: 'x' });
    assert.equal(post.status, 500);
    assert.equal((await post.text()).includes('/var/data'), false);
    const get = await t.call('GET', '');
    assert.equal(get.status, 500);
    assert.equal((await get.text()).includes('/var/data'), false);
  } finally { await t.close(); }
});

test('validateFeedback and selectEntries work without HTTP', () => {
  const ok = validateFeedback({ ...ROW, text: 'hi', metrics: { spend3d: 'NaN', cpl3d: Infinity, hyrosLeads3d: 2 } });
  assert.deepEqual(ok.entry.metrics, { spend3d: null, hyrosLeads3d: 2, cpl3d: null, cpl5d: null, cpl30d: null, spend30d: null });
  assert.equal(validateFeedback(null).error.length > 0, true);
  const picked = selectEntries([
    { createdAt: '2026-12-08T10:00:00.000Z', adsetId: 'A' },
    { createdAt: '2026-12-08T11:00:00.000Z', adsetId: 'A' },
  ], { adsetId: 'A', adId: null, since: null, limit: 1 });
  assert.equal(picked.total, 2);
  assert.equal(picked.entries[0].createdAt, '2026-12-08T11:00:00.000Z');
});

test('the default store lives under DATA_DIR/mva-bot, the same folder as dashboard.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-feedback-default-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  try {
    const { defaultFile } = await import('../mva/feedback.js');
    assert.equal(defaultFile(), path.join(dir, 'mva-bot', 'feedback.jsonl'));
  } finally {
    if (previous === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server/index.js mounts the router on /api/mva/feedback inside the law-only block', () => {
  const text = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'index.js'), 'utf8');
  assert.ok(text.includes("app.use('/api/mva/feedback'"));
  assert.ok(text.indexOf("app.use('/api/mva/feedback'") > text.indexOf('if (isLaw)'));
});
