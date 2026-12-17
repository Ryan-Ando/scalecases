import path from 'node:path';
import {readJson,writeJson} from '../mva/store.js';
import {triggers} from '../mva/cap.js';
import {isoDatePT} from '../mva/time.js';
import {rememberStatus,setMetaStatus} from './campaigns.js';

const logFile=root=>path.join(root,'auto-pauses.json');
const week=7*86400000;
export function recentPauses(root,now=Date.now()){
  return readJson(logFile(root),[]).filter(e=>now-Date.parse(e.at)<week);
}

async function inspect(row){
  const token=process.env.FB_WRITE_TOKEN || process.env.FB_ACCESS_TOKEN;
  if(!token) throw Error('Missing Meta access');
  const response=await fetch('https://graph.facebook.com/v19.0/'+row.id+
    '?fields=id,account_id,campaign_id,status,effective_status',{
    headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(15000)
  });
  if(!response.ok) throw Error('Could not verify ad set');
  return response.json();
}

function matches(row,live){
  return live?.id===row.id && live.campaign_id===row.campaignId &&
    live.account_id===String(row.accountId).replace(/^act_/,'');
}

export async function pauseOverLimit(root,doc,{
  clock=Date.now, read=inspect, pause=id=>setMetaStatus({id,status:'PAUSED'}),
  remember=rememberStatus
}={}){
  if(doc.attribution?.mode!=='native') return;
  const events=recentPauses(root,clock());
  const save=()=>writeJson(logFile(root),events);
  // Recheck ambiguous responses without resending the previous write.
  for(const e of events.filter(e=>e.status==='pending')){
    try{
      const live=await read(e);
      if(matches(e,live)) e.status=live.status==='PAUSED'?'confirmed':'unconfirmed';
    }catch{continue}
    save();
  }
  for(const row of doc.adsets){
    const hits=triggers(row.windows,row.state);
    if(!hits.length || row.status!=='ACTIVE' || row.alreadyOff || row.hyrosStatus!=='ready' ||
      row.leadSource!=='native' || !/^\d+$/.test(row.id) || !row.accountId || !row.campaignId ||
      events.some(e=>e.id===row.id && (e.snapshot===doc.generatedAt || e.status==='pending'))) continue;
    const {id,accountId,campaignId,campaignName,name,state}=row;
    const event={id,accountId,campaignId,campaignName,name,state,hits,
      snapshot:doc.generatedAt,at:new Date(clock()).toISOString(),status:'pending'};
    events.unshift(event);
    let attempted=false;
    try{
      const before=await read(row);
      if(!matches(row,before)) throw Error('Identity mismatch');
      if(before.status!=='ACTIVE'||before.effective_status!=='ACTIVE'){events.shift();continue}
      const age=clock()-Date.parse(doc.generatedAt);
      if(!(age>=0 && age<15*60000) || doc.windows?.d5?.end!==isoDatePT(new Date(clock())))
        throw Error('Stale snapshot');
      save();
      attempted=true;
      await pause(id);
      const after=await read(row);
      if(matches(row,after) && after.status==='PAUSED'){
        event.status='confirmed';
        remember({id,level:'adset',status:'PAUSED',campaignName,name,at:event.at});
      }
    }catch{
      if(!attempted) event.status='blocked';
      else if(event.status!=='confirmed'){
        try{
          const check=await read(row);
          if(matches(row,check)) event.status=check.status==='PAUSED'?'confirmed':'failed';
        }catch{ /* Keep the unverified event for the next refresh. */ }
      }
    }
    save();
  }
}
