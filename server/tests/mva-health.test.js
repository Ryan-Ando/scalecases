import {test} from 'node:test';
import assert from 'node:assert/strict';
import {guidance,health,replay,compareCreatives} from '../mva/health.js';
import {research} from '../mva/dailyResearch.js';
import {summarize} from '../mva/recoveryStudy.js';
import {insightMetrics} from '../mva/metaRead.js';

const now=new Date('2026-12-12T21:00:00Z');
const w=(spend,hyrosLeads)=>({spend,hyrosLeads,clicks:250,impressions:2000,landing:100});
const row=(id='A',m=w(550,1))=>({id,state:'CA',goal:300,windows:{d5:m,d3:m},todaySpend:300,
  action:'Watch',hyrosStatus:'ready',campaignId:'c',cbo:true,dailyBudget:500,ads:[],prior3:w(600,2)});
const make=(rows)=>({adsets:rows,stateReviews:{CA:{state:'CA',spend:2000,leads:3,goal:300}},
  stateTotals:{campaigns:{c:{id:'c',state:'CA',name:'Campaign',d5:w(2000,3),d3:w(1200,2)}}}});
test('allowance uses actual same day rate and preserves the proven hold',()=>{
  const old={day:'2026-12-12',spend:200,at:'2026-12-12T19:00:00Z'};
  const g=guidance(row(),old,now,2);
  assert.deepEqual([g.left,g.minutes,g.forecast,g.advice,g.warning],[50,60,100,'Restrict',true]);
  assert.equal(guidance({...row(),rule:'5'},old,now,2).advice,'Watch');
  assert.equal(guidance({...row(),proven:true},old,now,2).advice,'Protect');
  assert.equal(guidance(row('a',w(950,2)),old,now,2).needed,2);
  assert.equal(guidance(row(),{...old,day:'2026-12-11'},now,2).recent,false);
  assert.equal(guidance({...row(),hyrosStatus:'partial'},old,now,2),null);
});
test('separate historical overage from the active mix and count the shared budget once',()=>{
  const h=health(make([row(),row('B')]),null,now);
  assert.equal(h.hours,2);
  assert.equal(h.states[0].campaigns.length,1);
  assert.equal(h.states[0].campaigns[0].call,'Review one 20% cut');
  assert.equal(health(make([row('a',w(100,2))]),null,now).states[0].campaigns[0].call,'Protect active mix');
  assert.equal(health(make([row()]),null,new Date('2026-12-13T07:00Z')).hours,8);
});
test('replay keeps missing and repeated observations out of observed rate',()=>{
  const c={entityId:'1',state:'CA',predictedAt:'2026-12-10T21:00Z',action:'Watch',
    inputs:{goal:300,spend5d:550,leads5d:1,spend3d:500,leads3d:1},outcomes:{d1:{at:'2026-12-11T22:00Z',cpl5d:250}}};
  assert.deepEqual(Object.values(replay([c,c,{...c,entityId:'2',outcomes:{}}],now)),[{total:2,n:1,hit:1}]);
});
test('research isolates budget changes and replaces intraday notes',()=>{
  const d=make([row(),row('B')]);
  d.health=health(d,null,now);
  const run=(h,days)=>research(h,d,[],new Date(+now+86400000*days));
  const start=run(null,0);
  for (const r of d.adsets) r.dailyBudget=550;
  const edit=run(start.history,0);
  assert.equal(edit.report.pending,1);
  assert.equal(edit.history.daily.length,1);
  assert.equal(Object.values(run(edit.history,4).report.groups)[0].bl,4);
  d.adsets.pop();
  assert.equal(run(edit.history,1).report.excluded,1);
});
test('landing page data stays unknown when absent and copy matches keep IDs separate',()=>{
  assert.equal(insightMetrics({}).landing,null);
  assert.equal(insightMetrics({actions:[{action_type:'landing_page_view',value:'42'}]}).landing,42);
  const ads=['example','example - Copy'].map((name,id)=>({name,id,windows:{d5:w(100,1)}}));
  assert.deepEqual(compareCreatives([{...row(),ads}])[0].items.map(a=>a.id),[0,1]);
});
test('incremental CPL includes spend without conversion and excludes paused sets',()=>{
  const e={at:+now,outcome:'No detected edit',state:'CA',goal:300,action:'Watch',proven:false,spend:200,followLeads:0};
  const g=Object.values(summarize([e,{...e,followLeads:1},{...e,outcome:'paused'}],+now).economics)[0];
  assert.equal(g.spend,400);
  assert.equal(g.leads,1);
});

test('a transfer cannot exceed either campaign step or use a closed budget',()=>{
  const good={...row('B',w(300,4)),campaignId:'b',action:'Scale hard',dailyBudget:200};
  const d=make([row(),good]);
  d.stateTotals.campaigns.b={id:'b',name:'Winner',state:'CA',d5:w(300,4),d3:w(250,3)};
  assert.equal(health(d,null,now).states[0].transfer.amount,20);
  good.budgetWindow='closed';
  assert.equal(health(d,null,now).states[0].transfer,null);
});
