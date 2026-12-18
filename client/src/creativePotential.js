import { creativeKey } from './creativeMatching.js';

export const defaultGoals = { CA:300, FL:150, TX:400, WA:350 };
const clamp = (n,limit=1) => Math.min(limit,Math.max(-limit,n));
const day = 86400000;
const injury = /\b(missed work|lost wages|whip ?lash|neck(?: pain)?|back(?: pain)?|police report|pr|passenger|shoulder|knee|headache)\b/gi;

// Matching is evidence only. Never mutate the table's IDs, merges or totals.
export function identify(name) {
  const key = creativeKey(name).replace(/_/g,' ').replace(/[- ]+/g,' ')
    .replace(/(?: (?:copy(?: \d+)?|\d+\/\d+|d))+$/,'').trim();
  // "No Police Report" is campaign copy, not a second variation.
  const matchable = key.replace(/\bno police report\b/g,'no_police_report');
  const labels = matchable.match(injury) || [];
  const label = labels.join(' + ').replace(/ pain\b/g,'').replace('whip lash','whiplash').replace('police report','pr');
  const stem = matchable.replace(injury,' ').replaceAll('no_police_report','no police report').replace(/\s+/g,' ').trim();
  const family = stem.replace(/ (img|image|video|vid|ugc|mp4)$/,'');
  const safe = labels.length === 1 && family.replace(/[^a-z]/g,'').length>=3;
  return { family:safe?family:key, variant:safe?label:'original', stem, key };
}

const blank = () => ({spend:0,leads:0,units:0,clicks:0,impressions:0,trafficSpend:0});
function add(b,r) {
  for (const k of Object.keys(b)) b[k]+=r[k] || 0;
}
function metrics(a,goal) {
  const spend=Number(a.spend)||0, leads=Number(a.results)||0;
  const impressions=Number(a.impressions)||0;
  const clicks=a.unique_inline_link_clicks ?? a.unique_clicks;
  const traffic=impressions>0 && clicks!=null;
  return {spend,leads:spend>0?leads:0,units:spend/goal,
    impressions:traffic?impressions:0,clicks:traffic?Number(clicks):0,trafficSpend:traffic?spend:0};
}
// Spend in target-CPL units is the number of leads expected at goal.
// A small sample stays near neutral. Cheap leads need volume to move the score.
function strength(b) {
  return clamp((b.leads-b.units)/(2+0.5*(b.leads+b.units)));
}
const winner = b => b.leads>=2 && b.leads>=b.units && b.units>0;
const failed = b => b.units>=1 && b.leads < b.units*.75;
const keyFor = r => JSON.stringify([r.family,r.variant,r.stem]);
function createIndex(rows) {
  const families=new Map();
  for (const r of rows.values()) {
    if (!families.has(r.family)) families.set(r.family,new Map());
    const versions=families.get(r.family), key=keyFor(r);
    if (!versions.has(key)) versions.set(key,{...r,by:new Map(),total:blank(),recent:blank(),names:[]});
    const v=versions.get(key);
    v.names.push(r.name);
    v.active ||= r.active;
    v.last=Math.max(v.last,r.last);
    add(v.total,r.total); add(v.recent,r.recent);
    for (const [st,b] of r.by) {
      if (!v.by.has(st)) v.by.set(st,blank());
      add(v.by.get(st),b);
    }
  }
  return families;
}

export function rankCreatives({ads,states,canonical={},stateOf,goals=defaultGoals,daily=[],target='',now=Date.now(),hidden=new Set()}) {
  const rows=new Map(), ids=new Map(), market=new Map();
  for (const a of ads) {
    const raw=a.name?.trim(), name=canonical[raw]||raw, st=stateOf(a);
    if (!name || !st || (a.id && ids.has(a.id))) continue;
    if (!rows.has(name)) rows.set(name,{name,...identify(name),total:blank(),recent:blank(),by:new Map(),active:false,last:0});
    const r=rows.get(name), b=metrics(a,goals[st]||300);
    if (!r.by.has(st)) r.by.set(st,blank());
    if (!market.has(st)) market.set(st,blank());
    add(r.by.get(st),b); add(r.total,b); add(market.get(st),b);
    r.active ||= (a.effectiveStatus||a.status)==='ACTIVE';
    r.last=Math.max(r.last,Date.parse(a.updatedTime||a.createdTime)||0);
    if (a.id) ids.set(a.id,{r,st});
  }
  for (const a of daily) {
    const found=ids.get(a.ad_id), age=now-Date.parse(a.date_start);
    if (found && age>=0 && age<14*day && a.results!=null) add(found.r.recent,metrics(a,goals[found.st]||300));
  }
  const index=createIndex(rows), ranked=new Map();
  for (const [name,r] of rows) {
    if (hidden.has(name)) continue;
    const family=index.get(r.family), v=family.get(keyFor(r));
    const cousins=[...family.values()].filter(c=>c.variant!==v.variant && c.total.spend>0);
    const matches=cousins.map(c=>{
      const wins=[...c.by.values()].filter(winner).length;
      const weight=c.stem===v.stem?1:.55;
      return {c,wins,weight,signal:weight*clamp(strength(c.total)+.12*Math.min(wins,3))};
    }).sort((a,b)=>b.signal-a.signal || b.c.total.leads-a.c.total.leads);
    const available=states.filter(st=>!v.by.has(st));
    const support=st=>matches.reduce((s,{c,weight})=>s+(c.by.has(st)?strength(c.by.get(st))*weight:0),0);
    const suggested=available.map(st=>({st,value:support(st)})).filter(x=>x.value>0).sort((a,b)=>b.value-a.value)[0]?.st;
    const focus=target||suggested;
    const sum=matches.reduce((s,x)=>s+x.signal,0);
    const familySignal=clamp(sum/Math.sqrt(Math.max(1,matches.length)) + (focus ? .35*clamp(support(focus)):0));
    const tests=[...v.by.values()], failures=tests.filter(failed).length;
    const personal=strength(r.total), overall=strength(v.total);
    const opportunity=clamp((tests.length<=2 && v.total.units<1 && familySignal>0 ? .75 : 0)-.6*failures-.15*Math.max(0,tests.length-2));
    let traffic=0,weight=0;
    for(const [st,b] of r.by) {
      const m=market.get(st);
      if (!b.trafficSpend || !m.clicks || !b.impressions) continue;
      const w=Math.min(1,b.impressions/3000);
      const ctr=b.clicks/b.impressions/(m.clicks/m.impressions);
      const efficiency=b.clicks/b.trafficSpend/(m.clicks/m.trafficSpend);
      traffic+=w*clamp((ctr+efficiency)/2-1); weight+=w;
    }
    const fresh=blank();
    add(fresh,v.recent);
    for (const {c} of matches) add(fresh,c.recent);
    const parts={
      'Cousins':Math.round(35*familySignal),
      'This variation':Math.round(25*(personal*.6+overall*.4)),
      'Test history':Math.round(20*opportunity),
      'Click quality':Math.round(10*traffic/Math.max(1,weight)),
      'Recent results':Math.round(10*strength(fresh)),
    };
    const score=Math.max(0,Math.min(100,50+Object.values(parts).reduce((a,b)=>a+b,0)));
    const confidence=v.total.units>=5 && (tests.filter(b=>b.units>=1).length>=2 || v.total.units>=10)?'High':
      v.total.units>=1 || matches.some(x=>x.wins>=2)?'Medium':'Low';
    const tags=[];
    if (tests.length<=2 && matches.some(x=>x.wins) && score>=65 && !failures) tags.push('Hidden gems');
    if (tests.some(winner) && overall>=0 && available.length) tags.push('Proven elsewhere');
    if (v.total.units<.5) tags.push('Underfunded tests');
    if (tests.some(winner) && !v.active && v.last && now-v.last>=60*day) tags.push('Worth revisiting');
    ranked.set(name,{name,score,confidence,parts,by:r.by,total:r.total,variant:r.variant,family:r.family,
      copies:v.names.length-1,combined:v.total,tests:tests.length,failures,matches,available,suggested,
      target,focus,tags,recent:fresh,traffic:weight>0,goals});
  }
  return ranked;
}

// Hold out the most recent 28 complete dates in the supplied daily history.
// Score before the split, then evaluate only genuinely new, funded state tests.
export function replayPotential({ads,daily,canonical={},stateOf,states,goals=defaultGoals,hidden=new Set(),now=Date.now()}) {
  const cutoff=new Date(now-28*day).toISOString().slice(0,10), today=new Date(now).toISOString().slice(0,10);
  const map=new Map(ads.map(a=>[a.id,a])), past=new Map(), future=new Map();
  for (const d of daily) {
    const a=map.get(d.ad_id);
    if (!a || !d.date_start || d.date_start>=today || d.results==null || !(Number(d.spend)>0)) continue;
    const dest=d.date_start<cutoff?past:future;
    if (!dest.has(a.id)) dest.set(a.id,{id:a.id,name:a.name,campaignName:a.campaignName,spend:0,results:0,impressions:0,unique_clicks:0});
    const b=dest.get(a.id);
    b.spend+=+d.spend; b.results+=+d.results; b.impressions+=+d.impressions||0;b.unique_clicks+=+d.unique_inline_link_clicks||0;
  }
  const bins=[{label:'80–100',n:0,wins:0},{label:'60–79',n:0,wins:0},{label:'0–59',n:0,wins:0}];
  const transfers=new Map();
  if (!past.size || !future.size) return {cutoff,bins,transfers:[]};
  const previous=rankCreatives({ads:[...past.values()],daily,canonical,stateOf,states,goals,hidden,now:Date.parse(cutoff)-1});
  const trials=new Map();
  for(const a of future.values()) {
    const st=stateOf(a), raw=a.name.trim(), name=canonical[raw]||raw, r=previous.get(name);
    if (!r?.available.includes(st) || hidden.has(raw)) continue;
    const key=JSON.stringify([name,st]);
    if (!trials.has(key)) trials.set(key,{score:r.score,r,st,...blank()});
    const t=trials.get(key), b=metrics(a,goals[st]||300);
    t.units+=b.units;t.leads+=b.leads;
  }
  for(const t of trials.values()) if(t.units>=1 || t.leads>=2) {
    const bin=bins[t.score>=80?0:t.score>=60?1:2];
    bin.n++;if(t.leads>=t.units)bin.wins++;
    const links=new Set();
    for (const [origin,b] of t.r.by) if (winner(b)) links.add(origin+' to '+t.st);
    for(const m of t.r.matches) if (m.wins) links.add(m.c.variant+' to '+t.r.variant);
    for(const pair of links) {
      if (!transfers.has(pair)) transfers.set(pair,{pair,n:0,wins:0});
      const g=transfers.get(pair);
      g.n++;
      if (t.leads>=t.units) g.wins++;
    }
  }
  return {cutoff,bins,transfers:[...transfers.values()].sort((a,b)=>b.n-a.n)};

}

// Meta's structure response omits performance entirely. A real zero result
// from an insights response is still data and must stay distinct from missing.
export function mergeAdStructure(previous, incoming) {
  const byId=new Map(previous.map(a=>[a.id,a]));
  return incoming.map(a=>({...byId.get(a.id),...a}));
}

export function hasRankingData(ads) {
  return ads.some(a=>Number(a.spend)>0 && a.results!=null);
}
