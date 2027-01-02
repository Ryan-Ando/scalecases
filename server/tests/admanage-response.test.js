import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAdManage } from '../admanageResponse.js';

const copy = data => checkAdManage('/v1/manage/duplicate-adset', 'POST', {ok:true,status:201},data);
test('201 with a failed copy exposes the nested Meta error', () => {
  assert.throws(()=>copy({success:false,results:[{error:{error_user_msg:'Budget too low',code:100}}]}), /Budget too low.*100/);
  assert.throws(()=>copy({success:false,results:[{error:'Permission denied'}]}), /Permission denied/);
  assert.throws(()=>copy({success:true,results:[]}), /No confirmed/);
});
test('only confirmed IDs advance a draft', () => {
  const results = [{newAdSetId:'120255941238340523'}];
  assert.deepEqual(copy({results}).results,results);
  assert.deepEqual(copy({data:{results}}).results,results);
  assert.throws(()=>copy({success:false,results}));
  assert.throws(()=>copy({results:[{newAdSetId:Number(results[0].newAdSetId)}]}));
});
