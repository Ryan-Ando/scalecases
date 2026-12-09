import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { MAX_LIMIT, MAX_TEXT } from '../mva/feedback.js';
import { ROW, boot } from './feedback-helpers.js';

test('both routes need the Bearer token like the other /api/mva routes', async () => {
  const t = await boot();
  try {
    const none = await t.call('GET', '', undefined, { authorization: '' });
    assert.equal(none.status, 401);
    const wrong = await t.call('POST', '', { ...ROW, text: 'x' }, { authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);
    assert.equal(fs.existsSync(t.file), false, 'a rejected POST writes nothing');
    assert.equal((await t.call('GET', '')).status, 200);
  } finally { await t.close(); }
});

test('POST validates the body and returns a clear 400 without writing', async () => {
  const t = await boot();
  try {
    const bad = [
      [{ ...ROW }, 'no text'],
      [{ ...ROW, text: '   ' }, 'blank text'],
      [{ ...ROW, text: 5 }, 'non-string text'],
      [{ ...ROW, text: 'x'.repeat(MAX_TEXT + 1) }, 'text over the cap'],
      [{ ...ROW, text: 'ok', adsetId: '' }, 'no adset id'],
      [{ ...ROW, text: 'ok', adsetId: 'a b/c' }, 'bad adset id characters'],
      [{ ...ROW, text: 'ok', tag: 'great' }, 'unknown tag'],
      [{ ...ROW, text: 'ok', botAction: 'Delete' }, 'unknown action'],
      [{ ...ROW, text: 'ok', adsetName: 'n'.repeat(400) }, 'name too long'],
    ];
    for (const [body, label] of bad) {
      const res = await t.call('POST', '', body);
      assert.equal(res.status, 400, label);
      const json = await res.json();
      assert.equal(json.ok, false, label);
      assert.ok(json.error, label);
    }
    assert.equal((await t.call('POST', '', ['array'])).status, 400);
    assert.equal(fs.existsSync(t.file), false);
  } finally { await t.close(); }
});

test('text at exactly the cap is accepted and trimmed', async () => {
  const t = await boot();
  try {
    const res = await t.call('POST', '', { ...ROW, text: `  ${'x'.repeat(MAX_TEXT)}  ` });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).entry.text.length, MAX_TEXT);
  } finally { await t.close(); }
});

test('POST appends one JSON line per entry with server-set id and timestamp', async () => {
  const stamps = ['2026-12-08T20:00:00.000Z', '2026-12-08T21:00:00.000Z'];
  let ids = 0;
  let times = 0;
  const t = await boot({ now: () => new Date(stamps[times++]), newId: () => `id-${ids++}` });
  try {
    const first = await t.call('POST', '', {
      ...ROW, text: 'Hook is weak, kill is right', tag: 'Disagree', id: 'client-id', createdAt: '1999-01-01T00:00:00Z', extra: 'dropped',
    });
    assert.equal(first.status, 201);
    const saved = (await first.json()).entry;
    assert.equal(saved.id, 'id-0');
    assert.equal(saved.createdAt, stamps[0], 'client timestamp and id are ignored');
    assert.equal(saved.tag, 'disagree');
    assert.equal(saved.state, 'NC');
    assert.equal(saved.scope, 'adset');
    assert.equal(saved.name, ROW.adsetName);
    assert.equal(saved.botAction, 'Kill');
    assert.deepEqual(saved.metrics, ROW.metrics);
    assert.equal('extra' in saved, false);

    const before = fs.readFileSync(t.file, 'utf8');
    await t.call('POST', '', { ...ROW, adId: '555', adName: 'Ad one', text: 'Good edit style', tag: 'good' });
    const after = fs.readFileSync(t.file, 'utf8');
    assert.ok(after.startsWith(before), 'earlier lines are never rewritten');
    const lines = after.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[1].scope, 'ad');
    assert.equal(lines[1].name, 'Ad one');
    assert.equal(lines[1].createdAt, stamps[1]);
  } finally { await t.close(); }
});

test('there is no way to edit or delete an entry', async () => {
  const t = await boot();
  try {
    const { entry } = await (await t.call('POST', '', { ...ROW, text: 'keep me' })).json();
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      assert.equal((await t.call(method, `/${entry.id}`, { text: 'changed' })).status, 404, method);
      assert.equal((await t.call(method, '', { text: 'changed' })).status, 404, method);
    }
    const list = await (await t.call('GET', '')).json();
    assert.deepEqual(list.entries.map(e => e.text), ['keep me']);
  } finally { await t.close(); }
});

test('GET lists newest first and applies adsetId, adId, since and limit', async () => {
  let tick = 0;
  const t = await boot({ now: () => new Date(Date.UTC(2026, 11, 8, 12, tick++)) });
  try {
    const post = body => t.call('POST', '', { ...ROW, ...body });
    await post({ text: 'a1', adsetId: 'A' });
    await post({ text: 'b1', adsetId: 'B' });
    await post({ text: 'a2', adsetId: 'A', adId: 'ad-9', adName: 'Nine' });
    await post({ text: 'a3', adsetId: 'A' });

    const all = await (await t.call('GET', '')).json();
    assert.deepEqual(all.entries.map(e => e.text), ['a3', 'a2', 'b1', 'a1']);
    assert.equal(all.ok, true);
    assert.equal(all.count, 4);
    assert.equal(all.total, 4);

    const onlyA = await (await t.call('GET', '?adsetId=A')).json();
    assert.deepEqual(onlyA.entries.map(e => e.text), ['a3', 'a2', 'a1']);
    const onlyAd = await (await t.call('GET', '?adsetId=A&adId=ad-9')).json();
    assert.deepEqual(onlyAd.entries.map(e => e.text), ['a2']);

    const since = await (await t.call('GET', `?since=${encodeURIComponent('2026-12-08T12:02:00Z')}`)).json();
    assert.deepEqual(since.entries.map(e => e.text), ['a3', 'a2']);

    const limited = await (await t.call('GET', '?limit=2')).json();
    assert.deepEqual(limited.entries.map(e => e.text), ['a3', 'a2']);
    assert.equal(limited.count, 2);
    assert.equal(limited.total, 4, 'total counts matches before the limit');

    const none = await (await t.call('GET', '?adsetId=missing')).json();
    assert.deepEqual(none.entries, []);
    assert.equal(none.total, 0);
  } finally { await t.close(); }
});

test('GET rejects a bad since or limit and caps a huge limit', async () => {
  const t = await boot();
  try {
    assert.equal((await t.call('GET', '?since=yesterday-ish')).status, 400);
    assert.equal((await t.call('GET', '?limit=0')).status, 400);
    assert.equal((await t.call('GET', '?limit=abc')).status, 400);
    const big = await (await t.call('GET', '?limit=99999')).json();
    assert.equal(big.limit, MAX_LIMIT);
  } finally { await t.close(); }
});
