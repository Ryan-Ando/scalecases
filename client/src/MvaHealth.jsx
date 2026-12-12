import {useState} from 'react';

const usd = n => n==null ? '—' : n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
const cpl = (s,n) => n && s!=null ? usd(s/n) : s>0 && n===0 ? 'No leads' : '—';
const pct = (a,b) => a!=null && b>0 ? (a*100/b).toFixed(2)+'%' : '—';
const diff = x => usd(Math.abs(x))+(x>0?' over':x<0?' under':' on target');
const room = g => g.left<0 ? g.needed+' leads needed' : '$'+g.left.toFixed(2)+' left';
const eta = g => g.minutes===0 ? 'No room' : g.minutes ? g.minutes<60 ? g.minutes+' min' : (g.minutes/60).toFixed(1)+'h' : '—';

function Grid({labels,rows}) {
  return rows.length ? <div className="mh-scroll"><table><thead><tr>{labels.map(l=><th key={l}>{l}</th>)}</tr></thead>
    <tbody>{rows.map((r,i)=><tr key={i}>{r.map((v,j)=><td key={j}>{v}</td>)}</tr>)}</tbody></table></div> : <p>No eligible observations yet.</p>;
}

export function Allowance({row}) {
  const g=row.guidance;
  const sample=row.recoverySample;
  if (!g) return null;
  return <>
    <p><b>{g.advice}</b> · {room(g)} at the current 5D goal. Estimated time left {eta(g)} at {usd(g.pace)}/hour ({g.recent?'recent spend':'3D average'}). About {usd(g.forecast)} by the next scheduled check.</p>
    {sample?.costCases>0 && <p>In {sample.costCases} comparable unchanged sets, {sample.within} had a new lead observed within the allowance. Additional spend {usd(sample.extraSpend)} for {sample.extraLeads} leads ({cpl(sample.extraSpend,sample.extraLeads)}). {sample.costCases<30 && 'Early sample.'}</p>}
    {g.advice==='Restrict' && <p>Review before the next check. {row.cbo?'Check the shared budget once and isolate weak sets.':'Limit additional spend and reassess at the allowance.'}</p>}
    {g.advice==='Protect' && <p>Proven history supports holding. Recheck before scaling.</p>}
    {g.warning && <p>Check traffic quality and tracking. {row.windows.d5.clicks} link clicks and {row.windows.d5.hyrosLeads} Hyros leads in 5D.</p>}
  </>;
}

export default function Health({doc}) {
  const [selected,choose]=useState('CA');
  const states=doc?.health?.states || [];
  const s=states.find(x=>x.state===selected) || states[0];
  if (!s) return <p>State Health needs a complete Meta and Hyros review. No recommendations available for this snapshot.</p>;
  const rows=doc.adsets.filter(r=>r.state===s.state && r.guidance && !r.alreadyOff);
  const stressed=rows.filter(r=>['Watch','Kill','Cut 20%'].includes(r.action)).sort((a,b)=>Number(b.guidance.urgent)-Number(a.guidance.urgent) || b.guidance.forecast-a.guidance.forecast);
  const f=s.f;
  const flagged=rows.filter(r=>r.guidance.warning);
  return <section className="mh">
    <div className="mh-picks">{states.map(t=><button key={t.state} aria-pressed={s===t} onClick={()=>choose(t.state)}>
      <b>{t.state} · {cpl(t.spend,t.leads)}</b><small>{usd(t.goal)} goal · {diff(t.excess)}</small></button>)}</div>
    <h2>{s.state} · Five-day cost review</h2>
    <p>All campaigns · {usd(s.spend)} spent · {s.leads} Hyros leads · {diff(s.excess)} at {usd(s.goal)} per lead. This gap includes paused ads and is not an estimate of savings.</p>
    <div className="mh-stats">{[['Active proven',usd(s.proven)],['Active unproven',usd((f.spend||0)-s.proven)],['Weak sets · 5D',usd(s.risk)],['At risk by next check',usd(s.exposure)],['At or past limit by check',s.urgent]].map(([k,v])=><div key={k}>{k}<strong>{v}</strong></div>)}</div>
    <h3>Where the gap comes from</h3>
    <p>Ranked by spend minus goal × campaign leads. Unassigned state leads can reduce the state gap. Review a shared budget once. Reallocate only after confirming volume and budget timing.</p>
    <Grid labels={['Campaign','Budget','5D spend','5D leads','5D CPL','Gap','Active spend','Review']} rows={s.campaigns.map(c=>[<span key={c.id} title={c.id}>{c.name}</span>,c.shared?'CBO '+(c.budget?usd(c.budget)+'/d':''):c.active?'Ad set':'—',usd(c.spend),c.leads,cpl(c.spend,c.leads),diff(c.excess),usd(c.active),<b key="review">{c.call}</b>])}/>
    {s.transfer?.amount>0 && <p><b>Reallocation to review</b> / Move up to {usd(s.transfer.amount)} per day from {s.transfer.from} to {s.transfer.to} within the proposed cut. Confirm actual budgets and lead quality first.</p>}
    <h3>Active campaign comparison</h3>
    <Grid labels={['Budget type','Sets','Spend','Leads','CPL','Share of spend','Share of leads']} rows={s.mix.map(m=>[m.shared?'CBO':'Ad set',m.sets,usd(m.spend),m.hyrosLeads,cpl(m.spend,m.hyrosLeads),pct(m.spend,f.spend),pct(m.hyrosLeads,f.hyrosLeads)])}/>
    <h3>What to review before the next check</h3>
    <p>Room is the additional spend that still allows one lead to bring 5D CPL to goal. Restrict flags an unproven Watch weak in both windows with ≤20% of one goal left or likely to run out by the next check. Protect marks proven Watches. Estimates use recent same-day pace or the 3D average and assume the window stays fixed.</p>
    <Grid labels={['Ad set','Campaign','Review','Room','Time left','Pace / hr','Next check spend']} rows={stressed.map(r=>{const g=r.guidance;return [<span key={r.id} title={r.id}>{r.name}</span>,r.campaignName,<b key="advice">{g.advice}</b>,room(g),eta(g),usd(g.pace),usd(g.forecast)]})}/>
    <h3>Scaling candidates</h3>
    <Grid labels={['Ad set','Campaign','5D leads','5D CPL','Campaign guidance']} rows={rows.filter(r=>r.action.startsWith('Scale')).map(r=>[r.name,r.campaignName,r.windows.d5.hyrosLeads,usd(r.windows.d5.cpl),s.campaigns.find(c=>c.id===r.campaignId)?.call || 'Check totals'])}/>
    <h3>Click to lead · active sets only</h3>
    <Grid labels={['State','CPM','Link CTR','Cost / click','Clicks','Page views','Views / clicks','Leads','Leads / clicks']} rows={[s,...states.filter(t=>t!==s && ['CA','TX','FL','WA'].includes(t.state))].map(t=>{
      const a=t.f;return [t.state,a.impressions?usd(a.spend*1000/a.impressions):'—',pct(a.clicks,a.impressions),a.clicks?'$'+(a.spend/a.clicks).toFixed(2):'—',a.clicks??'—',a.landing??'—',pct(a.landing,a.clicks),a.hyrosLeads??'—',pct(a.hyrosLeads,a.clicks)];
    })}/>
    <p>Meta page views require coverage for all spending sets. Hyros leads and Meta clicks use different attribution. Ratios are diagnostic. Form starts, completions and qualified leads need a verified ad ID connection.</p>
    <h3>Traffic to investigate</h3>
    <p>At least 100 clicks, half a goal spent and either zero leads or a gap of at least half a goal. Check the page, tracking and traffic quality before drawing conclusions.</p>
    <Grid labels={['Ad set','Spend','Clicks','Page views','Hyros leads','Leads / clicks']} rows={flagged.map(r=>{const w=r.windows.d5;return [r.name,usd(w.spend),w.clicks,w.landing??'—',w.hyrosLeads,pct(w.hyrosLeads,w.clicks)]})}/>
  </section>;
}

export function Research({doc}) {
  const report=doc?.research;
  if (!report) return <p>Daily research is waiting for a complete review.</p>;
  return <section className="mh">
    <h2>Daily research · {report.day} PT</h2>
    <p>Latest complete review each day. Every row uses the rolling five-day window. Budget suggestions require manual review.</p>
    <Grid labels={['Day','State','CPL','Gap','Urgent','Largest overage','Review']} rows={report.daily.flatMap(d=>d.notes.map(n=>[d.day,n.state,usd(n.cpl),diff(n.excess),n.urgent,n.driver || '—',n.call || '—']))}/>
    <h3>Cost of waiting · 90 days</h3>
    <p>Includes spend even when zero leads arrived. Through the 24–28h check, grouped by state, goal, history, recommendation and observed edits. Within room counts leads first observed before the allowance ran out. Timing is approximate. Paused or incomplete cases are excluded.</p>
    <Grid labels={['Group','Cases','Extra spend','New leads','Extra CPL','Within room','Recovered','Vs goal']} rows={Object.entries(doc.recoveryStudy?.economics || {}).map(([k,g])=>[k,g.n,usd(g.spend),g.leads,cpl(g.spend,g.leads),pct(g.within,g.n),pct(g.recovered,g.n),diff(g.spend-g.goal*g.leads)])}/>
    <h3>Historical replay · 45 days</h3>
    <p>First Watch per ID weak in both windows. Tight means ≤20% of a goal left, including negative room. This tests the fixed threshold only. Observed 5D CPL after 24–36h can reflect edits and window changes. Missing sets count separately. This cannot predict savings from a cut.</p>
    <Grid labels={['State / history / room','Observed','Missing','Back on goal','Rate']} rows={Object.entries(report.replay).sort(([a],[b])=>a.localeCompare(b)).map(([k,g])=>[k,g.n,g.total-g.n,g.hit,pct(g.hit,g.n)])}/>
    <h3>Budget changes · 90 days</h3>
    <p>Three complete days on each side of a detected change. Shared budgets counted once. {report.pending} pending · {report.excluded} excluded for changes in membership, budget or missing reviews. Observational comparisons only.</p>
    <Grid labels={['Change','Cases','Before spend','Before CPL','After spend','After CPL']} rows={Object.entries(report.groups).map(([k,g])=>[k,g.n,usd(g.b),cpl(g.b,g.bl),usd(g.a),cpl(g.a,g.al)])}/>
    <details><summary>Possible duplicate creatives across campaigns and states</summary>
      <p>Up to 20 similar name groups ranked by states with 2+ leads at goal, then spend. Names suggest relationships only. Each ad ID keeps its own numbers.</p>
      <Grid labels={['Name family','Ad ID','State','Budget','Copy label','5D spend','Leads','CPL','Goal']} rows={report.creatives.flatMap(g=>g.items.map(a=>[g.name,a.id,a.state,a.cbo?'CBO':'Ad set',a.copy?'Yes':'—',usd(a.spend),a.leads,cpl(a.spend,a.leads),usd(a.goal)]))}/>
    </details>
  </section>;
}
