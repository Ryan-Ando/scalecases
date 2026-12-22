import path from 'node:path';
import {readJson,writeJson} from './store.js';
import {isoDatePT,addDays} from './time.js';
import {allEvents} from './leadSnapshots.js';
import {californiaRows} from './metaRead.js';

const file=root=>path.join(root,'ca-research.json');
const sum=(rows,k)=>Math.round(rows.reduce((n,r)=>n+r[k],0)*100)/100;
export function summary(doc,history={},events=[]){
  const sets=doc.adsets.filter(a=>a.state==='CA');
  const campaigns=Object.values(doc.stateTotals.campaigns).filter(c=>c.state==='CA'&&c.d5.spend>0);
  const cohort=Object.values(history);
  const first=new Map();
  for(const e of events.sort((a,b)=>a.at-b.at)){
    if(e.state==='CA'&&!first.has(e.adset))first.set(e.adset,e);
  }
  const today=doc.windows.d5.end;
  const rows=campaigns.map(c=>{
    const active=sets.filter(a=>a.campaignId===c.id);
    const visible=active.map(a=>a.windows.d5);
    const all=cohort.filter(a=>a.campaign===c.id&&a.at===doc.generatedAt);
    const zero=all.filter(a=>a.leads===0);
    const covered=all.length&&Math.abs(sum(all,'spend')-c.d5.spend)<Math.max(5,c.d5.spend*.02);
    const starts=all.filter(a=>a.created&&isoDatePT(new Date(a.created))>=doc.windows.d5.start);
    const costs=[];
    for(const a of starts){
      const e=first.get(a.id),s=e?.metrics?.[a.id]?.spend;
      if(s>0&&e.anchor<=isoDatePT(new Date(a.created))&&e.measured>=e.at&&e.measured-e.at<=300000&&e.at>=Date.parse(a.created))costs.push(s);
    }
    costs.sort((a,b)=>a-b);
    const prior=c.d3&&c.d5.hyrosLeads>c.d3.hyrosLeads?(c.d5.spend-c.d3.spend)/(c.d5.hyrosLeads-c.d3.hyrosLeads):null;
    const pace=c.d3&&c.d5.spend>c.d3.spend?(c.d3.spend/3)/((c.d5.spend-c.d3.spend)/2)-1:null;
    const winners=all.filter(a=>a.days?.[today]?.winner);
    const retained=winners.filter(a=>[1,2,3,4].every(n=>a.days[addDays(today,-n)]?.winner));
    return {priorTwo:prior,lastThree:c.d3?.cpl,pace,name:c.name,type:active.length?(active[0].cbo?'CBO':'ABO'):'Inactive',
      ...c.d5,prior:c.d30.cpl,visible:sum(visible,'spend'),activeLeads:sum(visible,'hyrosLeads'),
      detail:covered?{sets:all.length,winners:winners.length,retained:retained.length,zero:zero.length,zeroSpend:sum(zero,'spend'),
        unknown:sum(all.filter(a=>a.leads==null),'spend'),newSets:starts.length,firstCount:costs.length,
        median:costs.length?(costs[Math.floor(costs.length/2)]+costs[Math.floor((costs.length-1)/2)])/2:null,
        reactions:sum(all,'reactions')}:null};
  });
  const known=cohort.filter(a=>a.post&&a.created&&a.leads!=null);
  const moved=known.filter(a=>a.cbo===true&&known.some(b=>b.cbo===false&&a.post===b.post&&Date.parse(b.created)<Date.parse(a.created)));
  return {at:doc.generatedAt,complete:doc.stateTotals.complete,goal:sets[0]?.goal,rows,
    moved:moved.length,atGoal:moved.filter(a=>a.leads>0&&a.spend/a.leads<=sets[0]?.goal).length};
}

export function californiaReport(root,doc){
  return summary(doc,readJson(file(root),{}),allEvents(root,Date.now()));
}

// Supplemental read after decisions. Never infer a zero from a missing Hyros ID.
export async function captureCalifornia(root,doc,native,meta,client){
  if(!native?.sets?.size||!doc.stateTotals.complete)return;
  const campaigns=Object.values(doc.stateTotals.campaigns).filter(c=>c.state==='CA'&&c.d5.spend>0);
  if(!campaigns.length)return;
  const history=readJson(file(root),{});
  const fresh=await californiaRows(client,campaigns,doc.windows.d5);
  for(const r of fresh){
    const id=r.adset_id,old=history[id],active=doc.adsets.find(a=>a.id===id);
    const ads=meta.ads.filter(a=>a.adsetId===id);
    const today=doc.windows.d5.end,leads=native.sets.get(id)?.d5??null;
    const days=Object.fromEntries(Object.entries(old?.days||{}).filter(([day])=>day>=addDays(today,-30)));
    const goal=doc.adsets.find(a=>a.state==='CA')?.goal;
    days[today]={winner:leads>=3&&Number(r.spend)/leads<=goal};
    history[id]={id,days,campaign:r.campaign_id,at:doc.generatedAt,created:active?.createdTime||old?.created,
      cbo:active?.cbo??old?.cbo,post:ads.length===1?ads[0].post:ads.length?null:old?.post,
      spend:Number(r.spend),leads,
      reactions:Number(r.actions?.find(a=>a.action_type==='post_reaction')?.value||0)};
  }
  const cutoff=addDays(doc.windows.d5.end,-90);
  writeJson(file(root),Object.fromEntries(Object.entries(history).filter(([,a])=>a.at.slice(0,10)>=cutoff)));
}
