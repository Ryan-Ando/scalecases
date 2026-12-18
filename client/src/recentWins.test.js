import test from 'node:test';
import assert from 'node:assert/strict';
import {recentWins} from './recentWins.js';

const a={id:'1',name:'Old',state:'FL',createdTime:'2024-01-01'};
const day=(date,spend,ad_id='1')=>({date_start:'2026-12-'+date,ad_id,spend});
const input={ads:[a],end:'2026-12-21',stateOf:a=>a.state,daily:[day('01',1000),day('09',200),day('10',100)],byAd:{1:{'2026-12-01':10,'2026-12-11':2}}};
test('relaunch after seven quiet days counts only spend and submissions since restarting',()=>{
 const [win]=recentWins(input).get('Old');
 assert.equal(win.cpl,150);
 assert.equal(win.first,'2026-12-09');
 assert.equal(recentWins({...input,min:3}).size,0);
 assert.equal(recentWins({...input,daily:[...input.daily,day('12',.01)]}).size,0);
 assert.equal(recentWins({...input,daily:[day('02',10),...input.daily]}).size,0);
});
test('ongoing older test, same-name copy and merged rows cannot pool their results',()=>{
 const copy={...a,id:'2',state:'TX'};
 const data={...input,ads:[a,copy],canonical:{Old:'Merged'},daily:[day('07',20),day('08',10),day('08',800,'2')]};
 assert.equal(recentWins(data).size,0);
 const wins=recentWins({...data,byAd:{...data.byAd,2:{'2026-12-09':2}}});
 assert.deepEqual(wins.get('Merged').map(w=>w.state),['TX']);
 assert.equal(wins.get('Merged')[0].goal,400);
});
