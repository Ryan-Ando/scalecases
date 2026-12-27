import { inScope } from '../campaignScope.js';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readJson,writeJson,mvaRoot} from './store.js';
import {loadConfig} from './config.js';
import {isoDatePT,addDays} from './time.js';
import {stateFromStage} from './stateTotals.js';
import {createHyrosClient} from './hyrosRead.js';
import {readToken} from './metaRead.js';
import {analyze,bucketStats,byCostTrend} from './leadResearch.js';

const sha=s=>createHash('sha256').update(s).digest('hex');
const file=(root,name)=>path.join(root,'lead-snapshots',name+'.json');
const read=(root,name,fallback={})=>readJson(file(root,name),fallback);
const save=(root,name,value)=>writeJson(file(root,name),value);
const year=ms=>isoDatePT(new Date(ms)).slice(0,4);
const day=86400000;
const account=id=>String(id||'').replace(/^act_/,'');
const isId=id=>typeof id==='string' && /^\d+$/.test(id);
const cents=x=>Math.round(x*100)/100;
const hyros=()=>createHyrosClient({callCap:22,fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(15000)})});

export function anchorFor(root,now){
  const saved=read(root,'anchor');
  const end=isoDatePT(now);
  if(saved.start && saved.start<=end && saved.start>=addDays(end,-365))return saved.start;
  save(root,'anchor',{start:end});
  return end;
}

export function enqueueStage(root,event,now=Date.now()){
  const body=event.body||{};
  const state=stateFromStage({stage:body.toStage});
  const key=sha(event.eventId);
  const queue=read(root,'queue');
  if(queue[key])return;
  const id=body.lead?.id;
  const utc=String(body.UTCDate||'').replace(' ','T');
  const at=Date.parse(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(utc)?utc+'Z':utc)||Date.parse(event.timestamp)||Date.parse(body.date)||now;
  if(!state || typeof id!=='string' || !/^[a-f0-9]{64}$/i.test(id)){
    const counts=read(root,'skipped');
    const why=!state?'nonState':'invalidLeadRef';
    counts[why]=(counts[why]||0)+1;
    save(root,'skipped',counts);
    return;
  }
  // Opaque Hyros reference retained only while the delivery awaits attribution.
  queue[key]={id,state,at,received:now,due:now+2500,tries:0};
  save(root,'queue',queue);
  if(root===mvaRoot())wake();
}

export function opportunities(profile,allowed){
  const out=[];
  let owner=null;
  const timeline=(profile.journey||[]).filter(e=>['sl','lead-stage'].includes(e.type))
    .sort((a,b)=>Date.parse(a.date)-Date.parse(b.date)||Number(a.type!=='sl')-Number(b.type!=='sl'));
  for(const e of timeline){
    const at=Date.parse(e.date);
    if(!Number.isFinite(at))continue;
    if(e.type==='sl'){
      const acct=e.adAccount?.adSourceId;
      const adset=e.adSet?.adSourceId,campaign=e.campaign?.adSourceId,ad=e.ad?.adSourceId;
      owner=allowed.has(account(acct)) && inScope(acct,e.campaign?.name) && isId(adset) && isId(campaign) ?
        {account:account(acct),adset,campaign,ad:isId(ad)?ad:null,name:e.adSet.name,campaignName:e.campaign.name}:null;
      continue;
    }
    const state=stateFromStage({stage:e.tag});
    if(!state||e.keyword!=='Reached'||!profile.lead?.id)continue;
    const key=sha(profile.lead.id+'/'+at+'/'+state);
    out.push({key,at,state,...owner});
  }
  return out;
}

export function readings(raw){
  if(raw?.spend==null || raw.spend==='' || !(Number(raw.spend)>=0) || !Number.isFinite(Number(raw.spend)))return null;
  const spend=Number(raw.spend);
  const count=v=>v!=null&&Number.isSafeInteger(+v)&&+v>=0?+v:null;
  const impressions=count(raw.impressions),unique=count(raw.unique_inline_link_clicks);
  return {spend,impressions,unique,cpm:impressions?cents(spend*1000/impressions):null,cpulc:unique?cents(spend/unique):null};
}

export async function capture(rows,start,now,request=fetch){
  const ids=[...new Set(rows.flatMap(e=>[e.adset,e.campaign]))];
  const until=isoDatePT(new Date(now));
  const q=new URLSearchParams({ids:ids.join(','),fields:'id,account_id,insights.time_range('+
    JSON.stringify({since:start,until})+'){spend,impressions,unique_inline_link_clicks,campaign_id}'});
  const r=await request('https://graph.facebook.com/v19.0/?'+q,{
    headers:{Authorization:'Bearer '+readToken()},signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error('Meta HTTP '+r.status);
  const data=await r.json(),out={};
  for(const row of rows){
    for(const id of [row.adset,row.campaign]){
      const item=data[id],v=item?.insights?.data?.[0];
      if(item?.id!==id||item.account_id!==row.account||v?.campaign_id!==row.campaign||
         v.date_start!==start||v.date_stop!==until) continue;
      const m=readings(v);
      if(m)out[id]=m;
    }
  }
  return out;
}

function storeEvent(root,e){
  const name='events-'+year(e.at);
  const events=read(root,name);
  const old=events[e.key];
  if(old?.metrics || (old?.adset&&!e.metrics)) return;
  events[e.key]=e;
  save(root,name,events);
}

async function journeys(client,ids){
  const q=new URLSearchParams({ids:[...new Set(ids)].map(id=>JSON.stringify(id)).join(','),fields:'journey,linkedLeads'});
  const res=await client.get('leads/journey?'+q);
  if(!Array.isArray(res.result))throw Error('Missing journey');
  return res.result;
}

export async function drain(root,{client=hyros(),clock=Date.now,measure=capture}={}){
  const now=clock(),start=anchorFor(root,new Date(now));
  const work=Object.entries(read(root,'queue')).filter(([,e])=>e.due<=now).slice(0,10);
  if(!work.length)return;
  const allowed=new Set(loadConfig({dir:root}).metaAccounts.map(account));
  const ready=new Map(),done=new Set();
  let failure='journey';
  try{
    const profiles=await journeys(client,work.map(([,e])=>e.id));
    for(const [key,job] of work){
      const profile=profiles.find(p=>p.lead?.id===job.id||p.linkedLeads?.some(l=>l.id===job.id));
      if(!profile)continue;
      const stage=opportunities(profile,allowed).filter(e=>e.state===job.state&&Math.abs(e.at-job.at)<300000)
        .sort((a,b)=>Math.abs(a.at-job.at)-Math.abs(b.at-job.at))[0];
      if(!stage?.adset)continue;
      if(read(root,'events-'+year(stage.at))[stage.key]?.metrics){done.add(key);continue;}
      ready.set(key,{...stage,source:'webhook',received:job.received,anchor:start});
    }
    failure=ready.size?'metrics':'attribution';
    if(ready.size){
      const data=await measure([...ready.values()],start,clock());
      const measured=clock();
      for(const [key,e] of ready){
        if(!data[e.adset]||!data[e.campaign])continue;
        storeEvent(root,{...e,measured,metrics:{[e.adset]:data[e.adset],[e.campaign]:data[e.campaign]}});
        done.add(key);
      }
    }
  }catch(err){failure=err.status===429||err.message==='Meta HTTP 429'?'throttled':failure;}
  // Re-read after network awaits so incoming deliveries are never overwritten.
  const queue=read(root,'queue');
  for(const [key,item] of work){
    if(done.has(key)){delete queue[key];continue;}
    item.tries++;
    if(item.tries>=6){
      if(ready.has(key))storeEvent(root,ready.get(key));
      const missed=read(root,'missed');
      missed[key]={at:item.at,state:item.state,reason:failure};
      save(root,'missed',missed);
      delete queue[key];
    }else queue[key]={...item,due:clock()+Math.max(failure==='throttled'?60000:0,[10000,30000,90000,300000,900000][item.tries-1])};
  }
  save(root,'queue',queue);
}

let running=false,timer;
function wake(){
  if(timer||running)return;
  timer=setTimeout(async()=>{
    timer=null;
    running=true;
    try{await drain(mvaRoot());}catch{console.warn('[lead snapshots] worker unavailable');}
    finally{running=false;}
    try{if(Object.keys(read(mvaRoot(),'queue')).length) wake();}catch{}
  },3000);
  timer.unref();
}

// A daily overlap scan catches delayed or missed notifications. A recovered
// lead breaks the interval. Today's counters cannot stand in for past readings.
export async function reconcile(root,now,client=hyros()){
  const stamp=read(root,'sync');
  const today=isoDatePT(new Date(now));
  if(stamp.day===today)return;
  const start=Date.parse(anchorFor(root,new Date(now))+'T00:00:00Z');
  const since=Math.max(start,(stamp.at||now)-2*day);
  const allowed=new Set(loadConfig({dir:root}).metaAccounts.map(account));
  const params=new URLSearchParams({updatedFromDate:new Date(since).toISOString(),updatedToDate:new Date(now).toISOString(),pageSize:'250'});
  let seen=0;
  do{
    const page=await client.get('leads?'+params);
    for(let i=0;i<page.result.length;i+=50){
      const profiles=await journeys(client,page.result.slice(i,i+50).map(r=>r.id));
      for(const p of profiles)for(const e of opportunities(p,allowed)){
        if(e.at<since || e.at>now || !e.adset || isoDatePT(new Date(e.at))<isoDatePT(new Date(start+12*3600000)))continue;
        storeEvent(root,{...e,source:'reconciled'});
        seen++;
      }
    }
    if(!page.nextPageId)break;
    params.set('pageId',page.nextPageId);
  }while(true);
  save(root,'sync',{at:now,day:today,seen});
}

export function allEvents(root,now){
  const years=new Set([year(now),year(now-90*day)]);
  return [...years].flatMap(y=>Object.values(read(root,'events-'+y)));
}

// Reuse the regular review cadence. Only IDs with an open measured interval
// need a follow-up. No 15-minute poll and no coupling to recommendation logic.
export async function checkpoint(root,now=Date.now(),measure=capture){
  const start=anchorFor(root,new Date(now));
  const latest=read(root,'latest');
  const covered=new Set(),rows=[];
  for(const event of allEvents(root,now).sort((a,b)=>b.at-a.at)){
    if(event.at<now-90*day)break;
    const needed=[event.adset,event.campaign].some(id=>!covered.has(id)&&
      (!latest[id]||latest[id].spend-event.metrics?.[id]?.spend<2000));
    covered.add(event.adset);covered.add(event.campaign);
    if(needed && event.metrics && event.anchor===start && event.measured<=now-60000) rows.push(event);
  }
  rows.sort((a,b)=>(latest[a.adset]?.at||0)-(latest[b.adset]?.at||0));
  const observed={};
  for(let i=0;i<Math.min(rows.length,150);i+=15){
    const result=await measure(rows.slice(i,i+15),start,now);
    for(const [id,m] of Object.entries(result)) observed[id]={...m,at:now,anchor:start};
    if(i+15<rows.length)await new Promise(r=>setTimeout(r,1200));
  }
  if(Object.keys(observed).length){
    save(root,'checks/'+now,observed);
    save(root,'latest',{...latest,...observed});
  }
}

let background=false;
export function afterReview(root){
  if(background)return;
  background=true;
  (async()=>{
    try{await reconcile(root,Date.now());}catch{console.warn('[lead snapshots] reconciliation incomplete');}
    try{await checkpoint(root);}catch{console.warn('[lead snapshots] follow-up incomplete');}
    background=false;
  })();
}

export function startSnapshots(){
  wake();
  // A missed event is recorded as history only. Never invent a capture time.
  reconcile(mvaRoot(),Date.now()).catch(()=>console.warn('[lead snapshots] reconciliation deferred'));
}

export function report(root,now=Date.now(),query={}){
  const events=allEvents(root,now);
  const {recent,gaps,byState}=analyze(events,read(root,'latest'),now);
  const campaign=String(query.campaign||'');
  const level=query.level==='campaign'?'campaign':'adset';
  const focus=gaps.filter(g=>g.level===level && (!campaign || g.campaign===campaign));
  const filtered=recent.filter(r=>!campaign||r.campaignId===campaign);
  return {
    start:read(root,'anchor').start,through:read(root,'sync').at,
    pending:Object.keys(read(root,'queue')).length,failed:Object.keys(read(root,'missed')).length,
    skipped:read(root,'skipped'),total:filtered.length,measured:filtered.filter(r=>r.measured).length,
    timely:filtered.filter(r=>!r.late).length,records:filtered.slice(0,50),
    campaigns:[...new Map(recent.map(e=>[e.campaignId,e.campaignName])).entries()],
    bands:bucketStats(focus),trends:byCostTrend(focus),byState,
    stateTrends:Object.fromEntries(Object.keys(byState).map(st=>[st,byCostTrend(gaps.filter(g=>g.level==='adset'&&g.state===st))]))
  };
}
