import test from 'node:test';
import assert from 'node:assert/strict';
import { remainingSets } from './campaignCapacity.js';

test('14-copy draft capacity, including paused sets', () => {
  assert.equal(remainingSets({adSetCount:200}),0);
  assert.equal(remainingSets({adSetCount:19}),181);
  assert.equal(remainingSets({adSetCount:'186'}),14);
  assert.equal(remainingSets({adSetCount:187}),13);
  assert.equal(remainingSets(undefined),Infinity);
});
