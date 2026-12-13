import test from 'node:test';
import assert from 'node:assert/strict';
import { metaAccounts } from '../admanageAccounts.js';

test('includes Meta accounts after unrelated pages and deduplicates within a workspace', async () => {
  const account = { type: 'facebook', workspaceId: 'one', accountId: '123' };
  const pages = [[account], [{ ...account, type:'google' }], [account, { ...account, type:'meta', accountId:'456' }]];
  let page = 0;
  const result = await metaAccounts(async path => {
    page++;
    assert.equal(path, '/v1/adaccounts?limit=100&page='+page);
    return {data:pages[page-1],pagination:{page,totalPages:3}};
  });
  assert.deepEqual(result.map(a=>a.accountId), ['123','456']);
});
test('never returns a partial list if another page fails', async () => {
  let first = true;
  await assert.rejects(metaAccounts(async () => {
    if (!first) throw Error('Unavailable');
    first = false;
    return {data:[{type:'meta',accountId:'123',workspaceId:'one'}],pagination:{totalPages:2}};
  }), /Unavailable/);
});
test('rejects malformed responses instead of caching empty results', async () => {
  await assert.rejects(metaAccounts(async () => ({})), /Unexpected/);
});
