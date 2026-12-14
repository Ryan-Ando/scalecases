import test from 'node:test';
import assert from 'node:assert/strict';
import {joinTracking,pacificDay} from './trackingLeads.js';
test('Hyros counts never overwrite Meta and are joined by exact ID before grouping',()=>{
 const a={id:'120252523787950070',name:'Copy',results:55,spend:80};
 const {matched}=joinTracking([a,a,{...a,id:'120252523787950071'}],{[a.id]:4});
 assert.deepEqual(matched.map(r=>r.results),[4,0]);
 assert.equal(a.results,55);
 assert.equal(matched[0].cost_per_result,20);
 assert.equal(pacificDay(Date.parse('2026-12-14T07:12Z')),'2026-12-13');
});