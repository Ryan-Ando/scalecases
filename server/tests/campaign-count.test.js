import test from 'node:test';
import assert from 'node:assert/strict';
import { countCampaignSets } from '../campaignCount.js';

const row = (id,status) => ({id,status,account_id:'12',campaign_id:'34'});
const count = get => countCampaignSets('act_12','34',get);
test('live count includes paused sets, removes duplicates and ignores deleted and archived sets', async () => {
  assert.equal(await count(async after => after ? {
    data:[row('1','ACTIVE'),row('2','PAUSED'),row('3','ARCHIVED')]
  } : {data:[row('1','ACTIVE'),row('4','DELETED')],paging:{next:'next',cursors:{after:'abc'}}}),2);
  assert.equal(await count(async () => ({data:[]})),0);
});
test('invalid responses never become empty or partial counts',async () => {
  for (const result of [{},{data:[],paging:{next:'next'}},{data:[{...row('1','ACTIVE'),campaign_id:'55'}]}])
    await assert.rejects(count(async () => result));
});
