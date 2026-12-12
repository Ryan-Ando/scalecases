import test from 'node:test';
import assert from 'node:assert/strict';
import { changes, nextReview } from './mvaReview.js';

test('watch outcomes overlap action categories but never include provisional, new or unchanged rows', () => {
  const row = { previousAction:'Watch', action:'Kill', hyrosStatus:'ready' };
  assert.deepEqual(changes(row), ['New Kill','Watch to Kill']);
  assert.deepEqual(changes({...row, action:'Scale hard'}), ['Scale opportunity','Watch recovered']);
  assert.deepEqual(changes({...row, action:'Keep'}), ['Now Keep','Watch recovered']);
  for (const patch of [{ action:'Watch' }, { previousAction:null }, { hyrosStatus:'pending' }])
    assert.deepEqual(changes({...row,...patch}), []);
});

test('Pacific countdown follows odd-hour slots and daylight saving transitions', () => {
  assert.equal(nextReview(new Date('2026-12-11T20:35:00Z')), '1 PM PT in 0h 25m');
  assert.equal(nextReview(new Date('2026-12-12T07:00:00Z')), '7 AM PT in 8h 0m');
  assert.equal(nextReview(new Date('2026-03-08T07:00:00Z')), '7 AM PT in 7h 0m');
  assert.equal(nextReview(new Date('2026-11-01T06:00:00Z')), '7 AM PT in 9h 0m');
});
