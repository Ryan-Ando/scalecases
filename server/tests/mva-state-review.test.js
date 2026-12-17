import test from 'node:test';
import assert from 'node:assert/strict';
import { stateReviews, adjustForState, recoveryKey } from '../mva/stateReview.js';
import { evaluate } from '../mva/actions.js';
import { advanceStudy, summarize } from '../mva/recoveryStudy.js';
import { allWindows, isoDatePT } from '../mva/time.js';

const w = (spend,hyrosLeads) => ({spend,hyrosLeads,cpl:hyrosLeads ? spend/hyrosLeads : null});
const summary = (cpl,complete=true,n=10) => stateReviews({complete:true,states:[
  {state:'CA',d5:w(cpl*n,n)}, {state:'FL',d5:w(600,5)}
]}, {complete}, {CA:300,FL:150}).CA;
const high = summary(375);
function decide(review, amount=260, extra={}, shared, sample) {
  const inputs = {d3:w(amount,0),d5:w(amount,0),hour:15,...extra};
  const base = evaluate(inputs,'CA',{goals:{CA:300}});
  const key = recoveryKey(base,inputs,review);
  return adjustForState(base,inputs,review,shared,!!shared,{[key]:sample});
}

test('state thresholds require complete data and sufficient leads', () => {
  assert.equal(summary(329.99).tier,'standard');
  assert.equal(summary(330).tier,'elevated');
  assert.equal(summary(374.99).tier,'elevated');
  assert.equal(high.tier,'high');
  for (const review of [undefined,summary(375,false),summary(375,true,4),summary(375,true,0)])
    assert.equal(decide(review).action,'Watch');
});

test('state gap controls earlier cuts without applying an entire account goal', () => {
  assert.equal(decide(summary(330),269).action,'Watch');
  assert.equal(decide(summary(330),270).action,'Kill');
  assert.equal(decide(high,239).action,'Watch');
  const decision = decide(high,240);
  assert.equal(decision.action,'Cut 20%');
  assert.notEqual(decision.recoveryKey,decide(high,300).recoveryKey);
  assert.equal(decision.baseAction,'Watch');
  assert.equal(decision.stateAdjusted,true);
  assert.match(decision.reason,/25.0%/);
  assert.equal(decide(high,301).action,'Kill');
  assert.equal(decide(high,260,{ageDays:8,d30:w(800,3)}).action,'Watch');
  assert.equal(decide(high,260,{hour:10,complete:w(150,0)}).action,'Watch');
  assert.equal(decide(high,260,{d5:w(290,1),d3:w(290,1)}).action,'Keep');
  assert.equal(decide(high,260,{},{d5:w(900,3)}).action,'Watch');
  assert.equal(decide(high,260,{},{d5:w(1050,3)}).action,'Cut 20%');
  assert.equal(decide(high,260,{d5:w(330,1),d3:w(330,1)}).action,'Cut 20%');
  assert.equal(decide(summary(330),270,{d5:w(330,1),d3:w(330,1)}).action,'Watch');
});

const start = Date.parse('2026-12-11T23:00:00Z');
const h = 3600000;
const episode = (id,outcome='No detected edit') => ({id,at:start,key:'CA/300/high/zero/5D+1',outcome});
test('only sufficient independent low-recovery evidence unlocks an early Kill', () => {
  const observations = Array.from({length:30},(_,i)=>episode(i));
  const evidence = rows => Object.values(summarize(rows,start+h).evidence)[0];
  const sample = evidence(observations);
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1)},null,sample).rule,'state-low-recovery');
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1),hour:9,complete:w(500,0)},null,sample).action,'Cut 20%');
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1),ageDays:9,d30:w(900,4)},null,sample).action,'Watch');
  assert.equal(evidence([...observations,...observations]).n,30);
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1)},null,evidence(observations.slice(1))).action,'Cut 20%');
  const stopped = Array.from({length:10},(_,i)=>episode(50+i,'paused'));
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1)},null,evidence([...observations,...stopped])).action,'Cut 20%');
  assert.equal(decide(high,400,{d3:w(400,1),d5:w(400,1)},null,evidence(observations.map(e=>({...e,recovered:true})))).action,'Cut 20%');
  assert.deepEqual(summarize(observations,start+91*24*h).evidence,{});
});

function step(prev,hours,options={}) {
  const now = new Date(start+hours*h);
  const row = {id:'a',state:'CA',goal:300,hyrosStatus:'ready',action:'Watch',campaignId:'c',
    dailyBudget:options.budget ?? 100,windows:{d5:w(250,options.count ?? 1)},recoveryKey:'k'};
  const dashboard = {adsets:options.missing?[]:[row],windows:allWindows(now),
    hyros:{complete:!options.partial},stateTotals:{complete:true}};
  const meta = {adsets:[{id:'a',metrics:{today:w(options.today ?? 100,0),yesterday:w(150,0)}}]};
  const leads = options.leadAt == null ? [] : [{
    id:'private',creationDate:'2026-11-01',clicks:[{trackedUrl:'/next-steps',adsetId:'a',
      at:start+options.leadAt*h,date:isoDatePT(new Date(start+options.leadAt*h))}]}];
  return advanceStudy(prev,{dashboard,meta,leads,now,changes:options.changes});
}

test('measures conversion time, observed spend to first check, and next-day recovery across midnight', () => {
  const initial = step(null,0,{count:0});
  const two = step(initial,2,{today:130,leadAt:1});
  const next = step(two,24,{leadAt:1});
  assert.equal(next.episodes.length,1);
  const e = next.episodes[0];
  assert.equal(e.firstSpend,30);
  assert.equal(e.spend,150);
  assert.equal(e.recovered,true);
  assert.equal(e.outcome,'No detected edit');
  assert.equal(step(next,72).episodes[0].sustained,true);
  assert.equal(JSON.stringify(next).includes('private'),false);
  assert.equal(step(initial,24,{leadAt:-1}).episodes[0].recovered,false);
  assert.equal(step(initial,26,{leadAt:25}).episodes[0].arrived,false);
  assert.equal(step(initial,24,{leadAt:1,count:0}).episodes[0].recovered,false);
});

test('edited, paused and unobservable episodes are not unchanged controls', () => {
  const initial = step(null,0);
  assert.equal(step(initial,24,{budget:80}).episodes[0].outcome,'Budget cut');
  assert.equal(step(initial,24,{partial:true}).episodes[0].outcome,'incomplete');
  assert.equal(step(initial,24,{missing:true}).episodes[0].outcome,'unavailable');
  assert.equal(step(initial,24,{missing:true,changes:[{level:'campaign',id:'c',kind:'campaign_paused'}]}).episodes[0].outcome,'paused');
  assert.equal(step(initial,24,{changes:[{level:'adset',id:'a',kind:'budget_raised'}]}).episodes[0].outcome,'Budget increase');
});
