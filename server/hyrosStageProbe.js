import {enqueueStage} from './mva/leadSnapshots.js';
import {createHmac,timingSafeEqual,createHash} from 'node:crypto';
import path from 'node:path';
import {mvaRoot,readJson,writeJson} from './mva/store.js';

export function verified(raw,signature,secret){
  if(!signature || !secret) return false;
  const timed=/^t=(\d{10,13}),\s*v1=([A-Za-z0-9+/_=-]+)$/.exec(signature);
  const provided=timed?timed[2]:signature.replace(/^(?:sha256|v1)[=:]\s*/i,'');
  const hex=/^[0-9a-f]{64}$/i.test(provided);
  if(!hex && !/^[A-Za-z0-9+/_-]{43}=?$/.test(provided)) return false;
  const bytes=Buffer.from(provided,hex?'hex':'base64');
  const mac=createHmac('sha256',secret);
  if(timed) mac.update(timed[1]+'.');
  const expected=mac.update(raw).digest();
  return bytes.length===expected.length && timingSafeEqual(bytes,expected);
}

// Only bounded transport metadata, never unverified payloads or signature values.
let rejected=[];
function reject(req,res,status,reason){
  const sig=req.get('X-Hyros-Signature')||'';
  const info={at:new Date().toISOString(),status,reason,
    json:!!req.is?.('application/json'),bytes:req.body?.length||0,
    headerLength:sig.length,hex:/^[0-9a-f]{64}$/i.test(sig),
    timestamp:!!req.get('X-Hyros-Timestamp'),
    components:sig.split(',').slice(0,4).map(x=>/^(sha256|t|v1|v0|timestamp|signature)[=:]/i.exec(x.trim())?.[1]||'other')};
  rejected=[info,...rejected].slice(0,5);
  return res.sendStatus(status);
}

// Diagnostic only. Persist the structure of recognized fields, never contact details,
// payloads, identifiers, or user-controlled keys. No calls to tracking or ad writers.
const allowed=new Set(('body type eventId subscriptionId timestamp date UTCDate lead id leadId externalId '+
 'firstOptin leadStage stage previousStage oldStage newStage currentStage fromStage toStage stageId name tag tags '+
 'source firstSource lastSource sourceLink adSource adSourceId ad adAccount adSet adset campaign '+
 'adId adSetId adsetId campaignId sourceId accountId click clickId lastClick createdAt updatedAt '+
 'creationDate changeDate oldValue newValue referrer url parameters trackingId sourceCategory '+
 'leadStageId leadStageName title previousLeadStage newLeadStage stageName action data').split(' '));
export function shape(obj,depth=0){
  if(Array.isArray(obj))return 'array';
  if(obj===null)return 'null';
  if(typeof obj!=='object'||depth>=10)return typeof obj;
  return Object.fromEntries(Object.entries(obj).filter(([key])=>allowed.has(key))
    .map(([key,value])=>[key,shape(value,depth+1)]));
}
export function receiveStage(req,res){
  if(!process.env.HYROS_STAGE_SECRET) return res.sendStatus(503);
  const sig=req.get('X-Hyros-Signature');
  if(!Buffer.isBuffer(req.body)||!verified(req.body,sig,process.env.HYROS_STAGE_SECRET)) return reject(req,res,401,!Buffer.isBuffer(req.body)?'body':sig?'signature':'missing signature');
  let event;
  try{event=JSON.parse(req.body.toString('utf8'));}catch{return reject(req,res,400,'json')}
  if(event?.type!=='lead.stage.changed'||typeof event.eventId!=='string'||!event.eventId) return reject(req,res,400,event?.type!=='lead.stage.changed'?'type':'id');
  const file=path.join(mvaRoot(),'stage-diagnostics.json');
  const report=readJson(file,{seen:[],samples:[],count:0});
  const id=createHash('sha256').update(event.eventId).digest('hex');
  if(!report.seen.includes(id)){
    enqueueStage(mvaRoot(),event);
    report.seen=[id,...report.seen].slice(0,500);
    report.count++;
    report.samples=[{at:new Date().toISOString(),fields:shape(event)},...report.samples].slice(0,3);
    writeJson(file,report);
  }
  return res.sendStatus(200);
}
export function stageStatus(req,res){
  const {count,samples}=readJson(path.join(mvaRoot(),'stage-diagnostics.json'),{count:0,samples:[]});
  return res.set('Cache-Control','no-store').json({configured:!!process.env.HYROS_STAGE_SECRET,count,samples,rejected});
}
