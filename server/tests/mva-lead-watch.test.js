import test from 'node:test';
import assert from 'node:assert/strict';
import {leadWatch,watchDecision} from '../mva/leadWatch.js';
import {triggers} from '../mva/cap.js';
const counts={today:0,twoDays:0,d3:0,complete:0,d5:1,d14:1,d30:2};
const metrics={today:{spend:80},yesterday:{spend:90},d3:{spend:250},complete:{spend:220},d5:{spend:400}};
const check=(c={},goal=300)=>leadWatch({...counts,...c},metrics,'2026-12-17',goal);
test('lead on the oldest day includes four subsequent dates, while a lead one day later includes three',()=>{
  assert.deepEqual(check(),{last:'2026-12-13',earliest:'2026-12-13',days:4,spend:300,flag:true});
  assert.equal(check({},300.01).flag,false);
  const next=check({complete:1});
  assert.equal(next.last,'2026-12-14');
  assert.equal(next.spend,250);
  assert.equal(next.flag,false);
  assert.equal(check({complete:1,d3:1},150).spend,170);
  assert.equal(check({complete:0,d3:1,twoDays:1,today:1}).spend,0);
});
test('no inferred zeroes, contradictions or guesses about exact dates',()=>{
  assert.equal(check({d5:0,d14:0,d30:0}),null);
  assert.equal(check({today:1}),null);
  const lower=check({complete:1,d3:1,twoDays:undefined});
  assert.equal(lower.spend,80);
  assert.notEqual(lower.earliest,lower.last);
  assert.equal(leadWatch(null,metrics,'2026-12-17',150),null);
});
test('watch never creates a kill, overrides a hard limit or changes the auto-pause eligibility',()=>{
  for(const action of ['Keep','Watch','Scale','Scale hard','Kill','Cut 20%']){
    const base={action,goal:300,rule:'1',reason:'test'};
    assert.equal(watchDecision(base,check()).action,['Kill','Cut 20%'].includes(action)?action:'Watch');
    assert.equal(watchDecision(base,check({},400)),base);
  }
  const windows={d3:{spend:250,hyrosLeads:0},d5:{spend:400,hyrosLeads:1}};
  assert.equal(check().flag,true);
  assert.deepEqual(triggers(windows,'CA'),[]);
});
