import test from 'node:test';
import assert from 'node:assert/strict';
import { threeDayWatch, reconcileCampaign, changes, nextReview } from './mvaReview.js';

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

test('Zemsky screenshot reconciles spend while keeping campaign-only leads out of shown CPL', () => {
  const cents = [301990,80189,62733,53620,38944,21093,17348,6542,4718,3293,3043].reduce((x,y) => x+y);
  const leads = [14,3,3,2,2,0,0,0,0,0,0].reduce((x,y) => x+y);
  const bucket = hyrosLeads => ({ hyrosLeads });
  assert.equal(cents, 593513);
  assert.equal(leads, 24);
  assert.equal((cents / 100 / leads).toFixed(2), '247.30');
  assert.equal((cents / 100 / 43).toFixed(2), '138.03');
  assert.deepEqual(reconcileCampaign(bucket(leads), bucket(24), bucket(43)), {hidden:0, outside:19, inconsistent:false});
  assert.deepEqual(reconcileCampaign(bucket(leads), bucket(41), bucket(43)), {hidden:17, outside:2, inconsistent:false});
  assert.equal(reconcileCampaign(bucket(leads), bucket(24), null).outside, null);
  assert.equal(reconcileCampaign(bucket(leads), bucket(24), bucket(20)).inconsistent, true);
});

test('3D advisory uses the state goal and projects one extra lead without extra spend', () => {
  const watch = (spend, hyrosLeads) => threeDayWatch({goal:300, windows:{d3:{spend,hyrosLeads}}});
  assert.equal(watch(179,0),null);
  assert.deepEqual(watch(180,0),{nextCpl:180,recovers:true});
  assert.equal(watch(600,2),null);
  assert.deepEqual(watch(900,2),{nextCpl:300,recovers:true});
  assert.deepEqual(watch(903,2),{nextCpl:301,recovers:false});
  assert.equal(watch(0,null),null);
});
