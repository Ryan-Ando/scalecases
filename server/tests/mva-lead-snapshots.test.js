import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {bucketStats,analyze,researchFinding,byCostTrend} from '../mva/leadResearch.js';
import {readings,enqueueStage,drain,checkpoint,reconcile,report,opportunities,capture} from '../mva/leadSnapshots.js';

const at=Date.parse('2026-12-18T17:22:35Z');
const root=()=>mkdtempSync(path.join(tmpdir(),'lead-snap-'));
const hash='a'.repeat(64);
const acct='1125965718442560';
const payload=(time,id='1')=>({eventId:id,body:{toStage:'tx',UTCDate:new Date(time).toISOString(),lead:{id:hash}}});
const click=(time,id='2')=>({type:'sl',date:new Date(time-5000).toISOString(),campaign:{adSourceId:'3'},adSet:{adSourceId:id},adAccount:{adSourceId:acct}});
const stage=time=>({date:new Date(time).toISOString(),type:'lead-stage',keyword:'Reached',tag:'tx'});
const profile={lead:{id:hash},journey:[stage(at),click(at),click(at+10000,'4'),stage(at+20000)]};
const client={get:async path=>({result:path.startsWith('leads?')?[{id:hash}]:[profile]})};
const metrics=spend=>readings({spend,impressions:'10000',unique_inline_link_clicks:'50'});
test('uses last touch before the stage, including repeated submissions, never a later click',()=>{
 const rows=opportunities(profile,new Set([acct]));
 assert.deepEqual(rows.map(x=>x.adset),['2','4']);
 assert.notEqual(rows[0].key,rows[1].key);
 assert.equal(opportunities(profile,new Set())[0].adset,undefined);
 assert.deepEqual(metrics(100),{spend:100,impressions:10000,unique:50,cpm:10,cpulc:2});
 assert.equal(readings({spend:100,unique_inline_link_clicks:0}).cpulc,null);
});
test('durable retry, idempotent deliveries, campaign and ad set deltas, no personal data',async()=>{
 const dir=root();
 enqueueStage(dir,payload(at),at);
 enqueueStage(dir,payload(at),at);
 let now=at+4000;
 const clock=()=>now;
 await drain(dir,{clock,client,measure:async()=>({})});
 assert.equal(report(dir,now).pending,1);
 now+=11000;
 const measure=async()=>({2:metrics(100),3:metrics(400)});
 await drain(dir,{clock,client,measure});
 enqueueStage(dir,payload(at,'duplicate'),at);
 await drain(dir,{clock,client,measure:async()=>assert.fail('duplicate fetch')});
 assert.equal(report(dir,now).total,1);
 now+=10000;
 enqueueStage(dir,payload(at+20000,'second'),at+20000);
 await drain(dir,{clock,client,measure:async()=>({4:metrics(130),3:metrics(520)})});
 const result=report(dir,now,{level:'campaign'});
 assert.equal(result.records[0].campaign.delta,120);
 assert.equal(result.records[0].adset.delta,null);
 assert.equal(result.bands[0].hits,0);
 assert.equal(result.bands[1].hits,1);
 assert.ok(!JSON.stringify(result).includes(hash));
 await checkpoint(dir,now+100000,async()=>({2:metrics(290),3:metrics(600),4:metrics(135)}));
 assert.equal(report(dir,now+100000).bands[0].n,1);
 await reconcile(dir,now+120000,client);
 assert.equal(report(dir,now+120000).measured,2);
});
test('no fabricated historical measurements or duplicated backfill',async()=>{
 const dir=root();await reconcile(dir,at+30000,client);
 const result=report(dir,at+30000);
 assert.equal(result.total,2);assert.equal(result.measured,0);assert.deepEqual(result.bands,[]);
});
test('one Meta request, validates identity and dates, keeps missing data null',async()=>{
 const data=await capture([{adset:'2',campaign:'3',account:acct}],'2026-12-18',at,async url=>{
   assert.equal(new URL(url).searchParams.get('ids'),'2,3');
   const info=id=>({id,account_id:acct,insights:{data:[{campaign_id:'3',spend:'500',date_start:'2026-12-18',date_stop:'2026-12-18'}]}});
   return {ok:true,json:async()=>({2:info('2'),3:{...info('3'),account_id:'wrong'}})};
 });
 assert.equal(data['2'].cpm,null);assert.equal(data['3'],undefined);
});
test('censor incomplete bands and suppress thin findings, require distinct entities',()=>{
 const a=bucketStats([{id:'1',delta:100,closed:true},{id:'2',delta:199,closed:false},{id:'3',delta:230,closed:true}]);
 assert.deepEqual(a.map(b=>[b.n,b.hits]),[[3,1],[1,0],[1,1]]);
 assert.equal(researchFinding(a,'CA'),null);
 const rows=Array.from({length:120},(_,i)=>({id:String(i),delta:i<90?25:250,closed:true,cpmChange:i<90?0:0.4}));
 assert.match(researchFinding(bucketStats(rows),'CA'),/90\/120/);
 assert.equal(researchFinding(bucketStats(rows.map(r=>({...r,id:'1'}))),'CA'),null);
 assert.match(researchFinding([], 'TX',byCostTrend(rows)),/CPM/);
});
test('late, same-reading and decreasing totals do not create estimates',()=>{
 const events=[0,1,2,3].map(i=>({at:at+i*600000,measured:at+i*600000+(i===1?360000:1000),state:'FL',campaign:'3',adset:'2',metrics:{2:metrics(i===3?10:i*100)}}));
 assert.equal(analyze(events,{},at+2400000).gaps.length,0);
 events[0].measured=events[1].measured;
 assert.equal(analyze(events,{},at+2400000).gaps.length,0);
});
