import { Allowance } from './MvaHealth.jsx';

const usd = new Intl.NumberFormat('en-US', {style:'currency',currency:'USD'});
const cost = value => value == null ? '—' : usd.format(value);

function stateSummary(state) {
  if (!state) return '';
  if (!state.complete) return '5D totals incomplete · no state adjustment';
  const current = state.leads ? cost(state.cpl) + ' CPL' : 'No attributed leads';
  if (!state.goal) return '5D ' + current + ' · state goal not set';
  const delta = state.gap == null ? '' : state.gap === 0 ? ' · on goal' : ' · ' + Math.abs(state.gap * 100).toFixed(1) + '% ' +
    (state.gap > 0 ? 'above goal' : 'below goal');
  return '5D ' + current + ' vs ' + cost(state.goal) + ' goal' + delta;
}

export function StateSummary({ state }) {
  return <small>{stateSummary(state)}</small>;
}

export default function DecisionWhy({ row, ad, partial }) {
  const { d5, d3 } = row.windows || {};
  const state = row.stateReview;
  const stats = w => !w || w.spend == null ? 'Data unavailable' : cost(w.spend) + ' spent · ' + w.hyrosLeads + ' Hyros leads' +
    (w.hyrosLeads ? ' · ' + cost(w.cpl) + ' CPL' : '');
  const adjusted = row.stateAdjusted;
  return <details className="mv-why" onClick={e => e.stopPropagation()}>
    <summary>{ad ? 'Why this ad set recommendation?' : 'Why ' + row.action + '?'}{adjusted && ' · State adjustment'}</summary>
    <div>
      {ad && <p>This recommendation applies to the parent ad set. Ad 5D · {stats(ad.windows?.d5)}.</p>}
      {partial ? <p>Hyros is still loading. Wait for a complete lead count before acting.</p> : <>
        <p><b>{row.state || 'Default'} goal {cost(row.goal)}</b> · {row.proven ? 'Proven' : 'Unproven'} ad set</p>
        <p>5D · {stats(d5)}<br/>3D · {stats(d3)}</p>
        <p>{row.reason}</p>
        <Allowance row={row}/>
        {d5?.spend != null && d5.hyrosLeads != null && <p>One more lead at current spend would put 5D CPL at {cost(d5.spend/(d5.hyrosLeads+1))}.</p>}
        {row.recoverySample?.n > 0 && <p>Of {row.recoverySample.n} similar ad sets with no detected edit, {row.recoverySample.arrived} received another lead in 24h and {row.recoverySample.recovered} were back on goal by the next review after 24h.</p>}
        {state && <p>{row.state} · {stateSummary(state)}. {adjusted
          ? 'Without this adjustment the call was ' + row.baseAction + '.'
          : 'State performance did not change this call.'}</p>}
      </>}
    </div>
  </details>;
}
