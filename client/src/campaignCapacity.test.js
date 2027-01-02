import test from 'node:test';
import assert from 'node:assert/strict';
import { campaignCount, capacityNotice } from './campaignCapacity.js';

test('Florida counts above 200 remain visible with an advisory', () => {
  const c = {name:'LSS FL 2',adSetCount:'300'};
  assert.equal(campaignCount(c),300);
  assert.match(capacityNotice(c,1),/300 ad sets.*You can continue/);
  assert.equal(capacityNotice(c,0),'');
});
test('refreshing and changing the batch updates the advisory', () => {
  const c = {name:'LSS CA',adSetCount:195};
  assert.equal(capacityNotice(c,5),'');
  assert.ok(capacityNotice(c,6));
  assert.equal(capacityNotice({...c,adSetCount:190},6),'');
  assert.equal(campaignCount(undefined),null);
  assert.equal(capacityNotice(undefined,14),'');
});
