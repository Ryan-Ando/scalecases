import test from 'node:test';
import assert from 'node:assert/strict';
import { rejectionIndex } from './rejectionHistory.js';

test('review warnings match campaign copies without combining variants or double counting', () => {
  const ad = {id:'1',name:'0620-Neck-1 LSS CA.mp4'};
  const hits = rejectionIndex([ad]);
  assert.deepEqual(hits('0620-Neck-1-test','0620-Neck-1.mp4'),[ad]);
  assert.deepEqual(hits('0620-Neck-1 - Copy'),[ad]);
  assert.deepEqual(hits('0620-Back-1'),[]);
  assert.deepEqual(hits('0620-Neck-2'),[]);
  assert.deepEqual(hits(''),[]);
});
