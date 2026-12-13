import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeAdStructure,hasRankingData,identify,rankCreatives,replayPotential} from './creativePotential.js';

const stem='0511-FB SC 3 ';
const name=variant=>stem+variant+'-1-img';
let id=0;
const ad=(v,st,spend,results)=>({id:String(++id),name:name(v),campaignName:st,spend,results});
const common={states:['CA','WA','TX','FL'],stateOf:a=>a.campaignName};
const rank=(ads,extra={})=>rankCreatives({...common,ads,...extra});
const neck=ad('Neck','CA',1200,9),back=ad('Back','TX',32,0);
test('injury siblings keep concept numbers and ignore launch suffixes',()=>{
 for(const v of ['PR','Neck','Back','Whiplash','Missed Work']) {
  assert.equal(identify(name(v)+' - lss ca - 2/2 - Copy').family,'0511 fb sc 3 1');
 }
 assert.notEqual(identify(name('Back')).family,identify('0511-FB SC 4 Back-1-img').family);
 assert.notEqual(identify('0511-FB SC 3 Backpack-1-img').family,identify(name('Back')).family);
});
test('a winning cousin boosts a light test without pooling results',()=>{
 const alone=rank([back]).get(back.name);
 const r=rank([neck,back,neck]).get(back.name);
 assert.ok(r.score>alone.score);
 assert.equal(r.total.spend,32);assert.equal(r.total.leads,0);
 assert.equal(r.matches[0].c.total.leads,9);
 assert.equal(r.suggested,'CA');assert.ok(r.tags.includes('Hidden gems'));
 assert.ok(r.tags.includes('Underfunded tests'));
 assert.ok(!r.available.includes('TX'));
});
test('two funded misses matter more than one and tiny tests do not count as misses',()=>{
 const failed=ad('Back','TX',490,0),second=ad('Back','FL',170,0);
 const result=a=>rank([neck,...a]).get(back.name);
 assert.ok(result([failed,second]).score<result([failed]).score);
 assert.ok(result([failed]).score<result([back]).score);
 assert.equal(result([back]).failures,0);
 assert.equal(result([failed,second]).failures,2);
 assert.ok(!result([failed,second]).tags.includes('Hidden gems'));
});
test('a copied version cannot act as a winning cousin or unused destination',()=>{
 const copy={...neck,name:back.name+' - Copy'};
 const r=rank([copy,back]).get(back.name);
 assert.equal(r.matches.length,0);assert.equal(r.tests,2);assert.equal(r.total.spend,32);
 assert.ok(!r.available.includes('CA'));assert.ok(r.tags.includes('Proven elsewhere'));
});
test('normalized goals and evidence in destination affect ranking',()=>{
 const other=ad('Neck','FL',1200,3);
 assert.ok(rank([neck,other,back],{target:'CA'}).get(back.name).score>rank([neck,other,back],{target:'FL'}).get(back.name).score);
 assert.ok(rank([ad('Neck','CA',500,2)]).get(neck.name).score>rank([ad('Neck','FL',500,2)]).get(neck.name).score);
});
test('replay scores only older daily observations and excludes prior states',()=>{
 const fresh=ad('Back','CA',0,0),ads=[neck,back,fresh];
 const daily=ads.map((r,i)=>({ad_id:r.id,date_start:i===2?'2026-12-01':'2026-11-01',spend:i===2?300:r.spend,results:i===2?3:r.results}));
 const replay=()=>replayPotential({...common,ads,daily,now:Date.parse('2026-12-12')});
 const first=replay();
 assert.equal(first.bins.reduce((s,b)=>s+b.n,0),1);
 assert.equal(first.transfers[0].pair,'neck to back');
 daily[2].results=0;
 assert.deepEqual(first.bins.map(b=>b.n),replay().bins.map(b=>b.n));
 assert.equal(replay().transfers[0].wins,0);
 daily[2].ad_id=back.id;
 assert.equal(replay().bins.reduce((s,b)=>s+b.n,0),0);
});

test('No Police Report is a shared hook, not the injury',()=>{
 const a=identify('0616-No Police Report PR-Crash-1-C');
 const b=identify('0616-No Police Report Back-Crash-1-C - lss ca');
 assert.equal(a.family,b.family);
 assert.equal(a.variant,'pr');
 assert.equal(b.variant,'back');
});
test('an active copy prevents a stale winner from being recommended for a revisit',()=>{
 const old={...neck,status:'PAUSED',updatedTime:'2025-01-01'};
 const copy={...old,id:'newest',status:'ACTIVE',name:old.name+' - Copy'};
 assert.ok(rank([old]).get(old.name).tags.includes('Worth revisiting'));
 assert.ok(!rank([old,copy]).get(old.name).tags.includes('Worth revisiting'));
});

test('metadata sync keeps spend and results by ID even across renames',()=>{
 const metadata=[{id:neck.id,name:neck.name,status:'PAUSED'}, {id:back.id,name:back.name}, {id:'new',name:neck.name}];
 assert.equal(hasRankingData(metadata),false);
 const merged=mergeAdStructure([neck,back],metadata);
 assert.equal(hasRankingData(merged),true);
 assert.equal(merged[0].status,'PAUSED');
 assert.equal(merged[0].spend,1200);
 assert.equal(merged[1].results,0);
 assert.equal(merged[2].spend,undefined);
 assert.ok(rank(merged).get(back.name).score>50);
 assert.equal(mergeAdStructure([neck],[{id:neck.id,name:'renamed'}])[0].results,9);
});
