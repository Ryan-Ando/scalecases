// Each interval starts with a verified lead snapshot. Censored gaps contribute
// only fully observed $100 bands. Never count an interrupted gap as a miss.
const step=10000;
export function bucketStats(gaps){
  const buckets=new Map();
  for(const gap of gaps){
    if(!Number.isFinite(gap.delta)||gap.delta<0) continue;
    const cents=Math.round(gap.delta*100);
    for(let i=0;i<20;i++){
      const reached=cents>=step*(i+1);
      const hit=gap.closed && cents<=step*(i+1);
      if(!reached && !hit) break;
      if(!buckets.has(i)) buckets.set(i,{start:i*100,n:0,hits:0,ids:new Set()});
      const b=buckets.get(i);
      b.n++;b.ids.add(gap.id);
      if(hit){b.hits++;break;}
    }
  }
  return [...buckets.values()].map(({ids,...b})=>{
    const p=b.hits/b.n,z=1.96,q=1+z*z/b.n;
    const mid=(p+z*z/(2*b.n))/q;
    const half=z*Math.sqrt((p*(1-p)+z*z/(4*b.n))/b.n)/q;
    return {...b,entities:ids.size,rate:p,low:mid-half,high:mid+half};
  });
}

export function analyze(events,latest,now){
  const groups=new Map(),recent=[],gaps=[];
  const cutoff=now-90*86400000;
  for(const e of events.filter(e=>e.at>=cutoff).sort((a,b)=>a.at-b.at)){
    const row={at:e.at,state:e.state,measured:e.measured,campaignId:e.campaign,adsetId:e.adset,
      name:e.name,campaignName:e.campaignName,source:e.source,late:!e.measured||e.measured-e.at>300000};
    for(const level of ['adset','campaign']){
      const id=e[level];
      if(!id)continue;
      const key=level+'/'+id;
      const last=groups.get(key);
      const snap=e.metrics?.[id];
      const valid=!!snap&&!row.late&&e.measured>=e.at;
      const separated=last?.valid && last.measured<e.at && last.anchor===e.anchor && last.state===e.state;
      const changes=key=>valid&&separated&&last[key]>0&&snap[key]>0?snap[key]/last[key]-1:null;
      const delta=valid&&separated?Math.round((snap.spend-last.spend)*100)/100:null;
      if(delta>0) gaps.push({...last,delta,closed:true});
      if(snap) row[level]={...snap,delta:delta>0?delta:null};
      // A later lead always breaks the interval, including a missed reading.
      groups.set(key,{id,level,state:e.state,campaign:e.campaign,measured:e.measured,anchor:e.anchor,
        cpmChange:changes('cpm'),clickChange:changes('cpulc'),spend:snap?.spend,cpm:snap?.cpm,cpulc:snap?.cpulc,valid});
    }
    recent.push(row);
  }
  for(const g of groups.values()){
    const end=latest[g.id];
    if(g.valid && end && end.anchor===g.anchor && end.at>g.measured && end.spend>g.spend)
      gaps.push({...g,delta:end.spend-g.spend,closed:false});
  }
  const byState={};
  for(const state of new Set(gaps.map(g=>g.state))){
    const rows=gaps.filter(g=>g.state===state && g.level==='adset');
    const bands=bucketStats(rows);
    byState[state]=bands;
  }
  return {recent:recent.reverse(),gaps,byState};
}

export function byCostTrend(gaps){
  const results=[];
  for(const [field,label] of [['cpmChange','CPM'],['clickChange','Cost per unique link click']]){
    const known=gaps.filter(g=>Number.isFinite(g[field]));
    const up=bucketStats(known.filter(g=>g[field]>=0.199999))[0];
    const stable=bucketStats(known.filter(g=>Math.abs(g[field])<0.100001))[0];
    if(up?.n>=30 && stable?.n>=30) results.push({label,up,stable});
  }
  return results;
}

export function researchFinding(bands,state,trends=[]){
  const trend=trends.find(({up,stable})=>Math.min(up.entities,stable.entities)>=10 && (up.high<stable.low||up.low>stable.high));
  if(trend){
    const {up,stable,label}=trend;
    return state+' ? '+label+' at the previous lead. When it rose 20% or more from the reading before that, '+up.hits+' of '+up.n+' gaps had another lead within $100. With less than 10% movement, '+stable.hits+' of '+stable.n+' did. Observational only. These are cumulative readings.';
  }
  const reliable=b=>b.n>=30&&b.entities>=10;
  if(!bands?.length || !reliable(bands[0])) return null;
  const first=bands[0];
  const later=bands.slice(1).find(b=>reliable(b)&&(b.high<first.low||b.low>first.high));
  if(!later)return null;
  const rate=b=>b.hits+'/'+b.n+' ('+Math.round(b.rate*100)+'%)';
  return state+' ad sets over 90 days. Another lead arrived within the first $100 in '+rate(first)+
    ' observed gaps. After $'+later.start+' without a lead, '+rate(later)+' had one within the next $100. '+
    'Estimated from reported spend. Incomplete bands excluded. This is a pattern to review, not a pause rule.';
}
