import { addDays, isoDatePT } from './time.js';
import { creditsForWindow } from './leads.js';

const HOUR = 3600000;
const DAY = 24*HOUR;

// A conservative upper bound for a binomial proportion.
export function upper95(successes,n) {
  if (!n) return 1;
  const z = 1.96, p = successes/n;
  return (p + z*z/(2*n) + z*Math.sqrt(p*(1-p)/n + z*z/(4*n*n)))/(1+z*z/n);
}

function group(summary,key) {
  return summary[key] ||= {n:0, arrived:0, recovered:0, spend:0, measured:0, firstSpend:0, firstMeasured:0, sustained:0, checked:0};
}

function count(g,e) {
  g.n++;
  if (e.followLeads!=null && e.spend!=null && e.left!=null) {
    g.costCases=(g.costCases||0)+1;
    g.extraSpend=(g.extraSpend||0)+e.spend;
    g.extraLeads=(g.extraLeads||0)+e.followLeads;
    g.within=(g.within||0)+Number(e.firstSpend!=null && e.firstSpend<=e.left);
  }
  if (e.arrived) g.arrived++;
  if (e.recovered) g.recovered++;
  if (e.spend != null) { g.spend += e.spend; g.measured++; }
  if (e.firstSpend != null) { g.firstSpend += e.firstSpend; g.firstMeasured++; }
  if (e.sustained != null) { g.checked++; if (e.sustained) g.sustained++; }
}

// Evidence is restricted to one observation per ad set per cohort over 90 days.
// For the early-Kill gate, also compute the upper bound if every edited or
// unobserved case had recovered. This limits bias from selective pausing.
export function summarize(episodes, now) {
  const economics = {}, evidence = {}, groups = {}, excluded = {}, seen = new Set();
  let pending = 0;
  for (const e of episodes) {
    if (now-e.at > 90*DAY) continue;
    if (!e.outcome) { pending++; continue; }
    const label = e.outcome;
    if (['paused','unavailable','no delivery','incomplete'].includes(label))
      excluded[label] = (excluded[label] || 0)+1;
    else count(group(groups,label),e);
    if (e.followLeads!=null && e.spend!=null && e.proven!=null && ['No detected edit','Budget cut','Budget increase','Creative change','Multiple edits'].includes(label)) {
      const groupKey=[e.state,e.goal,e.proven?'Proven':'Unproven',e.action,label].join(' / ');
      const g=economics[groupKey] ||= {n:0,spend:0,leads:0,within:0,recovered:0,goal:e.goal};
      g.n++;g.spend+=e.spend;g.leads+=e.followLeads;
      if (e.firstSpend!=null && e.firstSpend<=e.left) g.within++;
      if (e.recovered) g.recovered++;
    }
    const id = e.key+'|'+e.id;
    if (!e.key || seen.has(id)) continue;
    seen.add(id);
    const bucket = group(evidence,e.key);
    if (label === 'No detected edit') count(bucket,e);
    else bucket.excluded = (bucket.excluded || 0)+1;
  }
  for (const bucket of Object.values(evidence)) {
    const missing = bucket.excluded || 0;
    bucket.upper = upper95(bucket.recovered+missing,bucket.n+missing);
  }
  return {evidence,groups,excluded,pending,...(Object.keys(economics).length?{economics}:{})};
}

const creativeIds = row => (row.ads || []).map(a => a.id).sort().join(',');
function editType(e,row,changes) {
  const relevant = changes.filter(c => c.level === 'campaign' ? c.id === e.campaignId :
    c.level === 'adset' ? c.id === e.id : e.ads.split(',').includes(c.id));
  if (relevant.some(c => c.level !== 'ad' && ['campaign_paused','turned_off','deleted','archived'].includes(c.kind))) return 'paused';
  if (!row) return 'unavailable';
  const kinds = new Set();
  if (creativeIds(row) !== e.ads || relevant.some(c => c.level === 'ad')) kinds.add('Creative change');
  if (row.dailyBudget && e.budget && row.dailyBudget !== e.budget)
    kinds.add(row.dailyBudget < e.budget ? 'Budget cut' : 'Budget increase');
  for (const c of relevant) {
    if (c.kind === 'budget_cut') kinds.add('Budget cut');
    if (c.kind === 'budget_raised') kinds.add('Budget increase');
  }
  if (e.edit) kinds.add(e.edit);
  return kinds.size > 1 ? 'Multiple edits' : [...kinds][0];
}

function sinceStart(e,day,metrics) {
  const today = metrics?.today?.spend;
  if (today == null || e.startSpend == null) return null;
  let delta = today-e.startSpend;
  if (day !== e.day) {
    if (day !== addDays(e.day,1) || metrics.yesterday?.spend == null) return null;
    delta += metrics.yesterday.spend;
  }
  return delta < 0 ? null : Math.round(delta*100)/100;
}

// Called once at the final publish, never on intermediate account updates.
// Only aggregate outcomes and Meta IDs persist. No lead IDs or click URLs.
export function advanceStudy(previous,{dashboard, meta, leads, owners, now, changes = [], reliable = true}) {
  const t = now.getTime(), day = isoDatePT(now);
  if (previous?.last >= t) return previous;
  const episodes = (previous?.episodes || []).filter(e => t-e.at <= 90*DAY).map(e => ({...e}));
  const rows = new Map(dashboard.adsets.map(r=>[r.id,r]));
  const metrics = new Map(meta.adsets.map(r=>[r.id,r.metrics]));
  const times = new Map();
  for (const credit of creditsForWindow(leads,dashboard.windows.d5,owners)) {
    if (!credit.adsetId || !Number.isFinite(credit.convertedAt)) continue;
    if (!times.has(credit.adsetId)) times.set(credit.adsetId,[]);
    times.get(credit.adsetId).push(credit.convertedAt);
  }
  const complete = reliable && dashboard.hyros.complete && dashboard.stateTotals.complete;
  const active = new Set();
  for (const e of episodes) {
    const age = t-e.at;
    const row = rows.get(e.id);
    if (age < 3*DAY) active.add(e.id);
    if (e.outcome) {
      if (e.sustained == null && e.recovered && age >= 3*DAY && age <= 3*DAY+4*HOUR && complete && row)
        e.sustained = row.windows.d5.cpl != null && row.windows.d5.cpl <= e.goal;
      continue;
    }
    if (age > DAY+4*HOUR || !complete || row && row.goal !== e.goal) { e.outcome='incomplete'; continue; }
    e.edit = editType(e,row,changes);
    if (e.edit === 'paused' || e.edit === 'unavailable') { e.outcome=e.edit; continue; }
    const delta = sinceStart(e,day,metrics.get(e.id));
    const arrived = (times.get(e.id) || []).some(at => at > e.at && at <= Math.min(t,e.at+DAY));
    if (arrived && !e.firstSeen) { e.firstSeen=t; e.firstSpend=delta; }
    if (age < DAY) continue;
    e.followLeads=(times.get(e.id)||[]).filter(at=>at>e.at && at<=t).length;
    e.spend=delta;
    e.arrived=arrived;
    e.recovered=arrived && row.windows.d5.cpl != null && row.windows.d5.cpl <= e.goal;
    e.outcome = delta == null ? 'incomplete' : delta === 0 && !arrived ? 'no delivery' : e.edit || 'No detected edit';
  }
  if (complete) for (const row of rows.values()) {
    if (active.has(row.id) || !['Watch','Cut 20%','Kill'].includes(row.action)) continue;
    if (row.hyrosStatus !== 'ready' || row.rule === 'data') continue;
    episodes.push({proven:row.proven,left:row.goal*(row.windows.d5.hyrosLeads+1)-row.windows.d5.spend,id:row.id,at:t,day,goal:row.goal,state:row.state,key:row.recoveryKey,
      action:row.action,rule:row.rule,campaignId:row.campaignId,budget:row.dailyBudget,
      startSpend:metrics.get(row.id)?.today?.spend,ads:creativeIds(row)});
  }
  return {last:t,episodes};
}
