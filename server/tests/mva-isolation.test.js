import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createMetaClient } from '../mva/metaRead.js';
import { createHyrosClient } from '../mva/hyrosRead.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'mva');
const banned = [
  'routes/hyros', 'routes/ghl', 'routes/sheets', 'routes/digest', 'routes/facebook',
  'FB_WRITE_TOKEN', '/api/hyros/sync', 'sync-cpl', 'run-all', 'refresh-cpl',
  'campaign-cpl', '/api/ghl', 'tag-contacts', 'enrich-utm', 'qualified-lead',
];

function filesIn(dir) {
  return fs.readdirSync(dir).filter(name => name.endsWith('.js') || name.endsWith('.json')).map(name => path.join(dir, name));
}

test('the bot module does not import writers or the shared Meta queue', () => {
  const paths = [...filesIn(root), path.join(root, '..', 'routes', 'mva.js')];
  const hits = [];
  for (const file of paths) {
    const text = fs.readFileSync(file, 'utf8');
    for (const phrase of banned) {
      if (text.includes(phrase)) hits.push(`${path.basename(file)}:${phrase}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('the tab does not label leads as stage or opt-ins and does not call writers', () => {
  const text = fs.readFileSync(path.resolve(root, '..', '..', 'client', 'src', 'MvaAdsBot.jsx'), 'utf8');
  assert.equal(/stage/i.test(text), false);
  assert.equal(/opt-?in/i.test(text), false);
  assert.equal(text.includes('/api/mva/'), true);
  for (const phrase of ['/api/hyros', '/api/ghl', '/api/sheets', '/api/digest', '/api/facebook']) {
    assert.equal(text.includes(phrase), false, phrase);
  }
});

test('Meta and Hyros clients issue GET requests and stop at the cap', async () => {
  const methods = [];
  const meta = createMetaClient({
    token: 'read-token',
    callCap: 1,
    sleep: async () => {},
    fetch: async (_url, opts) => {
      methods.push(opts.method);
      return { json: async () => ({ data: [] }) };
    },
  });
  await meta.get('https://example.test/insights');
  await assert.rejects(() => meta.get('https://example.test/again'), /cap/);
  const hy = createHyrosClient({
    key: 'test-key',
    callCap: 1,
    fetch: async (_url, opts) => {
      methods.push(opts.method);
      assert.equal(opts.headers['API-Key'], 'test-key');
      return { json: async () => ({ result: [] }) };
    },
  });
  await hy.get('leads?pageSize=1');
  await assert.rejects(() => hy.get('leads?pageSize=1'), /cap/);
  assert.deepEqual(methods, ['GET', 'GET']);
});
