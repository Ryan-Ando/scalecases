import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pauseOverLimit,recentPauses} from '../routes/autoPause.js';
import {evaluate} from '../mva/actions.js';
import {triggers} from '../mva/cap.js';
import {allWindows} from '../mva/time.js';

const now=new Date('2026-12-16T19:00Z');
const w=(spend,hyrosLeads)=>({spend,hyrosLeads});
const row={id:'123',campaignId:'456',accountId:'act_789',campaignName:'CA campaign',name:'A',state:'CA',
 status:'ACTIVE',hyrosStatus:'ready',leadSource:'native',windows:{d3:w(1200.01,2),d5:w(1300,6)}};
const active={id:'123',account_id:'789',campaign_id:'456',status:'ACTIVE',effective_status:'ACTIVE'};
function fixture(rows=[row]){
 const root=mkdtempSync(path.join(tmpdir(),'cap-test-'));
 const doc={adsets:rows,windows:allWindows(now),attribution:{mode:'native'},generatedAt:now.toISOString()};
 const writes=[], grid=[];
 const run=(opts={})=>pauseOverLimit(root,doc,{clock:()=>+now,remember:e=>grid.push(e),
   read:async()=>({...active,status:writes.length?'PAUSED':'ACTIVE'}),pause:async id=>writes.push(id),...opts});
 return {run,events:()=>recentPauses(root,+now),writes,grid};
}
test('each window qualifies independently, strict thresholds and no lead pooling',()=>{
 for(const [state,cap] of [['CA',600],['TX',600],['FL',300],['WA',600]]){
   for(const key of ['d3','d5']){
     const windows={d3:w(0,0),d5:w(2100,10)};
     for(const n of [1,2,5]){
       windows[key]=w(cap*n,n);
       assert.equal(triggers(windows,state).length,0);
       windows[key]=w(cap*Math.max(1,n)+.01,n);
       assert.equal(triggers(windows,state).length,n>=2?1:0);
       if(n>=2)assert.equal(evaluate(windows,state,{goals:{}}).action,'Kill');
     }
   }
 }
});
test('two hits send one ad set write and verified event even on replay',async()=>{
 const f=fixture([{...row,windows:{d3:w(1210,2),d5:w(2200,3)}}]);
 await f.run(); await f.run({read:async()=>active});
 assert.deepEqual(f.writes,['123']);
 assert.equal(f.grid[0].level,'adset');
 assert.equal(f.events()[0].status,'confirmed');
 assert.equal(f.events()[0].hits.length,2);
});
test('partial, stale, mismatched, already inactive and low volume are never paused',async()=>{
 const f=fixture([{...row,hyrosStatus:'partial'},{...row,leadSource:'reconstructed'},
   {...row,windows:{d3:w(1600,1),d5:w(2000,1)}}]);
 await f.run();assert.equal(f.writes.length,0);
 for(const opts of [{clock:()=>+now+16*60000},{read:async()=>({...active,campaign_id:'123'})},
   {read:async()=>({...active,effective_status:'CAMPAIGN_PAUSED'})}]){
    const x=fixture();await x.run(opts);assert.equal(x.writes.length,0);
 }
});
test('failed and uncertain writes remain separate, later verification does not resend',async()=>{
 const f=fixture();
 await f.run({pause:async()=>{throw Error('rejected')}});
 assert.equal(f.events()[0].status,'failed');
 const x=fixture();
 await x.run({read:async()=>active});
 assert.equal(x.events()[0].status,'pending');
 await x.run();
 assert.equal(x.events()[0].status,'confirmed');
 assert.equal(x.writes.length,1);
});

test('zero leads triggers at exact spend in either window, even with older conversions',async()=>{
 for(const [state,limit] of [['FL',125],['SC',270],['TX',270]]){
  for(const key of ['d3','d5']){
   const windows={d3:w(0,0),d5:w(900,5)};
   windows[key]=w(limit-.01,0);
   assert.deepEqual(triggers(windows,state),[]);
   windows[key]=w(limit,0);
   const f=fixture([{...row,state,windows}]);
   await f.run();
   assert.equal(f.writes.length,1);
   assert.equal(f.events()[0].hits[0].limit,limit);
   assert.equal(evaluate({...windows,hour:8},state,{goals:{}}).action,'Kill');
  }
 }
 assert.deepEqual(triggers({d3:w(400,null),d5:w(550,undefined)},'CA'),[]);
});
