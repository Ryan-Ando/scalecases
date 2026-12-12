import { pacificClock, isoDatePT } from './time.js';
import { creativeKey } from './creatives.js';

const sum = (rows,f) => rows.reduce((s,r)=>s+(f(r) || 0),0);
const gap = (w,g) => w.spend-g*w.hyrosLeads;
const cents = x => Math.round(x*100)/100;
const priority = ['CA','WA','FL','TX'];
const weak = r => ['Kill','Watch','Cut 20%'].includes(r.action) && gap(r.windows.d5,r.goal)>0;
function hoursToReview(now) {
  for (let m=60-pacificClock(now).minute;m<=600;m+=60) {
    const {hour} = pacificClock(new Date(+now+m*60000));
    if (hour>=7 && hour%2) return m/60;
  }
}

export function guidance(r,old,now,hours) {
  const {d5:w,d3} = r.windows;
  if (!w || !d3 || !r.goal || r.rule==='data' || r.hyrosStatus!=='ready') return null;
  const left = cents(r.goal-gap(w,r.goal));
  const elapsed = (+now-Date.parse(old?.at))/3600000;
  const delta = r.todaySpend-old?.spend;
  const recent = old?.day===isoDatePT(now) && r.todaySpend!=null && old.spend!=null &&
    elapsed>=0.5 && elapsed<=5 && delta>0;
  const pace = recent ? delta/elapsed : d3.spend/(48+pacificClock(now).hour+pacificClock(now).minute/60);
  const forecast = pace*hours;
  const tight = left<=Math.max(.2*r.goal,forecast);
  const warning = w.clicks>=100 && w.spend>=.5*r.goal && (!w.hyrosLeads || gap(w,r.goal)>=.5*r.goal);
  const watch = r.action==='Watch';
  const advice = watch && r.proven ? 'Protect' :
    watch && r.rule!=='5' && weak(r) && gap(d3,r.goal)>0 && tight ? 'Restrict' : r.action;
  return {left,pace,forecast,recent,advice,warning,minutes:left<=0?0:pace>0?Math.ceil(60*left/pace):null,
    urgent:weak(r) && left<=forecast,needed:Math.max(0,Math.ceil(cents(gap(w,r.goal))/r.goal))};
}

function funnel(rows) {
  const totals = {};
  for (const k of ['spend','impressions','clicks','landing','hyrosLeads'])
    totals[k]=rows.length && rows.every(r=>!r.windows.d5.spend || r.windows.d5[k]!=null)
      ? sum(rows,r=>r.windows.d5[k]) : null;
  return totals;
}
export function health(doc,previous,now) {
  const hours=hoursToReview(now);
  const old=new Map((previous?.adsets || []).map(r=>[r.id,{at:previous.generatedAt,
    day:previous.windows?.d5?.end,spend:r.todaySpend}]));
  for (const r of doc.adsets) r.guidance=guidance(r,old.get(r.id),now,hours);
  const states=[];
  for (const state of new Set([...priority,...Object.keys(doc.stateReviews)])) {
    const s=doc.stateReviews[state];
    if (!s) continue;
    const rows=doc.adsets.filter(r=>r.state===state && !r.alreadyOff);
    const risk=rows.filter(r=>r.guidance && weak(r));
    const campaigns=Object.values(doc.stateTotals.campaigns || {}).filter(c=>c.state===state && c.d5?.spend>0).map(c=>{
      const sets=rows.filter(r=>r.campaignId===c.id);
      const active=sum(sets,r=>r.windows.d5.spend);
      const liveGap=active-s.goal*sum(sets,r=>r.windows.d5.hyrosLeads);
      const excess=gap(c.d5,s.goal);
      const shared=sets.some(r=>r.cbo);
      const closed=sets.some(r=>r.budgetWindow==='closed');
      const bad=excess>0 && liveGap>=s.goal*.5 && gap(c.d3,s.goal)>0 &&
        sum(sets,r=>gap(r.windows.d3,s.goal))>0;
      const winner=excess<0 && liveGap<0 && c.d5.hyrosLeads>=3 && gap(c.d3,s.goal)<0 &&
        sets.some(r=>r.action.startsWith('Scale')) && !sets.some(r=>r.action==='Kill' || r.action==='Cut 20%');
      let call='Hold';
      if (!sets.length) call='No active sets';
      else if (shared && closed && (bad || winner)) call='Wait for budget window';
      else if (bad && !sets.some(r=>r.guidance && weak(r) && !['Protect'].includes(r.guidance.advice) && r.rule!=='5')) call='Review protected sets';
      else if (bad) call=shared ? 'Review one 20% cut' : 'Trim weak sets only';
      else if (winner) call='Candidate for up to 10% more';
      else if (excess>0 && liveGap<=0) call='Protect active mix';
      return {id:c.id,name:c.name,active,excess,shared,call,spend:c.d5.spend,leads:c.d5.hyrosLeads,
        budget:shared?sets[0]?.dailyBudget:null};
    }).sort((a,b)=>b.excess-a.excess);
    const f=funnel(rows);
    const mix=[true,false].map(shared=>{
      const group=rows.filter(r=>r.cbo===shared);
      return {shared,sets:group.length,...funnel(group)};
    }).filter(m=>m.sets);
    const donor=campaigns.find(c=>c.call==='Review one 20% cut' && c.budget>0);
    const recipient=campaigns.filter(c=>c.call==='Candidate for up to 10% more' && c.budget>0)
      .sort((a,b)=>a.excess-b.excess)[0];
    const transfer=donor && recipient ? {from:donor.name,to:recipient.name,
      amount:Math.floor(Math.min(donor.budget*.2,recipient.budget*.1))}:null;
    states.push({...s,excess:gap({spend:s.spend,hyrosLeads:s.leads},s.goal),campaigns,f,mix,transfer,
      proven:sum(rows.filter(r=>r.proven),r=>r.windows.d5.spend),
      exposure:sum(risk,r=>r.guidance?.forecast),risk:sum(risk,r=>r.windows.d5.spend),
      urgent:risk.filter(r=>r.guidance?.urgent).length});
  }
  return {hours,states};
}

// Replay the proposed tight allowance against prior Watch outcomes.
// Keep the first eligible observation per set, including missing follow-ups.
export function replay(calls,now) {
  const groups={}, seen=new Set();
  for (const c of calls) {
    const i=c.inputs,at=Date.parse(c.predictedAt);
    if (c.action!=='Watch' || !(i?.goal>0) || i.spend5d==null || i.leads5d==null ||
        !Number.isFinite(at) || +now-at<36*3600000 || seen.has(c.entityId) ||
        !(i.spend5d>i.goal*i.leads5d && i.spend3d>i.goal*i.leads3d)) continue;
    seen.add(c.entityId);
    const key=[c.state,i.proven?'Proven':'Unproven',i.goal*(i.leads5d+1)-i.spend5d<=.2*i.goal?'Tight':'Room'].join(' / ');
    const b=groups[key] ||= {total:0,n:0,hit:0};
    b.total++;
    const o=c.outcomes?.d1;
    const age=(Date.parse(o?.at)-at)/3600000;
    if (!(age>=24 && age<=36) || /PAUSED|ARCHIVED|DELETED/i.test(o.status)) continue;
    b.n++;
    if (o.cpl5d!=null && o.cpl5d<=i.goal) b.hit++;
  }
  return groups;
}

export function compareCreatives(rows) {
  const groups=new Map();
  for (const r of rows) for (const a of r.ads || []) {
    const key=creativeKey(a.name).replace(/(?:-?copy(?: \d+)?)+$/,'').trim();
    if (!key || !a.windows?.d5?.spend) continue;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push({id:a.id,state:r.state,goal:r.goal,spend:a.windows.d5.spend,
      leads:a.windows.d5.hyrosLeads,cbo:r.cbo,copy:/\bcopy\b/i.test(a.name)});
  }
  return [...groups].filter(([,g])=>g.length>1).map(([name,items])=>({name,items,
    wins:new Set(items.filter(a=>a.leads>=2 && a.spend<=a.goal*a.leads).map(a=>a.state)).size,
    spend:sum(items,a=>a.spend)})).sort((a,b)=>b.wins-a.wins || b.spend-a.spend).slice(0,20);
}
