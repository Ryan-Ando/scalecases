import {defaultGoals} from './creativePotential.js';

const day=86400000;
export const daysBefore=(end,n)=>new Date(Date.parse(end)-n*day).toISOString().slice(0,10);

// Read 7 extra days to distinguish a fresh run from a continuous older one.
// Evaluate each Meta ID separately before mapping wins to the table's merged rows.
export function recentWins({ads,daily,byAd,end,stateOf,canonical={},hidden=new Set(),min=2,goals=defaultGoals}){
  const start=daysBefore(end,13), lookback=daysBefore(start,7);
  const days=new Map(), wins=new Map();
  for(const r of daily){
    if(!r.ad_id || r.date_start<lookback || r.date_start>end || !(+r.spend>0)) continue;
    if(!days.has(r.ad_id)) days.set(r.ad_id,new Map());
    days.get(r.ad_id).set(r.date_start,Math.round(+r.spend*100));
  }
  for(const [id,a] of new Map(ads.map(a=>[a.id,a]))){
    const raw=a.name?.trim(), name=canonical[raw]||raw, state=stateOf(a);
    if(!days.has(id)||!name||!state||hidden.has(raw)||hidden.has(name)) continue;
    let first,last,spend=0;
    for(const [date,cents] of [...days.get(id)].sort(([a],[b])=>a.localeCompare(b))){
      if(!last || Date.parse(date)-Date.parse(last)>=8*day){first=date;spend=0;}
      last=date;
      spend+=cents;
    }
    if(first<start) continue;
    let leads=0;
    for(const [date,n] of Object.entries(byAd[id]||{})) if(date>=first && date<=end) leads+=n;
    const goal=goals[state]||300;
    if(leads<min || spend>100*goal*leads) continue;
    if(!wins.has(name)) wins.set(name,[]);
    wins.get(name).push({id,state,first,last,leads,goal,spend:spend/100,cpl:spend/100/leads});
  }
  for(const list of wins.values()) list.sort((a,b)=>b.first.localeCompare(a.first)||b.leads-a.leads);
  return wins;
}
