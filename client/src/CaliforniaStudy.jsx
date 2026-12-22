import {useState} from 'react';
import {formatPt} from './mvaFreshness.js';
const usd=n=>n==null?'—':n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
export default function CaliforniaStudy({base}){
  const [report,set]=useState(null);
  async function read(){
    try{
      const res=await fetch(base+'/api/mva/california-study',{cache:'no-store'});
      if(!res.ok)throw Error();
      set(await res.json());
    }catch{set({error:true})}
  }
  return <details style={{marginTop:18,fontSize:13}} onToggle={e=>{if(e.currentTarget.open)read()}}>
    <summary style={{cursor:'pointer',fontWeight:600}}>California · Where did the budget go?</summary>
    {!report?'Loading…':report.error?<button onClick={read}>Retry report</button>:<>
      <p>{formatPt(report.at)} · Goal {usd(report.goal)} · {report.complete?'All statuses':'Partial data'}</p>
      <p>Five days through today. The gap includes spend outside the current dashboard rows. A paused ad set can still have leads.</p>
      {report.rows.map(c=>{
        const gap=c.spend-c.visible, leads=c.hyrosLeads-c.activeLeads;
        const d=c.detail;
        return <section key={c.name+c.spend} style={{padding:'12px 0',borderTop:'1px solid var(--border)'}}>
          <strong>{c.name} · {c.type}</strong> · 30D CPL {usd(c.prior)}
          <table style={{width:'100%',minWidth:0,fontVariantNumeric:'tabular-nums'}}>
            <thead><tr><th>5 days</th><th>Spend</th><th>Leads</th><th>CPL</th></tr></thead>
            <tbody>{[['All',c.spend,c.hyrosLeads],['Visible',c.visible,c.activeLeads],['Gap',gap,leads]].map(([label,s,n])=>
              <tr key={label}><td>{label}</td><td>{usd(s)}</td><td>{n}</td><td>{usd(n>0?s/n:null)}</td></tr>)}</tbody>
          </table>
          {c.pace!=null&&<small>Daily spend {c.pace>=0?'+':''}{Math.round(c.pace*100)}% in the last 3 days vs. the preceding 2. CPL {usd(c.priorTwo)} to {usd(c.lastThree)}. Today is partial.</small>}
          {d?<><p>{d.zero} of {d.sets} spending sets had zero matched leads ({usd(d.zeroSpend)}). Unmatched spend {usd(d.unknown)}. Post reactions {d.reactions}.</p>
            <p>{d.winners} sets at goal with 3+ leads. {d.retained} had five consecutive daily readings at that level.</p>
            <small>{d.newSets} known new sets · Median spend at first observed lead {usd(d.median)} ({d.firstCount} timely snapshots)</small></>:<small>Waiting for matched ad set spend and Hyros data.</small>}
        </section>;
      })}
      <p>Same post first seen in ABO, then CBO · {report.atGoal} of {report.moved} matched CBO sets at goal in their latest five-day reading.</p>
      <small>Only single active ad matches by post ID qualify. Reactions are delivery metrics, not lifetime likes. These comparisons cannot establish cause.</small>
    </>}
  </details>;
}
