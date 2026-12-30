import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadName } from '../uploadName.js';

test('state labels apply only to tagged uploads and preserve file extensions', () => {
  assert.equal(uploadName('A.2.mp4','123'), 'A.2_123.mp4');
  assert.equal(uploadName('A.2.mp4','123','CA'), 'A.2_123 LSS CA.mp4');
  assert.equal(uploadName('A-lss_tx.JPG','123','TX'), 'A_123 LSS TX.JPG');
  assert.throws(() => uploadName('A LSS FL.mov','123','CA'), /differs/);
});
