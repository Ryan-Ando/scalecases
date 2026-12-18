export default function LeadTiming({timing:t,blind=false}){
  if(!t) return null;
  const exact=t.last===t.earliest;
  return <small style={{display:'block',lineHeight:1.5,whiteSpace:'normal',margin:'5px 0',color:t.flag&&!blind?'#f6c660':'var(--text-muted)'}}>
    {t.flag&&!blind && <b>Watch · </b>}Last lead {exact?(t.days===0?'today':t.last):t.earliest+' to '+t.last} PT
    {t.days>0 && <> · {exact?'':'at least '}${t.spend.toFixed(2)} spent since{exact?'':' (confirmed days)'}</>}
    {t.days===0 && <> · Same-day spend excluded</>}
  </small>;
}
