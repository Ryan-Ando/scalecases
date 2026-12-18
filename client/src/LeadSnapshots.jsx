import {useState,useEffect} from 'react';

const money=n=>n==null?'—':'$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const when=n=>new Date(n).toLocaleString('en-US',{timeZone:'America/Los_Angeles',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit'});
const pct=n=>Math.round(n*100)+'%';
export default function LeadSnapshots({base}){
  const [open,toggle]=useState(false),[campaign,choose]=useState(''),[level,change]=useState('adset');
  const [report,set]=useState(null),[error,fail]=useState(false),[version,retry]=useState(0);
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();
    let timer;
    set(null);fail(false);
    async function refresh(){
      try{
        const res=await fetch(base+'/api/mva/lead-snapshots?'+new URLSearchParams({campaign,level}),
          {cache:'no-store',signal:controller.signal});
        if(!res.ok)throw Error();
        const data=await res.json();
        if(!controller.signal.aborted){set(data);fail(false);}
      }catch{if(!controller.signal.aborted)fail(true);}
      if(!controller.signal.aborted)timer=setTimeout(refresh,60000);
    }
    refresh();
    return ()=>{controller.abort();clearTimeout(timer);};
  },[base,open,campaign,level,version]);
  return <details className="lead-study" style={{marginTop:20,paddingTop:12,borderTop:'1px solid var(--border)',fontSize:13}}
    onToggle={e=>toggle(e.currentTarget.open)}>
    <summary style={{cursor:'pointer',fontWeight:600}}>Lead snapshots · Spend between leads</summary>
    <style>{'.lead-study select{background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:7px;padding:7px;min-width:0;max-width:100%}.lead-study table{width:100%;min-width:0;font-variant-numeric:tabular-nums}.lead-study p{margin:9px 0}.lead-study small{color:var(--text-muted)}'}</style>
    <div style={{display:'flex',gap:6,marginTop:12,flexWrap:'wrap'}}>
      <select aria-label="Snapshot campaign" style={{flex:'1 1 210px'}} value={campaign} onChange={e=>choose(e.target.value)}>
        <option value="">All campaigns</option>
        {report?.campaigns.map(([id,name])=><option key={id} value={id}>{name||id} · {id.slice(-5)}</option>)}
      </select>
      <select aria-label="Measurement level" value={level} onChange={e=>change(e.target.value)}>
        <option value="adset">Ad set</option><option value="campaign">Campaign</option>
      </select>
    </div>
    {error && <p role="alert">Snapshot refresh failed. <button onClick={()=>retry(version+1)}>Retry</button></p>}
    {!report&&!error&&<p>Loading saved readings…</p>}
    {report&&<>
      <p><b>{report.timely} timely readings</b> · {report.measured-report.timely} delayed · {report.total-report.measured} without readings · Last 90 days</p>
      <small>Across all campaigns · {report.pending} pending · {report.failed} missed deliveries{report.through?' · Last reconciliation '+when(report.through)+' PT':''}</small>
      <h4>Chance of a lead in the next $100</h4>
      {!report.bands.length?<p>Collecting data. An interval starts with a measured lead and needs a subsequent lead or $100 of observed spend.</p>:
        <div style={{overflowX:'auto'}}><table>
          <thead><tr><th>Spent since lead</th><th>Hits / gaps</th><th>Rate</th><th>95% range</th></tr></thead>
          <tbody>{report.bands.map(b=><tr key={b.start}>
            <td>${b.start}</td><td>{b.hits} / {b.n}</td>
            <td>{b.n>=30?pct(b.rate):'Early'}</td><td>{b.n>=30?pct(b.low)+'–'+pct(b.high):'—'}</td>
          </tr>)}</tbody>
        </table></div>}
      <small>Each row includes gaps that reached that spend mark. An unfinished $100 band is excluded. Rates appear after 30 observations. Ranges are approximate because the same ads can recur.</small>
      {report.trends?.map(({label,up,stable})=><p key={label}><b>{label}</b> ? Another lead within $100 after a 20%+ rise in this cost at the prior lead: {pct(up.rate)} ({up.hits}/{up.n}). With less than 10% change: {pct(stable.rate)} ({stable.hits}/{stable.n}).</p>)}
      <h4>Latest qualifying leads · Pacific time</h4>
      <p>Meta totals from {report.start||'tracking start'} through each reading. Spend between leads is estimated. Same-reading pairs, delayed readings over 5 minutes and missing data are excluded from gap estimates.</p>
      {!report.records.length&&<p>Waiting for the first qualifying lead.</p>}
      {report.records.map((r,i)=>{
        const m=r[level];
        return <details key={r.at+'-'+r.adsetId+'-'+i} style={{borderTop:'1px solid var(--border)',padding:'9px 0',overflowWrap:'anywhere'}}>
          <summary style={{cursor:'pointer'}}>{r.state} · {when(r.at)} · <b>{m?(m.delta==null?'No comparable prior reading':money(m.delta)+' since prior lead'):r.source==='reconciled'?'History only':'Missing reading'}</b></summary>
          <p>{r.campaignName||r.campaignId}<br/>{r.name||r.adsetId}</p>
          {m&&<>
            <p>Read {when(r.measured)} PT · {Math.round((r.measured-r.at)/1000)}s delay</p>
            <p>Spend {money(m.spend)} · CPM {money(m.cpm)} · Cost per unique link click {money(m.cpulc)}</p>
            <small>{m.impressions??'—'} impressions · {m.unique??'—'} unique link clicks</small>
          </>}
        </details>;
      })}
    </>}
  </details>;
}
