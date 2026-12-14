import test from 'node:test';
import assert from 'node:assert/strict';
import {conversions,summarizeEvents,syncJourneys} from '../mva/trackingEvents.js';
const click=(ad,date)=>({type:'sl',date,adAccount:{adSourceId:'758516163121709'},ad:{adSourceId:ad}});
const stage=date=>({type:'lead-stage',date,keyword:'Reached',tag:'tx'});
const profile={lead:{id:'one'},journey:[
 click('99','2026-12-14T07:30Z'),stage('2026-12-14T07:10Z'),click('2','2026-12-14T07:05Z'),
 click('1','2026-12-14T07:04Z'),click('1','2026-12-14T07:03Z'),stage('2026-12-14T07:10Z'),
 stage('2026-12-14T08:15Z'),stage('2026-12-14T08:16Z')]};
test('touches repeat, close on conversion and ignore later reattribution',()=>{
 const events=conversions(profile);
 assert.equal(events.length,3);
 const get=(date,mode)=>summarizeEvents(events,date,date,mode);
 assert.deepEqual({...get('2026-12-13','touches').counts},{1:2,2:1});
 assert.deepEqual({...get('2026-12-13','submission').counts},{2:1});
 assert.deepEqual({...get('2026-12-14','submission').counts},{99:2});
 assert.equal(conversions({lead:{id:1},journey:profile.journey.filter(e=>e.type==='sl')}).length,0);
});
test('overlap and reordered journeys preserve credits, no personal payload in storage',async()=>{
 const client={get:async p=>({result:p.startsWith('leads?')?[{id:'one'}]:[profile]})};
 const first=await syncJourneys(client,null,Date.now());
 const next=await syncJourneys(client,first,Date.now());
 assert.deepEqual(first.events,next.events);
 assert.equal(JSON.stringify(next).includes('one'),false);
 await assert.rejects(syncJourneys({get:async p=>({result:p.startsWith('leads?')?[{id:1}]:[]})},first,Date.now()));
});