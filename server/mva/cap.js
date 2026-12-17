export const limitFor = state => state === 'FL' ? 300 : 600;
export const zeroLimit = state => state === 'FL' ? 125 : 270;

// No pooling across windows. Compare cents before rounding displayed CPL.
export function triggers(windows,state) {
  const hits=[];
  for(const days of [3,5]){
    const w=windows?.['d'+days];
    if(!Number.isFinite(w?.spend) || !Number.isSafeInteger(w.hyrosLeads)) continue;
    const {spend,hyrosLeads:leads}=w;
    const limit=leads===0 ? zeroLimit(state) : limitFor(state);
    const cents=Math.round(spend*100);
    if(leads===0 ? cents>=limit*100 : leads>=2 && cents>limit*100*leads)
      hits.push({days,leads,spend,limit});
  }
  return hits;
}
