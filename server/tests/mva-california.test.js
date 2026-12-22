import test from 'node:test';
import assert from 'node:assert/strict';
import {summary} from '../mva/california.js';
const at='2026-12-21T22:00:00.000Z';
const doc={generatedAt:at,windows:{d5:{start:'2026-12-17'}},adsets:[{campaignId:'c',state:'CA',cbo:true,goal:300,windows:{d5:{spend:200,hyrosLeads:1}}}],stateTotals:{complete:true,campaigns:{c:{id:'c',name:'CA',state:'CA',d5:{spend:600,hyrosLeads:1},d30:{cpl:500}}}}};
test('separates missing IDs from true zeros and keeps first readings after creation only',()=>{
 const a={id:'a',campaign:'c',created:at,spend:200,leads:1,at,reactions:1,cbo:true,post:'p'};
 const history={a,b:{...a,id:'b',leads:null},d:{...a,id:'d',leads:0,post:'x'},old:{...a,id:'old',campaign:'other',created:'2026-12-01',cbo:false}};
 const result=summary(doc,history,[{state:'CA',at:Date.parse(at),measured:Date.parse(at)+1000,adset:'a',anchor:'2026-12-18',metrics:{a:{spend:100}}}]);
 const c=result.rows[0];
 assert.equal(c.spend-c.visible,400);
 assert.equal(c.detail.unknown,200);
 assert.equal(c.detail.zeroSpend,200);
 assert.equal(c.detail.median,100);
 assert.equal(result.moved,1);
 assert.equal(result.atGoal,1);
 assert.equal(summary(doc,{a}).rows[0].detail,null);
});
