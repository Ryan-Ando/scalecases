const rate = (a,b) => b ? Math.round(100*a/b)+'% ('+a+'/'+b+')' : '—';

export default function RecoveryLab({study, unavailable}) {
  const groups = Object.entries(study?.groups || {});
  const cohorts = Object.entries(study?.evidence || {}).sort(([a],[b])=>a.localeCompare(b));
  const skipped = Object.entries(study?.excluded || {});
  return <section className="mv-recovery">
    <h2>Can one more lead bring CPL back to goal?</h2>
    <p>Last 90 days · Watch, Cut 20% and Kill recommendations · {study?.pending || 0} awaiting follow-up</p>
    {unavailable && <p>Latest study update unavailable. Showing prior observations.</p>}
    {!groups.length ? <p>Waiting for complete next-day observations. Early Kills based on state performance stay locked until there is enough evidence.</p> :
      <div><table><thead><tr><th>First day</th><th>New lead in 24h</th><th>Recovered</th><th>Avg. spend to lead check</th><th>Still on goal at day 3</th></tr></thead>
      <tbody>{groups.map(([key,g])=><tr key={key}><th>{key}</th><td>{rate(g.arrived,g.n)}</td><td>{rate(g.recovered,g.n)}</td><td>{g.firstMeasured ? '$'+(g.firstSpend/g.firstMeasured).toFixed(2) : '—'}</td><td>{rate(g.sustained,g.checked)}</td></tr>)}</tbody></table></div>}
    <p>Recovery requires a new lead within 24 hours and five-day CPL at or below goal at the next check (24–28 hours). Spend runs through the first check showing the lead. Day 3 covers recoveries checked again. Later edits can affect results. These comparisons cannot establish cause.</p>
    {!!skipped.length && <p>Excluded from comparisons · {skipped.map(([k,v])=>k+' '+v).join(' · ')}</p>}
    <h3>When state performance changes a call</h3>
    <p>With complete data and at least five state leads, 10% above goal can move a weak, unproven Watch to Cut 20%. At 25% above goal the cut can come sooner. Both 5D and 3D must be weak.</p>
    <p>After 1 PM Pacific, a severely weak set with 0–2 leads in a high-cost state can move from Watch to Kill only with 30+ comparable unchanged sets and a recovery upper bound below 25%. The 95% Wilson upper bound counts edited and missing cases as possible recoveries.</p>
    {!!cohorts.length && <div><table><thead><tr><th>State &amp; goal</th><th>State pressure</th><th>5D leads</th><th>One lead enough?</th><th>Weakness</th><th>Recovered unchanged</th><th>Excluded</th><th>Upper bound</th></tr></thead>
      <tbody>{cohorts.map(([key,g])=>{
        const [state,goal,tier,leads,one,severity] = key.split('/');
        return <tr key={key}><th>{state} ${goal}</th><td>{tier}</td><td>{leads}</td><td>{one==='5D+1'?'Yes':'No'}</td><td>{severity}</td><td>{rate(g.recovered,g.n)}</td><td>{g.excluded || 0}</td><td>{(100*g.upper).toFixed(1)}%</td></tr>;
      })}</tbody></table></div>}
  </section>;
}
