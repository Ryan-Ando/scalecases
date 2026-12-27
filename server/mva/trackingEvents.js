import { inScope, mixedAccount } from '../campaignScope.js';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createHyrosClient} from './hyrosRead.js';
import {stateFromStage} from './stateTotals.js';
import {isoDatePT} from './time.js';
import {readJson,writeJson} from './store.js';

const accounts = new Set([mixedAccount,'1125965718442560','398928359758242','758516163121709']);
const hash = text => createHash('sha256').update(text).digest('hex');


// A conversion closes the current sequence of touches. Replaying the same
// journey never adds credits. Keep the first observed owner of a stage.
export function conversions(profile) {
  const person = profile.lead?.id;
  if (!person || !Array.isArray(profile.journey)) throw Error('Missing journey');
  let touches=[], owner=null;
  const out=[], clicks=new Set(), stages=new Set();
  const timeline=profile.journey.filter(e=>['sl','lead-stage'].includes(e.type))
    .map(e=>({...e,ms:Date.parse(e.date)})).sort((a,b)=>a.ms-b.ms || Number(a.type!=='sl')-Number(b.type!=='sl'));
  for (const e of timeline) {
    if (!Number.isFinite(e.ms)) throw Error('Missing event time');
    if (e.type==='sl') {
      const ad=e.ad?.adSourceId;
      if (!inScope(e.adAccount?.adSourceId,e.campaign?.name)) { owner=null; continue; }
      if (!accounts.has(String(e.adAccount?.adSourceId))) continue;
      if (typeof ad!=='string' || !/^\d+$/.test(ad)) { owner=null; continue; }
      const key=e.ms+'/'+ad;
      if (clicks.has(key)) continue;
      clicks.add(key);
      touches.push(ad);
      owner=ad;
      continue;
    }
    const state=stateFromStage({stage:e.tag});
    if (!state || e.keyword!=='Reached') continue;
    const key=hash(person+'/'+e.ms+'/'+state);
    if (stages.has(key)) continue;
    stages.add(key);
    out.push({key,date:isoDatePT(new Date(e.ms)),state,owner,touches});
    touches=[];
  }
  return out;
}

export function summarizeEvents(events,start,end,mode) {
  const counts=Object.create(null),daily=Object.create(null),byAd={};
  let stages=0,unmatched=0,credits=0;
  for (const e of Object.values(events)) {
    if(e.date<start || e.date>end) continue;
    stages++;
    const ids=mode==='touches' && e.touches.length ? e.touches : e.owner ? [e.owner] : [];
    if(!ids.length) unmatched++;
    for(const id of ids) {
      counts[id]=(counts[id]||0)+1;
      daily[e.date]=(daily[e.date]||0)+1;
      byAd[id] ||= {};
      byAd[id][e.date]=(byAd[id][e.date]||0)+1;
      credits++;
    }
  }
  return {counts,daily,byAd,stages,unmatched,credits};
}

async function get(client,path) {
  for (let attempt=0;;attempt++) {
    try { return await client.get(path); }
    catch (err) {
      if (attempt>=2 || (err.status && err.status!==429 && err.status<500)) throw err;
      await new Promise(resolve=>setTimeout(resolve,(err.status===429?15000:1500)*(attempt+1)));
    }
  }
}

export async function syncJourneys(client,prior,now,progress=()=>{}) {
  const events={...prior?.events};
  const params=new URLSearchParams({pageSize:'250',updatedToDate:new Date(now).toISOString()});
  if(prior?.at) params.set('updatedFromDate',new Date(prior.at-48*3600000).toISOString());
  const ids=new Set(), pages=new Set();
  for (;;) {
    const page=await get(client,'leads?'+params);
    if(!Array.isArray(page.result)) throw Error('Missing lead page');
    for(const item of page.result) {
      if(!item.id) throw Error('Missing lead ID');
      ids.add(String(item.id));
    }
    if(!page.nextPageId) break;
    if(pages.has(page.nextPageId)) throw Error('Repeated page');
    pages.add(page.nextPageId);
    params.set('pageId',page.nextPageId);
  }
  if (!prior && !ids.size) throw Error('Empty initial list');
  const queue=[...ids], seen=new Set();
  let done=0;
  progress(done,queue.length);
  async function batch(part) {
    const query=new URLSearchParams({ids:part.map(id=>JSON.stringify(id)).join(','),fields:'journey,linkedLeads'});
    const result=await get(client,'leads/journey?'+query);
    if(!Array.isArray(result.result)) throw Error('Missing journeys');
    for(const profile of result.result) {
      seen.add(String(profile.lead.id));
      for(const link of profile.linkedLeads||[]) seen.add(String(link.id));
      for(const event of conversions(profile)) {
        if(!events[event.key]?.owner) events[event.key]=event;
      }
    }
  }
  let failed;
  async function worker() {
    while(queue.length && !failed) {
      const part=queue.splice(0,50);
      try {
        await batch(part);
        done+=part.length;
        progress(done,ids.size);
      } catch(e) {failed=e;}
    }
  }
  await Promise.all([worker(),worker(),worker()]);
  if(failed) throw failed;
  const missed=[...ids].filter(id=>!seen.has(id));
  if(missed.length>100) throw Error('Journey coverage incomplete');
  for(const id of missed) if(!seen.has(id)) await batch([id]);
  if(missed.some(id=>!seen.has(id))) throw Error('Journey coverage incomplete');
  if(!prior && !Object.keys(events).length) throw Error('Empty stage history');
  return {events,at:now};
}

let job, snapshot, failureAt=0, progress;
export function trackingReport(root,start,end,mode) {
  const file=path.join(root,'tracking-events.json');
  snapshot ||= readJson(file,null);
  const now=Date.now();
  if(!job && now-failureAt>60000 && (!snapshot || now-snapshot.at>10*60000)) {
    progress=null;
    const client=createHyrosClient({callCap:3000,fetch:(url,options)=>fetch(url,{...options,signal:AbortSignal.timeout(30000)})});
    job=syncJourneys(client,snapshot,now,(done,total)=>{progress={done,total};})
      .then(next=>{
        writeJson(file,next);
        snapshot=next;
        failureAt=0;
        console.log('[tracking] synced',Object.keys(next.events).length,'stages in',client.calls(),'calls');
      }).catch(e=>{
        failureAt=Date.now();
        console.warn('[tracking] sync failed',e.status || e.name,client.calls(),progress,e.name==='Error'?e.message.slice(0,60):'');
      }).finally(()=>{job=null;});
  }
  if(!snapshot && !job) throw Error('Sync unavailable');
  const state={start,end,mode,loading:!!job,progress,stale:!!failureAt};
  return snapshot ? {...state,at:snapshot.at,...summarizeEvents(snapshot.events,start,end,mode)} : state;
}
