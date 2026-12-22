import CaliforniaStudy from './CaliforniaStudy.jsx';
import LeadSnapshots from './LeadSnapshots.jsx';
import LeadTiming from './MvaLeadTiming.jsx';
import {useEffect,useState} from 'react';
import {useSpeechToText} from './useSpeechToText.js';
import {formatPt} from './mvaFreshness.js';

const money=n=>n==null?'—':'$'+n.toFixed(2);
const choices=['Kill','Cut 20%','Watch','Keep','Scale','Scale hard'];

function Example({card:c,save,busy}){
  const [answer,choose]=useState('');
  const [note,write]=useState('');
  const mic=useSpeechToText({getValue:()=>note,onChange:write,maxLength:600});
  return <>
    <div style={{marginTop:22,color:'#93c5fd'}}>{c.finding?'Research · What would you do with this evidence?':'Decision · What would you do?'}</div>
    <h3 style={{overflowWrap:'anywhere',margin:'8px 0'}}>{c.state} · {c.name}</h3>
    <small>Goal {money(c.goal)} · {c.proven?'Proven':'Unproven'} · {c.cbo?'Shared campaign budget':'Ad set budget'}</small>
    <div style={{overflowX:'auto'}}><table style={{minWidth:0,width:'100%',margin:'16px 0',textAlign:'right',fontVariantNumeric:'tabular-nums'}}>
      <thead><tr>{['Days','Spend','Leads','CPL'].map(label=><th key={label} style={{textAlign:'right'}}>{label}</th>)}</tr></thead>
      <tbody>{[5,3,30].map(days=>{
        const w=c['d'+days];
        return <tr key={days} style={{fontWeight:days===5?700:400,lineHeight:2}}>
          <td>{days}D</td><td>{money(w?.spend)}</td><td>{w?.hyrosLeads??'—'}</td><td>{money(w?.cpl)}</td>
        </tr>;
      })}</tbody>
    </table></div>
    <LeadTiming timing={c.leadWatch} blind={!answer || c.action!=='Watch'}/>
    <p>One more lead at current spend would bring 5D CPL to {money(c.d5.spend/(c.d5.hyrosLeads+1))}.</p>
    {c.finding && <p style={{padding:12,background:'#4285f51a',borderLeft:'3px solid #60a5fa'}}>{c.finding}</p>}
    {!answer?<><div className="fc-options">{choices.map(v=><button key={v} disabled={busy} onClick={()=>choose(v)}>{v}</button>)}</div>
      <button disabled={busy} onClick={()=>save('Skip')}>Skip for today</button></>:<>
      <section aria-live="polite">
        <h3>You chose {answer} · Bot chose {c.action}</h3>
        <p>{c.reason}</p>
        {c.preference && <p>You chose {c.preference.choice} on {c.preference.n} of {c.preference.total} similar ad sets.</p>}
      </section>
      <textarea aria-label="Optional reason" maxLength={600} rows={3} placeholder="Why? Optional note for review" style={{width:'100%',boxSizing:'border-box',padding:10}} value={mic.preview} readOnly={mic.listening} onChange={e=>write(e.target.value)}/>
      {mic.error && <p role="alert">{mic.error}</p>}
      <div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:8}}>
        {mic.supported && <button onClick={mic.toggle}>{mic.listening?'Stop dictation':'Dictate'}</button>}
        <button disabled={busy||mic.listening} onClick={()=>choose('')}>Change answer</button>
        <button disabled={busy||mic.listening} style={{background:'#2563eb',color:'white'}} onClick={()=>save(answer,note)}>{busy?'Saving…':'Save & next'}</button>
      </div>
    </>}
  </>;
}

export default function Flashcards({base,onSaved}){
  const [deck,set]=useState(null),[busy,lock]=useState(false),[error,fail]=useState('');
  async function request(choice,note){
    lock(true);fail('');
    try{
      const res=await fetch(base+'/api/mva/flashcards',choice?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:deck.card.id,choice,note})}:{cache:'no-store'});
      if(!res.ok) throw Error(res.status===409?'The snapshot changed. Reload for the current card.':'Could not confirm your progress. Reload to check.');
      set(await res.json());
      if(choice && choice!=='Skip') onSaved();
    }catch(e){fail(e.message)}finally{lock(false)}
  }
  useEffect(()=>{request()},[base]);
  return <section className="mv-flash" style={{maxWidth:620,margin:'22px auto',border:'1px solid var(--border)',borderRadius:16,padding:'clamp(14px,3vw,28px)',lineHeight:1.5}}>
    <style>{'.mv-flash table th,.mv-flash table td{padding:5px 3px;text-align:right;position:static;font-size:clamp(12px,3.3vw,15px)}.mv-flash button{cursor:pointer;background:transparent;color:inherit;border:1px solid var(--border);border-radius:9px;padding:10px 12px;font-weight:600}.mv-flash button:hover{border-color:#60a5fa}.mv-flash button:disabled{opacity:.55}.fc-options{display:grid;grid-template-columns:repeat(auto-fit,minmax(105px,1fr));gap:8px;margin:16px 0}'}</style>
    <strong>Daily practice · {deck?.completed||0} of 5</strong>
    <progress aria-label="Cards completed today" style={{width:'100%',display:'block',margin:'8px 0'}} max={5} value={deck?.completed||0}/>
    {deck && <small>{deck.total} saved · {deck.research} research cards · {deck.at && formatPt(deck.at)}</small>}
    {error && <p role="alert">{error} <button onClick={()=>request()}>Reload</button></p>}
    {deck?.card?<Example key={deck.card.id} card={deck.card} busy={busy} save={request}/>:deck?<p>{deck.completed>=5?'Done for today. New cards arrive after midnight Pacific.':'No fresh examples available. Try again after the next data refresh.'} <button onClick={()=>request()}>Check again</button></p>:busy?'Loading…':null}
    <CaliforniaStudy base={base}/>
    <LeadSnapshots base={base}/>
    {!!deck?.recentAnswers?.length && <details style={{marginTop:18,fontSize:13}}>
      <summary>Recent answers and notes</summary>
      {deck.recentAnswers.map(a=><p key={a.id} style={{overflowWrap:'anywhere'}}>{a.day} ? {a.name}<br/>You chose {a.choice} ? Bot chose {a.action}{a.note && <><br/>{a.note}</>}</p>)}
    </details>}
    <details style={{marginTop:22,fontSize:13}}><summary>How your answers help</summary>
      <p>About 7 in 10 cards ask for your judgment alone. The rest include research when enough data is available. Only saved choices teach preferences. Notes are saved for review. Skips and Meta edits have no vote.</p>
      <p>When at least three distinct comparable ad sets agree and represent 75% or more of your answers, the dashboard shows your preference beside the rule. Matching uses state, goal, rule, budget type, track record, lead count and recovery potential. Hard limits always stand. No ad changes are made.</p>
    </details>
  </section>;
}
