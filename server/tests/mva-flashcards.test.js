import test from 'node:test';
import assert from 'node:assert/strict';
import {deck,preference,installCards} from '../mva/flashcards.js';
import {mkdtempSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {writeJson} from '../mva/store.js';

const now=new Date('2026-12-16T20:00Z');
const w={spend:420,hyrosLeads:1,cpl:420};
const rows=Array.from({length:14},(_,i)=>({id:String(i),state:'CA',goal:300,action:'Watch',rule:'recover-5d',
  hyrosStatus:'ready',windows:{d5:w,d3:w}}));
const doc={adsets:rows,generatedAt:now.toISOString()};
test('two full days offer seven decisions and three research prompts without recycling examples',()=>{
 const answers=[];
 for(let day=0;day<2;day++){
   const at=new Date(+now+day*86400000);
   const get=()=>deck({...doc,generatedAt:at.toISOString()},answers,[],at);
   for(let n=0;n<5;n++){
     const d=get();
     assert.equal(d.completed,n);
     answers.push({...d.card,choice:'Kill',at:+at,day:d.day});
   }
   assert.equal(get().card,undefined);
 }
 assert.equal(answers.filter(a=>a.finding).length,3);
 assert.equal(new Set(answers.map(a=>a.set)).size,10);
 const row=rows.find(r=>!answers.some(a=>a.set===r.id));
 assert.equal(preference(row,answers.slice(0,2)),null);
 assert.equal(preference(row,answers).choice,'Kill');
 assert.equal(preference({...row,state:'FL'},answers),null);
 assert.equal(preference({...row,rule:'hard-cap'},answers),null);
 assert.equal(preference(row,answers.map(a=>({...a,choice:'Skip'}))),null);
});
test('skip has no vote, pending and hard cap are not examples, stale answers cannot be replayed',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'mva-deck-'));
 writeJson(path.join(dir,'dashboard.json'),{...doc,adsets:[...rows.slice(0,2),{...rows[2],hyrosStatus:'pending'},{...rows[3],rule:'hard-cap'}]});
 let handler,reply;
 const router={get:(_,fn)=>handler=fn,post:(_,fn)=>handler=fn};
 installCards(router,()=>dir,()=>+now);
 const send=body=>handler({method:body?'POST':'GET',body},{set(){},json:v=>reply=v,status:code=>({json:()=>reply=code})});
 send();
 const id=reply.card.id;
 send({id,choice:'Skip'});
 assert.equal(reply.total,0);
 const next=reply.card.id;
 send({id,choice:'Kill'});
 assert.equal(reply,409);
 send({id:next,choice:'Watch',note:'More time'});
 assert.equal(reply.total,1);
 assert.equal(reply.card,undefined);
 assert.equal(JSON.parse(readFileSync(path.join(dir,'flashcards.json')))[1].note,'More time');
});
