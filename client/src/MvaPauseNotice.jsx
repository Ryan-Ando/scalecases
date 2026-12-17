import {formatPt} from './mvaFreshness.js';

export default function PauseNotice({events=[]}){
  if(!events.length) return null;
  const confirmed=events.filter(e=>e.status==='confirmed');
  const latest=new Map();
  for(const e of events) if(!latest.has(e.id)) latest.set(e.id,e);
  const unresolved=[...latest.values()].filter(e=>e.status!=='confirmed');
  const groups=new Map();
  for(const e of confirmed){
    if(!groups.has(e.campaignId)) groups.set(e.campaignId,[]);
    groups.get(e.campaignId).push(e);
  }
  return <section role="status" style={{padding:14,marginBottom:12,border:'1px solid #d99648',borderRadius:10,background:'#d9964810',overflowWrap:'anywhere'}}>
    {!!confirmed.length && <>
      <strong>Automatic ad set pauses · Last 7 days</strong>
      {[...groups].map(([id,items])=><details key={id} style={{marginTop:8}}>
        <summary style={{cursor:'pointer'}}>{items[0].campaignName || id} · {items.length} {items.length===1?'pause':'pauses'} · {formatPt(items[0].at)}</summary>
        {items.map(e=><p key={e.id+e.at} style={{margin:'6px 0 8px 16px',fontSize:13}}>
          {e.name} ? {formatPt(e.at)} ? {e.hits.map(h=>h.days+'D $'+h.spend.toFixed(2)+' spend, '+h.leads+' leads'+(h.leads?', $'+(h.spend/h.leads).toFixed(2)+' CPL':'')+' (limit $'+h.limit+')').join(' ? ')}
        </p>)}
      </details>)}
    </>}
    {!!unresolved.length && <div role="alert"><strong>Check Meta · Pause failed or unverified</strong>
      {unresolved.map(e=><div key={e.id}>{e.campaignName} · {e.name} · {e.status} · {formatPt(e.at)}</div>)}
    </div>}
  </section>;
}
