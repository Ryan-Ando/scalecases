import {addDays} from './time.js';

// The intervals all end today. A positive count followed by a shorter
// zero-count interval bounds the last lead without guessing missing dates.
export function leadWatch(counts,metrics,end,goal){
  if(!end || !(goal>0) || !(counts?.d30>0)) return null;
  const sum=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?a+b:null;
  const spans=[
    [1,counts.today,metrics.today?.spend],
    [2,counts.twoDays,sum(metrics.today?.spend,metrics.yesterday?.spend)],
    [3,counts.d3,metrics.d3?.spend],
    [4,sum(counts.d3===0?0:counts.today,counts.complete),sum(metrics.today?.spend,metrics.complete?.spend)],
    [5,counts.d5,metrics.d5?.spend],
    [14,counts.d14,metrics.d14?.spend],
    [30,counts.d30,metrics.d30?.spend]
  ];
  let days=0,spend=0,first=null,prior=0;
  for(const [n,leads,cost] of spans){
    if(!Number.isInteger(leads)) continue;
    if(leads<prior) return null;
    prior=leads;
    if(leads>0){ first??=n;continue; }
    if(!Number.isFinite(cost)||cost<0) continue;
    if(Math.round(cost*100)<Math.round(spend*100)) return null;
    days=n;
    spend=cost;
  }
  if(!first || (!days && first!==1)) return null;
  return {last:addDays(end,-days),earliest:addDays(end,1-first),days,
    spend:Math.round(spend*100)/100,flag:Math.round(spend*100)>=Math.round(goal*100)};
}

export function watchDecision(decision,watch){
  if(!watch?.flag || !['Keep','Scale','Scale hard','Watch'].includes(decision.action) || decision.rule==='data') return decision;
  return {...decision,action:'Watch',rule:'since-lead',
    reason:'Watch for another lead. Spend since the last lead day reached the $'+decision.goal+
      ' state goal. This flag cannot pause an ad set. Original call was '+decision.action+'. '+decision.reason};
}
