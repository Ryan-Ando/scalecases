import test from 'node:test';
import assert from 'node:assert/strict';
import { inScope, mixedAccount, scopedRows } from '../campaignScope.js';
import { pullTotals } from '../mva/metaRead.js';
import { rollupByState } from '../mva/hyrosStateCpl.js';

const account = 'act_' + mixedAccount;
test('only identified LSS campaigns from the shared account enter law', () => {
  for (const name of ['LSS CA TEST','test_lss-tx','Lss / NJ']) {
    assert.ok(inScope(account,name,'law'));
    assert.ok(!inScope(mixedAccount,name,'term'));
  }
  for (const name of ['Term Test','MP Term Test','Veteran Final Expense','LSS_term CA','FLSS',undefined]) {
    assert.ok(!inScope(account,name,'law'));
    assert.ok(inScope(account,name,'term'));
  }
  assert.ok(inScope('act_other','CA','law'));
  assert.deepEqual(scopedRows(account,[{name:'LSS',campaign:{name:'Term'}},{campaign:{name:'LSS'}}]),[{campaign:{name:'LSS'}}]);
  assert.deepEqual(scopedRows(account,[{name:'TERM'},{name:'LSS'}],'campaigns'),[{name:'LSS'}]);
});

test('all-status spend, ad set index and Hyros totals exclude insurance', async () => {
  const rows = ['LSS CA TEST','TERM CA'].map((campaign_name,i)=>({
    campaign_name, campaign_id:'c'+i, adset_id:'s'+i, spend:150,
    date_start:'2026-12-22',date_stop:'2026-12-26',
  }));
  const data = await pullTotals({client:{paged:async()=>rows},accounts:[account],windows:{d5:{start:'2026-12-22',end:'2026-12-26'},d30:{start:'2026-11-27',end:'2026-12-26'}}});
  assert.deepEqual(data.campaigns.map(c=>c.id),['c0']);
  assert.equal(data.campaigns[0].spend.d5,150);
  assert.deepEqual(data.adsets.map(c=>c.id),['s0']);
  assert.equal(rollupByState(rows.map(r=>({...r,campaign:r.campaign_name,account:'B2C Term Life'}))).all.spend,150);
});
