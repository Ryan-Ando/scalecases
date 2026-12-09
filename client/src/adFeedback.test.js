import test from 'node:test';
import assert from 'node:assert/strict';
import { FEEDBACK_MAX, buildFeedbackPayload, createFeedbackApi, formatWhen, tagLabel, textProblem } from './adFeedback.js';

const ROW = {
  id: '120256102579640558',
  name: '0328-Red PR-1-img',
  campaignId: '120252481002000558',
  campaignName: 'Test NC',
  state: 'NC',
  action: 'Kill',
  reason: '$406 spent with 0 Hyros leads',
  windows: {
    d3: { spend: 406.08, hyrosLeads: 0, cpl: null },
    d5: { spend: 500, hyrosLeads: 1, cpl: 500 },
    d30: { spend: 900, hyrosLeads: 6, cpl: 150 },
  },
};
const AD = { id: '555', name: 'Ad one', state: 'NC', windows: { d3: { spend: 100, hyrosLeads: 2, cpl: 50 } } };

test('an ad set payload carries ids, names, the bot call and the 3D metrics', () => {
  const payload = buildFeedbackPayload({ row: ROW, text: '  hook is weak  ', tag: 'bad' });
  assert.equal(payload.text, 'hook is weak');
  assert.equal(payload.tag, 'bad');
  assert.equal(payload.adsetId, '120256102579640558');
  assert.equal(payload.adId, null);
  assert.equal(payload.adsetName, ROW.name);
  assert.equal(payload.adName, null);
  assert.equal(payload.campaignName, 'Test NC');
  assert.equal(payload.state, 'NC');
  assert.equal(payload.botAction, 'Kill');
  assert.deepEqual(payload.metrics, { spend3d: 406.08, hyrosLeads3d: 0, cpl3d: null, cpl5d: 500, cpl30d: 150, spend30d: 900 });
});

test('an ad payload uses the ad id, name and its own metrics but the ad set call', () => {
  const payload = buildFeedbackPayload({ row: ROW, ad: AD, text: 'good edit', tag: null });
  assert.equal(payload.adId, '555');
  assert.equal(payload.adName, 'Ad one');
  assert.equal(payload.adsetId, '120256102579640558');
  assert.equal(payload.tag, null);
  assert.equal(payload.botAction, 'Kill');
  assert.equal(payload.metrics.spend3d, 100);
  assert.equal(payload.metrics.hyrosLeads3d, 2);
  assert.equal(payload.metrics.cpl3d, 50);
  assert.equal(payload.metrics.cpl5d, null);
});

test('missing or non-numeric metrics become null, never NaN', () => {
  const payload = buildFeedbackPayload({ row: { id: 'x', name: 'n', windows: { d3: { spend: 'abc', cpl: NaN } } }, text: 't' });
  assert.deepEqual(Object.values(payload.metrics), [null, null, null, null, null, null]);
  assert.equal(payload.botAction, null);
  assert.equal(payload.campaignId, null);
});

test('textProblem blocks empty and over-long notes', () => {
  assert.match(textProblem(''), /Type a note/);
  assert.match(textProblem('   \n'), /Type a note/);
  assert.equal(textProblem('x'.repeat(FEEDBACK_MAX)), null);
  assert.match(textProblem('x'.repeat(FEEDBACK_MAX + 1)), /Too long/);
});

test('tagLabel maps keys to the three labels', () => {
  assert.equal(tagLabel('good'), 'Good');
  assert.equal(tagLabel('bad'), 'Bad');
  assert.equal(tagLabel('disagree'), "Disagree with the bot's call");
  assert.equal(tagLabel('nope'), null);
});

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url, init }); return handler(url, init); };
  return { impl, calls };
}
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

test('api.add POSTs JSON to /api/mva/feedback and returns the saved entry', async () => {
  const fake = fakeFetch(() => json(201, { ok: true, entry: { id: 'e1', text: 'hi' } }));
  const api = createFeedbackApi('https://server.test', fake.impl);
  const entry = await api.add({ text: 'hi', adsetId: 'A' });
  assert.equal(entry.id, 'e1');
  assert.equal(fake.calls[0].url, 'https://server.test/api/mva/feedback');
  assert.equal(fake.calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(fake.calls[0].init.body), { text: 'hi', adsetId: 'A' });
});

test('api.add surfaces the server message, or the status when there is none', async () => {
  const withMessage = createFeedbackApi('', fakeFetch(() => json(400, { ok: false, error: 'text is required.' })).impl);
  await assert.rejects(() => withMessage.add({}), /text is required\./);
  const without = createFeedbackApi('', fakeFetch(() => ({ ok: false, status: 502, json: async () => { throw new Error('html'); } })).impl);
  await assert.rejects(() => without.add({}), /502/);
});

test('api.list asks for one ad set (and one ad) and returns the entries array', async () => {
  const fake = fakeFetch(() => json(200, { ok: true, entries: [{ id: 'n1' }] }));
  const api = createFeedbackApi('https://server.test', fake.impl);
  assert.deepEqual(await api.list({ adsetId: 'A' }), [{ id: 'n1' }]);
  assert.equal(fake.calls[0].url, 'https://server.test/api/mva/feedback?adsetId=A&limit=20');
  await api.list({ adsetId: 'A', adId: '9', limit: 5 });
  assert.equal(fake.calls[1].url, 'https://server.test/api/mva/feedback?adsetId=A&limit=5&adId=9');
  const failing = createFeedbackApi('', fakeFetch(() => json(401, { error: 'Not logged in' })).impl);
  await assert.rejects(() => failing.list({ adsetId: 'A' }), /Not logged in/);
});

test('formatWhen formats in the requested zone and tolerates junk', () => {
  assert.equal(formatWhen('2026-12-08T20:05:00.000Z', 'America/Los_Angeles'), 'Dec 8, 12:05 PM');
  assert.equal(formatWhen('not a date'), '');
});
