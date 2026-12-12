import {addDays,isoDatePT} from './time.js';
import {compareCreatives,replay} from './health.js';

// Compare three complete PT days before a detected edit to the next three
// complete days, excluding the edit day. Do not double count CBO children.
export function research(history,doc,calls,now) {
  const day=isoDatePT(now);
  const units=new Map();
  for (const r of doc.adsets) {
    if (r.alreadyOff || !r.state) continue;
    const id=r.cbo?'C'+r.campaignId:'A'+r.id;
    if (!units.has(id)) units.set(id,{state:r.state,budget:r.dailyBudget,ids:[],spend:0,leads:0});
    const u=units.get(id);
    u.ids.push(r.id+':'+r.ads.map(a=>a.id).sort().join(','));
    u.spend+=r.prior3?.spend || 0;
    u.leads+=r.prior3?.hyrosLeads || 0;
    if (!r.prior3) u.missing=true;
  }
  const events=(history?.events || []).filter(e=>e.day>=addDays(day,-90)).map(e=>({...e}));
  const last=history?.last || {};
  for (const [id,u] of units) {
    u.members=u.ids.sort().join('|');
    delete u.ids;
    const old=last[id];
    if (old?.budget>0 && u.budget>0 && old.budget!==u.budget && old.members===u.members &&
        !u.missing && u.spend>0 && history.day>=addDays(day,-1)) {
      const step=u.budget/old.budget-1;
      const label=step<0?'Cut':step<=.10001?'Raise up to 10%':step<=.20001?'Raise 10-20%':'Raise over 20%';
      events.push({day,id,label:u.state+' / '+(id[0]==='C'?'CBO':'Ad set')+' / '+label,before:u});
    }
  }
  const groups={};
  let pending=0,excluded=0;
  for (const e of events) {
    const u=units.get(e.id);
    if (!e.after && !e.skip) {
      if (!u || u.budget!==e.before.budget || u.members!==e.before.members || day>addDays(e.day,4)) e.skip=true;
      else if (day===addDays(e.day,4) && !u.missing && u.spend>0) e.after=u;
    }
    if (e.skip) {excluded++;continue;}
    if (!e.after) {pending++;continue;}
    const g=groups[e.label] ||= {n:0,b:0,bl:0,a:0,al:0};
    g.n++;g.b+=e.before.spend;g.bl+=e.before.leads;g.a+=e.after.spend;g.al+=e.after.leads;
  }
  const daily=(history?.daily || []).filter(d=>d.day!==day && d.day>=addDays(day,-29));
  const notes=doc.health.states.filter(s=>['CA','FL','WA','TX'].includes(s.state)).map(s=>{
    const largest=s.campaigns.find(c=>c.excess>0);
    return {state:s.state,excess:s.excess,cpl:s.cpl,urgent:s.urgent,driver:largest?.name,call:largest?.call};
  });
  daily.unshift({day,notes});
  return {history:{day,last:Object.fromEntries(units),events,daily},
    report:{day,daily,groups,pending,excluded,replay:replay(calls,now),creatives:compareCreatives(doc.adsets)}};
}
