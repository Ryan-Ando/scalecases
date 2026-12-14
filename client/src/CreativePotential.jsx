import {useEffect,useRef} from 'react';
import {createPortal} from 'react-dom';
import './creativePotential.css';

const usd=x=>'$'+Math.round(x).toLocaleString('en-US');
const stats=b=>usd(b.spend)+' · '+b.leads+' leads'+(b.leads?' · '+usd(b.spend/b.leads)+' CPL':'');
const filters=['Hidden gems','Proven elsewhere','Underfunded tests','Worth revisiting'];
export function PotentialTools({states,target,mode,change,explain,reset}) {
  return <div className="cp-tools">
    <label>Test in <select aria-label="Test in" value={target} onChange={e=>change(e.target.value,mode)}>
      <option value="">Any state</option>
      {states.map(st=><option key={st}>{st}</option>)}
    </select></label>
    <label>Opportunity <select aria-label="Opportunity" value={mode} onChange={e=>change(target,e.target.value)}>
      <option value="">All ads</option>
      {filters.map(f=><option key={f}>{f}</option>)}
    </select></label>
    <button type="button" onClick={explain}>How scores work</button>
    {(target||mode) && <button type="button" onClick={reset}>Clear opportunity</button>}
    <small>{target?'Excludes '+target+' placements, including copies. ':''}Scores use historical performance across dates.</small>
  </div>;
}
export function Score({item,open}) {
  if(!item)return <span title="No recognized campaign state">—</span>;
  return <button type="button" className="cp-score" data-tone={item.score>=75?'good':item.score<40?'poor':'plain'}
    aria-label={'Explain potential for '+item.name} onClick={e=>{e.stopPropagation();open(item.name)}}>
    <b>{item.score}</b><span>{item.confidence}{item.focus?' · '+item.focus:''}</span></button>;
}
export function PotentialDialog({item,close,replay}) {
  const ref=useRef(null);
  useEffect(()=>{const d=ref.current;d.showModal();return ()=>d.close()},[]);
  return createPortal(<dialog ref={ref} className="cp-dialog" aria-label="Creative potential" onCancel={close} onClick={e=>{if(e.target===ref.current)close()}}>
    <div>
      <header><strong>Creative potential</strong><button type="button" onClick={close}>Close</button></header>
      {item && <>
        <h2>{item.name}</h2>
        <div className="cp-summary"><strong>{item.score} / 100</strong> {item.confidence} confidence
        {item.focus && <b>{item.score>=65?'Consider testing':'Review before testing'} in {item.focus}</b>}</div>
        <p>{item.tags.join(' · ') || 'No quick filter matches'}</p>
        <p>{stats(item.total)} for this row. {item.copies>0 && <>Including {item.copies} similar copy row(s), {stats(item.combined)}. </>}
        {item.failures} weak state test(s) across {item.tests} states for this variation and its copies.</p>
        <h3>How the score adds up</h3>
        <p>Start at 50. The final score stays between 0 and 100.</p>
        {Object.entries(item.parts).map(([k,v])=><div className="cp-line" key={k}>{k}<b>{v>0?'+':''}{v}</b></div>)}
        {!item.traffic && <small>Click metrics unavailable. No adjustment.</small>}
        <p>{item.recent.spend?'Family in the last 14 days of available daily records · '+stats(item.recent):'No recent daily family spend synced. Recency is neutral.'}</p>
        <h3>This row by state</h3>
        {[...item.by].map(([st,b])=><div className="cp-line" key={st}><b>{st} · {usd(item.goals[st]||300)} goal</b><span>{stats(b)}</span></div>)}
        <h3>Cousins · {item.matches.length}</h3>
        {!item.matches.length && <p>No other funded variation matched this name.</p>}
        {item.matches.map(({c,wins,weight})=><div key={c.key} className="cp-cousin">
          <b>{c.name}</b> {c.names.length>1 && ' + '+(c.names.length-1)+' copies'}
          <div>{stats(c.total)} · {wins} winning states</div>
          <small>{weight===1?'Same naming pattern':'Different format · lower weight'} · {[...c.by.keys()].join(', ')}</small>
          {item.focus && c.by.has(item.focus) && <div>{item.focus} · {stats(c.by.get(item.focus))}</div>}
        </div>)}
        <h3>States without a recorded placement</h3>
        <p>{item.available.join(' · ') || 'Already used in every tracked state.'}</p>
        <small>Suggested states use positive cousin evidence. Matches come from names and can be wrong. Check the creative before launching.</small>
      </>}
      <details open={!item}><summary>Scoring and opportunity filters</summary>
        <p>Potential ranks testing opportunities. A score of 80 does not mean an 80% success rate. Confidence measures the amount of evidence. Click the Potential heading to sort.</p>
        <p>Uses the displayed scoring source and synced Meta spend, including hidden history, independent of the displayed date range. Goals per lead are CA $300, FL $150, TX $400, WA $350 and $300 elsewhere. Spend divided by goal gives expected leads. We compare these with observed leads and reduce the influence of small samples.</p>
        <p>Cousins can add or subtract 35 points, individual and copy performance 25, test history 20, relative click rate and cost 10, and recent family results 10. A weak state test spent at least one goal and delivered under 75% of expected leads. The same concept in another format receives less weight.</p>
        <p><b>Hidden gems</b> · One or two states, a winning cousin, no weak tests and a score of at least 65.</p>
        <p><b>Proven elsewhere</b> · Two or more leads at goal in a state, on goal overall and at least one unused state.</p>
        <p><b>Underfunded tests</b> · Combined spend below half of one expected lead, including zero spend.</p>
        <p><b>Worth revisiting</b> · Previously won in a state, inactive with no recorded update for 60 days. Last update approximates last delivery.</p>
      </details>
      {!item && <><h3>Historical score check</h3>
        <p><b>Initial benchmark</b> ? Using Oct 18?Nov 14, 2026 Meta totals to rank tests in Nov 15?Dec 12, 7 of 15 tests scored 60?79 met goal versus 28 of 74 below 60. No 80+ tests qualified. This comparison used two 28-day snapshots without daily recency or manual merges. These small samples do not establish a success probability.</p>
        <h3>Your rolling check</h3>
        <p>Using synced daily records only, score before {replay.cutoff} and check the next 28 complete UTC dates for new state tests. A test needs one goal of spend or two leads. Success means CPL at goal or better. Coverage can be partial and only tests actually run are observable.</p>
        {replay.bins.map(b=><div key={b.label} className="cp-line">{b.label}<b>{b.n?b.wins+' of '+b.n+' on goal':'No eligible tests'}</b></div>)}
        <h3>What transferred to a new test?</h3>
        <p>Tests that reached goal after a prior win in another state or by a cousin. One test can contribute to multiple comparisons.</p>
        {replay.transfers.length ? replay.transfers.map(g=><div key={g.pair} className="cp-line">{g.pair}<b>{g.wins} of {g.n} on goal</b></div>) : <small>No qualifying pairs in synced daily history.</small>}
        <small>Results are descriptive. The weights are starting assumptions.</small></>}
    </div>
  </dialog>,document.body);
}
