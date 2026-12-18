import LeadTiming from './MvaLeadTiming.jsx';
import DecisionWhy, { StateSummary } from './MvaDecisionWhy.jsx';
import { WithFeedbackMenu } from './AdFeedbackMenu.jsx';
import { Fragment, useEffect, useRef, useState } from 'react';
import { actionCounts, totalsFor, accountName, campaignAllStatus, groupByAccountCampaign } from './mvaLayout.js';
import { actions, threeDayWatch, reconcileCampaign, changes, changeTypes, colors, readPref, remember } from './mvaReview.js';
import { rowPartial } from './mvaHyros.js';
import { formatPt } from './mvaFreshness.js';
import './mvaReview.css';

const dollars = n => n == null ? '—' : '$' + Math.round(n).toLocaleString('en-US');
const actionColor = action => colors[actions.indexOf(action)];
const goalColor = (n, goal) => n == null || !goal ? 'var(--text-muted)' : n <= goal ? '#82d9a2' : '#fb9292';
const periods = ['d5', 'd3', 'd30'];

const exact = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
function CampaignBreakdown({ campaign, doc, rows, partial }) {
  const whole = campaignAllStatus(doc, campaign.campaignId);
  const live = totalsFor(rows.filter(row => row.campaignId === campaign.campaignId
    && (row.accountId || '') === campaign.accountId));
  const ready = !partial && doc?.stateTotals?.complete === true && periods.every(k => whole?.[k]);
  const breakdown = periods.map(k => {
    const shown = campaign.totals[k];
    const all = ready ? whole[k] : null;
    return { k, shown, all, ...reconcileCampaign(shown, live[k], all) };
  });
  const problem = breakdown.some(b => b.inconsistent);
  const gap = breakdown.some(b => b.outside);
  return <>
    <small>Shown CPL {periods.map(k => k.slice(1)+'D '+dollars(campaign.totals[k].cpl)).join(' · ')}
      {ready && ' / Whole campaign ' + periods.map(k => k.slice(1)+'D '+dollars(whole[k]?.cpl)).join(' · ')}</small>
    <details className="mv-reconcile">
      <summary>Spend & Hyros leads · {breakdown[0].shown.hyrosLeads} shown (5D)
        {ready && ' / ' + whole.d5.hyrosLeads + ' campaign'}
        {problem ? ' · Totals disagree' : gap ? ' · Campaign leads exceed live rows' : ''}
      </summary>
      {!ready && <p>Campaign comparison unavailable until both Meta and Hyros totals are complete.</p>}
      {breakdown.map(({ k, shown, all, hidden, outside, inconsistent }) => {
        const w = doc?.windows?.[k];
        const describe = x => exact.format(x.spend) + ' · ' + x.hyrosLeads + ' leads · ' +
          (x.cpl == null ? 'No CPL' : exact.format(x.cpl) + ' CPL');
        return <div key={k}>
          <b>{k.slice(1)}D {w && w.start + ' to ' + w.end + ' PT'}</b>
          <div>Shown · {describe(shown)}</div>
          {all && <div>Whole campaign · {describe(all)}</div>}
          {inconsistent ? <strong>Totals disagree. Verify the source before using campaign CPL.</strong> :
            <small>{hidden} leads in other live rows{all && ' · ' + outside + ' campaign leads not in live rows'}</small>}
        </div>;
      })}
      <small>Other live rows are excluded by filters or this view. Campaign totals can include paused or deleted ad sets. A difference alone does not identify its source. No extra leads are assigned to visible rows.</small>
    </details>
  </>;
}

function StateStrip({ byState, doc, selected, select }) {
  return <div className="mv-states" aria-label="State performance">
    {byState.states.map(s => {
      const goal = doc?.goals?.[s.state] ?? doc?.adsets?.find(r => r.state === s.state)?.goal ?? 300;
      const review = doc?.stateReviews?.[s.state];
      const a = s.d3.cpl, b = s.d5.cpl;
      const trend = a == null || b == null ? 'No trend' : a < b ? '↘ Improving' : a > b ? '↗ Worsening' : 'Stable';
      return <button key={s.state} aria-pressed={selected === s.state} onClick={() => select(s.state)}>
        <b>{s.state} · {dollars(goal)} goal</b> <small>{trend}</small>
        {review?.complete && review.gap != null && <small>{(100*review.gap).toFixed(1)}% vs goal / {review.tier}</small>}
        <span>{periods.map(k => <span key={k}>{k.slice(1)}D <strong style={{color:goalColor(s[k].cpl, goal)}}>{dollars(s[k].cpl)}</strong> </span>)}</span>
      </button>;
    })}
  </div>;
}

function Trend({ history, metric }) {
  const values = history.map(h => h[metric]);
  const max = Math.max(...values.filter(n => n != null), 1);
  return <div className="mv-trend"><small>5D {metric === 'cpl' ? 'CPL' : 'spend'} · {dollars(values.at(-1))}</small>
    <div>{history.map(h => <span key={h.at} title={formatPt(h.at) + ' · ' + dollars(h[metric])}
      style={{height:h[metric] == null ? 0 : Math.max(3, 100*h[metric]/max)+'%'}} />)}</div>
  </div>;
}

function Detail(props) {
  const { row, doc, audit, close, reviewed, toggle, DetailRows, hyros } = props;
  const ref = useRef(null);
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    const el = ref.current;
    el.showModal();
    return () => el.close();
  }, []);
  const days = Math.floor((Date.parse(doc.generatedAt) - Date.parse(row.createdTime))/86400000);
  const partial = rowPartial(row, hyros);
  const warning = !partial && threeDayWatch(row);
  const history = (row.reviewHistory || []).filter(h => h.d5).map(h => ({ at:h.at, ...h.d5 }));
  const calls = (audit?.calls || []).filter(c => c.entityId === row.id).slice(-10).reverse();
  const budget = row.dailyBudget;
  const scale = row.action.startsWith('Scale');
  const cut = row.action === 'Cut 20%';
  const account = String(row.accountId || '').replace(/^act_/, '');
  return <dialog ref={ref} className="mv-drawer" aria-label="Ad set details" onCancel={close}
    onClick={e => { if (e.target === ref.current && e.clientX < ref.current.getBoundingClientRect().left) close(); }}>
    <header><button onClick={close}>← Back</button>
      <button disabled={partial} aria-pressed={reviewed} onClick={toggle}>{reviewed ? '✓ Reviewed' : 'Mark reviewed'}</button>
    </header>
    <article>
      <small>{accountName(row.accountId)} / {row.campaignName}</small>
      <h2>{row.name}</h2><small>ID {row.id} · {row.state || 'No state'} · {Number.isFinite(days) ? days + ' days old' : 'Age unavailable'} · {row.proven == null ? 'History unavailable' : row.proven ? 'Proven' : 'Unproven'}</small>
      <section>
        <h3 style={{color:actionColor(row.action)}}>{row.action}{partial && ' · Hyros incomplete'}</h3>
        <p><strong>5D CPL {dollars(row.windows.d5.cpl)}</strong> · {dollars(row.windows.d5.spend)} spent · {row.windows.d5.hyrosLeads} Hyros leads</p>
        <p>{row.reason}</p>
        {row.stateReview && <p>{row.state} · <StateSummary state={row.stateReview}/>. {row.stateAdjusted ? "Changed from " + row.baseAction + " because of state CPL." : "No change to this call."}</p>}
        {row.version === 'v3.2-lead-watch' && !partial && <p>5D CPL with one more lead at current spend · {exact.format(row.windows.d5.spend / (row.windows.d5.hyrosLeads + 1))}</p>}
        <p>3D CPL {dollars(row.windows.d3.cpl)} · Goal {dollars(row.goal)} · {row.windows.d3.hyrosLeads} Hyros leads</p>
        {warning && <p>With one more 3D lead and no extra spend, CPL would be {exact.format(warning.nextCpl)} · {warning.recovers ? 'at or below goal' : 'still above goal'}.</p>}
        <p>{row.cbo ? 'Campaign' : 'Ad set'} budget · {budget ? dollars(budget) + ' daily' : row.lifetimeBudget ? dollars(row.lifetimeBudget) + ' lifetime' : 'Unavailable'}</p>
        {!partial && (scale || cut) && <p>{row.cbo && row.budgetWindow === 'closed' ? 'Recent campaign change. Review timing before another adjustment.' :
          (scale ? 'Maximum step +20%' : 'Suggested cut 20%') + (budget ? ' to ' + dollars(budget * (scale ? 1.2 : 0.8)) + '/day' : '')}
          {row.cbo && ' · Shared CBO budget. Review once for the whole campaign.'}</p>}
        {row.findings?.map((f,i) => <p key={i}>{f.text}</p>)}
        {/^\d+$/.test(account) && <a target="_blank" rel="noreferrer" href={'https://adsmanager.facebook.com/adsmanager/manage/adsets?act=' + account + '&selected_adset_ids=' + encodeURIComponent(row.id)}>Open in Meta Ads Manager ↗</a>}
      </section>
      <h3>Performance & feedback</h3>
      <button onClick={() => setExpanded(!expanded)}>{expanded ? 'Hide' : 'Show'} creatives ({row.ads?.length || 0})</button>
      <DetailRows rows={[row]} open={new Set(expanded ? [row.id] : [])} onToggle={() => setExpanded(!expanded)} hyros={hyros}/>
      <h3>Recent reviews</h3>
      {history.length > 1 ? <><small>{formatPt(history[0].at)} – {formatPt(history.at(-1).at)} · Missing CPL has no bar</small>
        <div className="mv-trends"><Trend history={history} metric="cpl"/><Trend history={history} metric="spend"/></div></> : <p>5D trends appear after two complete reviews.</p>}
      {calls.length ? calls.map(c => <p key={c.id}><small>{formatPt(c.predictedAt)}</small> · <b style={{color:actionColor(c.action)}}>{c.action}</b> · {c.inputs?.reason}</p>) : <p>No recorded calls yet.</p>}
    </article>
  </dialog>;
}

const defaults = { state:'', campaign:'', query:'', action:'', keep:false, grouped:true, pending:false };
const stateOf = r => r.state || 'No state';
const labels = ['Action', 'Ad set', 'State', '5D CPL', '5D spend', '5D leads', '3D CPL', '30D CPL', 'Goal', 'Reviewed'];
export default function ReviewBoard({ rows, doc, audit, byState, hyros, changing, sortControl, DetailRows }) {
  const [prefs, setPrefs] = useState(() => ({...defaults, ...readPref('filters', {})}));
  const [change, setChange] = useState('');
  const table = useRef(null);
  const [more, setMore] = useState(false);
  const [collapsed, setCollapsed] = useState([]);
  const [selected, select] = useState(null);
  const [marks, setMarks] = useState(() => readPref('marks', {}));
  const stamp = doc?.generatedAt;
  const reviewed = id => marks.at === stamp && !!marks.ids?.includes(id);
  function toggle(id) {
    const ids = new Set(marks.at === stamp ? marks.ids : []);
    if (ids.has(id)) ids.delete(id); else ids.add(id);
    const next = { at:stamp, ids:[...ids] };
    setMarks(next);
    remember('marks',next);
  }
  function update(patch) {
    if (table.current) table.current.scrollTop = 0;
    const next = {...prefs,...patch};
    setPrefs(next);
    remember('filters',next);
  }
  const states = [...new Set([...rows.map(stateOf),...byState.states.map(s => s.state)])].sort();
  const campaigns = new Map(rows.filter(r => !prefs.state || stateOf(r) === prefs.state).map(r => [r.campaignId,r.campaignName]));
  const query = prefs.query.trim().toLowerCase();
  const matching = rows.filter(r => (!prefs.state || stateOf(r) === prefs.state)
    && (!prefs.campaign || r.campaignId === prefs.campaign)
    && (!query || [r.id,r.name,r.campaignName,r.campaignId].some(x => String(x || '').toLowerCase().includes(query)))
    && (!prefs.pending || !reviewed(r.id)));
  const watchRows = matching.filter(r => !rowPartial(r,hyros) && threeDayWatch(r));
  const counts = actionCounts(matching);
  const changed = matching.filter(r => changes(r).length);
  const visible = changing ? changed.filter(r => !change || changes(r).includes(change))
    : prefs.action === '3D watch' ? watchRows : matching.filter(r => prefs.action ? r.action === prefs.action : prefs.keep || r.action !== 'Keep');
  const groups = groupByAccountCampaign(visible);
  const ids = groups.flatMap(g => g.campaigns.map(c => c.campaignId));
  const detail = rows.find(r => r.id === selected);
  const chooseState = state => update({ state, campaign:'' });
  function renderRow(row) {
    const { d3, d5 } = row.windows;
    const partial = rowPartial(row,hyros);
    const warning = !partial && threeDayWatch(row);
    return <tr key={row.id} className="mv-line" onClick={() => select(row.id)}>
      <td>{changing && <small>{row.previousAction} → </small>}<strong style={{color:actionColor(row.action)}}>{row.action}</strong>{partial && <small> · provisional</small>}</td>
      <td><WithFeedbackMenu row={row}><button onClick={() => select(row.id)}>{row.name}</button></WithFeedbackMenu>{row.leadSource === "reconstructed" && <small>Reconstructed leads</small>}
        {!prefs.grouped && <small>{row.campaignName}</small>}
        {row.leadMismatch && <small>Lead mismatch</small>}
        {row.stateAdjusted && <small>State CPL changed {row.baseAction} to {row.action}</small>}
        {!partial && row.guidance && ['Watch','Cut 20%','Kill'].includes(row.action) && <small className="mh-room">{row.guidance.advice!==row.action && row.guidance.advice+' / '}{row.guidance.left<0 ? row.guidance.needed+' leads needed' : '$'+row.guidance.left.toFixed(2)+' left'}{row.guidance.urgent && ' / Review now'}</small>}
        {!partial && <LeadTiming timing={row.leadWatch} blind={row.action!=='Watch'}/>}
        {!partial && row.preference && <small style={{color:"#93c5fd"}}>Your cards ? {row.preference.choice} ({row.preference.n}/{row.preference.total} similar sets)</small>}
        <DecisionWhy row={row} partial={partial}/>
      </td>
      <td>{stateOf(row)}</td>
      <td data-label="5D CPL" style={{color:goalColor(d5.cpl,row.goal)}}><strong>{dollars(d5.cpl)}</strong></td>
      <td data-label="5D spend">{dollars(d5.spend)}</td>
      <td data-label="5D leads">{d5.hyrosLeads}</td>
      <td data-label="3D CPL" style={{color:goalColor(d3.cpl,row.goal)}}>{warning && !d3.hyrosLeads ? "0 leads" : dollars(d3.cpl)}
        {warning && <small className="mv-next" style={{color:warning.recovers ? '#f6c660' : '#fb9292'}}
          title="3D CPL with one more Hyros lead at current spend">+1 → {exact.format(warning.nextCpl)}</small>}
      </td>
      <td data-label="30D CPL" style={{color:goalColor(row.windows.d30.cpl,row.goal)}}>{dollars(row.windows.d30.cpl)}</td>
      <td data-label="Goal">{dollars(row.goal)}</td>
      <td onClick={e => e.stopPropagation()}><input type="checkbox" aria-label={'Reviewed ' + row.name} disabled={partial} checked={reviewed(row.id)} onChange={() => toggle(row.id)}/></td>
    </tr>;
  }
  return <div className="mv-board">
    <small>5D · {doc?.windows?.d5 ? doc.windows.d5.start + " to " + doc.windows.d5.end + " PT" : "Today and the previous four days in Pacific time"} · Today is partial</small>
    {changing ? <>
      <h2>Changed since last run · {changed.length}</h2>
      <small>{doc?.comparedAt ? 'Compared with ' + formatPt(doc.comparedAt) : 'Waiting for a previous run with the same rules.'} Only ad sets ready in both runs count. Watch outcomes overlap the action counts.</small>
      <div className="mv-cards">{changeTypes.map((type,i) => <button key={type} style={{'--accent':colors[[0,1,2,4,3,0][i]]}}
        aria-pressed={change === type} onClick={() => { table.current.scrollTop = 0; setChange(change === type ? '' : type); }}>
        {type}<b>{changed.filter(r => changes(r).includes(type)).length}</b></button>)}</div>
    </> : <>
      <div className="mv-cards">{actions.map((action,i) => <button key={action} style={{'--accent':colors[i]}}
        aria-pressed={prefs.action === action} onClick={() => update({ action:prefs.action === action ? '' : action })}>
        {action}<b>{counts[action]}</b></button>)}</div>
      <div className="mv-watch">
        <button aria-pressed={prefs.action === '3D watch'} onClick={() => update({ action:prefs.action === '3D watch' ? '' : '3D watch' })}>3D watch ({watchRows.length})</button>
        <small>+1 shows 3D CPL with one more lead at current spend. Red means still above goal. {doc?.ruleVersion === 'v3.2-lead-watch' ? '3D and 5D hard limits override recovery and morning holds.' : 'Waiting for the five-day scoring refresh.'}</small>
      </div>
      <small>{byState.source === 'all' ? 'Whole-account' : 'Live'} CPL by state · 3D vs 5D · {byState.complete && !hyros.partial ? 'Select a state to filter' : 'Partial totals'}</small>
      <StateStrip byState={byState} doc={doc} selected={prefs.state} select={s => chooseState(s === prefs.state ? '' : s)} />
    </>}
    <div className="mv-scroll" key={String(changing)}>
      <div className="mv-tools" data-expanded={more}>
        <input type="search" aria-label="Search ad sets" placeholder="Ad set, campaign or ID" value={prefs.query} onChange={e => update({ query:e.target.value })}/>
        <button className="mv-more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? "Done" : "Filters"} ({visible.length})</button>
        <select aria-label="State" value={prefs.state} onChange={e => chooseState(e.target.value)}>
          <option value="">All states</option>{prefs.state && !states.includes(prefs.state) && <option value={prefs.state}>{prefs.state}</option>}{states.map(s => <option key={s}>{s}</option>)}
        </select>
        <select aria-label="Campaign" value={prefs.campaign} onChange={e => update({campaign:e.target.value})}>
          <option value="">All campaigns</option>{prefs.campaign && !campaigns.has(prefs.campaign) && <option value={prefs.campaign}>Unavailable campaign</option>}{[...campaigns].map(([id,name]) => <option key={id} value={id}>{name || id}</option>)}
        </select>
        {sortControl}
        <button aria-pressed={!prefs.grouped} onClick={() => update({grouped:!prefs.grouped})}>{prefs.grouped ? 'Flat list' : 'Group by campaign'}</button>
        {prefs.grouped && <><button onClick={() => setCollapsed(ids)}>Collapse all</button><button onClick={() => setCollapsed([])}>Expand all</button></>}
        {!changing && <label><input type="checkbox" checked={prefs.keep} onChange={() => update({keep:!prefs.keep,action:''})}/> Show Keep</label>}
        <label title="Review marks are saved on this browser for the current run"><input type="checkbox" checked={prefs.pending} onChange={() => update({pending:!prefs.pending})}/> Unreviewed</label>
        <button onClick={() => { update(defaults); setChange(''); setCollapsed([]); }}>Reset filters</button>
        <small>{visible.length} of {rows.length} · {(changing ? change : prefs.action) || (changing ? 'All changes' : prefs.keep ? 'All actions' : 'Keep hidden')} · Reviews saved on this browser for this run</small>
      </div>
      <div className="mv-data" ref={table} tabIndex={0} aria-label="Recommendations">
        <table><thead><tr>{labels.map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{!prefs.grouped ? visible.map(renderRow) : groups.map(g => <Fragment key={g.accountId || g.name}>
            <tr className="mv-account"><th colSpan={10}>{g.name} · {g.adsetCount}</th></tr>
            {g.campaigns.map(c => {
              const id = c.campaignId;
              const shut = collapsed.includes(id);
              return <Fragment key={id}><tr className="mv-group"><th colSpan={10}>
                <button aria-expanded={!shut} onClick={() => setCollapsed(shut ? collapsed.filter(x => x !== id) : [...collapsed,id])}>
                  {shut ? '▸' : '▾'} {c.campaignName} · {c.rows.length}
                  {actions.filter(a => c.counts[a]).map(a => <span key={a} style={{color:actionColor(a)}}> · {c.counts[a]} {a}</span>)}
                </button>
                {!shut && <CampaignBreakdown campaign={c} rows={rows} doc={doc} partial={hyros.partial}/> }
              </th></tr>{!shut && c.rows.map(renderRow)}</Fragment>;
            })}
          </Fragment>)}</tbody>
        </table>
        {!visible.length && <p>{changing ? 'No matching changes.' : 'No matching ad sets. Try showing Keep or resetting filters.'}</p>}
      </div>
    </div>
    {detail && <Detail row={detail} doc={doc} audit={audit} close={() => select(null)} reviewed={reviewed(detail.id)}
      toggle={() => toggle(detail.id)} DetailRows={DetailRows} hyros={hyros}/>}
  </div>;
}
