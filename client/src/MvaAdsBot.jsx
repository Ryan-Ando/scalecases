import { Component, Fragment, useEffect, useMemo, useRef, useState } from 'react';
import MvaSparkline from './mvaSparkline.jsx';
import { describeFreshness, formatPt, pulledAt, relativeAge } from './mvaFreshness.js';
import { actionLabel, hyrosState, leadsThroughText, partialNote, rowPartial } from './mvaHyros.js';
import { campaignAllStatus, groupByAccountCampaign, stateTable } from './mvaLayout.js';
import { IDLE, refreshView, runRefreshFlow, updatedLine } from './mvaRefresh.js';
import { allStatesButton, allStatesRow, allStatesUpdated } from './mvaAllStates.js';

import { WithFeedbackMenu } from './AdFeedbackMenu.jsx';
import MvaHypotheses from './MvaHypotheses.jsx';
import { FBCC_NOTE, WEBSITE_LEADS_ONLY_LABEL, fbccCell, fbccStateCell, fbccTag, isWebsiteLeadsOnly } from './mvaFbcc.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const RANK = { Kill: 0, Watch: 1, Scale: 2, Keep: 3 };
const ACTIONS = ['Kill', 'Watch', 'Scale', 'Keep'];

function money(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return `$${Math.round(Number(value)).toLocaleString('en-US')}`;
}
function num(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return Math.round(Number(value)).toLocaleString('en-US');
}
function pct(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return `${Math.round(Number(value) * 1000) / 10}%`;
}

class Boundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (this.state.error) {
      return <div style={{ padding: 24, color: '#fb9292' }}>Mva Ads Bot failed to draw this view. The other tabs are unaffected.</div>;
    }
    return this.props.children;
  }
}

function Chip({ action, provisional = false }) {
  const color = action === 'Kill' ? '#fb9292' : action === 'Watch' ? '#f59e0b' : action === 'Scale' ? '#82d9a2' : '#a3afc0';
  const label = actionLabel(action, provisional);
  if (label === action) return <strong style={{ color }}>{action}</strong>;
  return (
    <strong style={{ color, opacity: 0.75 }} title="Hyros leads are still loading, so this Kill may change after the next refresh.">
      {label}
    </strong>
  );
}

const AMBER_NOTE = { color: '#f59e0b', border: '1px solid #f59e0b', borderRadius: 8, padding: '6px 10px', fontSize: 12, marginBottom: 8 };
const AMBER_TAG = { color: '#f59e0b', fontSize: 12, fontWeight: 400, marginLeft: 8 };

// Same amber treatment as the state table, for the campaign and ad set tables.
export function HyrosPartialNote({ state, testId = 'hyros-loading-tables' }) {
  const text = partialNote(state);
  if (!text) return null;
  return <p data-testid={testId} style={AMBER_NOTE}>{text}</p>;
}

const TONE = {
  neutral: { border: 'var(--border)', background: 'var(--surface)' },
  amber: { border: '#f59e0b', background: 'rgba(245, 158, 11, 0.1)' },
  red: { border: '#fb9292', background: 'rgba(251, 146, 146, 0.1)' },
};

export function FreshnessBanner({ status, dashboard, now }) {
  const view = describeFreshness({ status, dashboard, now });
  const tone = TONE[view.tone] || TONE.neutral;
  return (
    <div style={{
      border: `1px solid ${tone.border}`, background: tone.background, borderRadius: 8,
      padding: '10px 12px', marginBottom: 12, fontSize: 13,
    }}>
      {view.empty && <div>{view.headline}</div>}
      {view.lines.map(line => <div key={line}>{line}</div>)}
      {view.error && <div style={{ color: '#fb9292', marginTop: 4 }}>{view.error}</div>}
    </div>
  );
}

const WINDOWS = [['5D', 'd5'], ['3D', 'd3'], ['30D', 'd30']];

const CELL = { padding: 6, borderBottom: '1px solid var(--border)' };
// FB custom-conversion columns: display only, TX/FL only ("—" elsewhere). CA is website-leads-only:
// its 6 FB CC cells are one cell with the label "website leads only — not used for decisions".
// Never used for actions.
const WLO_STYLE = { color: '#fbbf24', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' };

// The visible CA label (exact text from Levi, Dec 10, 2026).
export function WebsiteLeadsOnlyLabel({ state = 'CA', inline = false }) {
  return (
    <span data-testid="ca-wlo-label" data-state={state} title="CA has no FB custom conversion, only FB Website Leads, which are untrusted. Hyros is the only lead source for decisions."
      style={inline ? { ...WLO_STYLE, marginLeft: 8 } : WLO_STYLE}>
      {WEBSITE_LEADS_ONLY_LABEL}
    </span>
  );
}

// The 6 FB CC cells (leads 5D/3D/30D, CPL 5D/3D/30D) of one ad set row, or one label cell for CA.
function FbccAdsetCells({ row }) {
  if (isWebsiteLeadsOnly(row.state) || isWebsiteLeadsOnly(row.fbcc?.state)) {
    return <td colSpan={FBCC_KEYS.length * 2} data-testid="fbcc-ca-wlo" style={{ ...FBCC_TD, textAlign: 'center' }}><WebsiteLeadsOnlyLabel /></td>;
  }
  return (
    <>
      {FBCC_KEYS.map(key => <td key={`l${key}`} style={FBCC_TD} title={FBCC_NOTE}>{fbccCell(row, key) ? num(fbccCell(row, key).leads) : '—'}</td>)}
      {FBCC_KEYS.map(key => <td key={`c${key}`} style={FBCC_TD} title={FBCC_NOTE}>{fbccCell(row, key) ? money(fbccCell(row, key).cpl) : '—'}</td>)}
    </>
  );
}
const FBCC_KEYS = ['d5', 'd3', 'd30'];
const FBCC_TD = { padding: 6, borderBottom: '1px solid var(--border)', color: '#93c5fd' };

function AdsetTableHead({ onSort }) {
  return (
    <thead>
      <tr>
        {[
          ['name', 'Ad set'], ['action', 'Action'],
          ['cpl5', 'CPL 5D'], ['cpl3', 'CPL 3D'], ['cpl30', 'CPL 30D'],
          ['leads5', 'Hyros leads 5D'], ['leads3', 'Hyros leads 3D'], ['meta', 'Meta leads 3D'], ['leads30', 'Hyros leads 30D'],
          ['fbccLeads5', 'FB CC leads 5D'], ['fbccLeads3', 'FB CC leads 3D'], ['fbccLeads30', 'FB CC leads 30D'],
          ['fbccCpl5', 'FB CC CPL 5D'], ['fbccCpl3', 'FB CC CPL 3D'], ['fbccCpl30', 'FB CC CPL 30D'],
          ['spend5', 'Spend 5D'], ['spend3', 'Spend 3D'], ['spend30', 'Spend 30D'],
          ['cpm', 'CPM'], ['cpulc', 'Cost / unique click'], ['hyrosRevenue', 'Hyros revenue'],
          ['velocity', 'Velocity'], ['ctrDecay', 'CTR decay'], ['hookRate', 'Hook rate'], ['state', 'State'],
        ].map(([key, label]) => (
          <th key={key} style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap', cursor: 'pointer' }}
            onClick={() => onSort(key)}>{label}</th>
        ))}
        <th style={{ textAlign: 'left', padding: 6, borderBottom: '1px solid var(--border)' }}>First 12h</th>
      </tr>
    </thead>
  );
}

// One campaign's ad set table. Same columns and row order as the old flat list.
export function AdsetTable({ rows, open, onToggle, onSort, hyros = null }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <AdsetTableHead onSort={onSort} />
        <tbody>
          {rows.map(row => (
            <Fragment key={row.id}>
              <tr onClick={() => onToggle(row.id)} style={{ cursor: 'pointer' }}>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>
                  <WithFeedbackMenu row={row}><div>{row.name}</div></WithFeedbackMenu>
                  <div style={{ color: 'var(--text-muted)' }}>{row.campaignName}{row.alreadyOff ? ' · already off' : ''}{row.leadMismatch ? ' · lead mismatch' : ''}{rowPartial(row, hyros) ? <span style={{ color: '#f59e0b' }}> · Hyros partial</span> : null}</div>
                  {fbccTag(row) && <div data-testid="fbcc-tag" title={fbccTag(row).title} style={{ color: fbccTag(row).tone === 'ok' ? '#93c5fd' : 'var(--text-muted)', fontSize: 11 }}>{fbccTag(row).text}</div>}
                </td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }} title={row.reason}><Chip action={row.action} provisional={rowPartial(row, hyros)} /></td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d5?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)', fontWeight: 700 }}>{money(row.windows?.d3?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d30?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d5?.hyrosLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d3?.hyrosLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d3?.metaLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d30?.hyrosLeads)}</td>
                <FbccAdsetCells row={row} />
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d5?.spend)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d3?.spend)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d30?.spend)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.cpm)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.cpulc)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.hyrosRevenue)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{row.velocity == null ? '—' : `${money(row.velocity)}/h`}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{row.ctrDecay == null ? '—' : row.ctrDecay.toFixed(2)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{pct(row.hookRate)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{row.state || '—'}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}><MvaSparkline points={row.sparkline} /></td>
              </tr>
              {open.has(row.id) && (row.ads || []).map(ad => (
                <tr key={ad.id} style={{ background: 'rgba(255,255,255,0.02)' }}>
                  <td style={{ padding: '6px 6px 6px 18px', borderBottom: '1px solid var(--border)' }}>
                    <WithFeedbackMenu row={row} ad={ad}>
                      {ad.creative?.url ? <a href={ad.creative.url} target="_blank" rel="noreferrer" style={{ color: '#82d9a2' }}>{ad.name}</a> : ad.name}
                    </WithFeedbackMenu>
                    {ad.leadMismatch ? <div style={{ color: '#f59e0b' }}>Meta leads {num(ad.windows?.d3?.metaLeads)} vs Hyros leads {num(ad.windows?.d3?.hyrosLeads)} · revenue {money(ad.hyrosRevenue)}</div> : null}
                  </td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }} />
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d5?.cpl)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d3?.cpl)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d30?.cpl)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(ad.windows?.d5?.hyrosLeads)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(ad.windows?.d3?.hyrosLeads)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(ad.windows?.d3?.metaLeads)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(ad.windows?.d30?.hyrosLeads)}</td>
                  {isWebsiteLeadsOnly(row.state)
                    ? <td colSpan={FBCC_KEYS.length * 2} data-testid="fbcc-ca-wlo" style={{ ...FBCC_TD, textAlign: 'center' }}><WebsiteLeadsOnlyLabel /></td>
                    : [...FBCC_KEYS, ...FBCC_KEYS].map((key, index) => <td key={`f${index}`} style={FBCC_TD}>—</td>)}
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d5?.spend)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d3?.spend)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d30?.spend)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d3?.cpm)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.windows?.d3?.cpulc)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(ad.hyrosRevenue)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>—</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{ad.ctrDecay == null ? '—' : ad.ctrDecay.toFixed(2)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{pct(ad.hookRate)}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{ad.state || row.state || '—'}</td>
                  <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}><MvaSparkline points={ad.sparkline} /></td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// "Cost per lead by state" table. Extracted unchanged except the CA row, which carries the
// label "website leads only — not used for decisions" next to the state name and in its FB CC cells.
export function StateTotalsTable({ byState, doc, totalsButton, totalsUpdated, allRow, refreshTotals }) {
  return (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                <th style={{ ...CELL, textAlign: 'left' }}>State</th>
                {WINDOWS.map(([label]) => ['CPL', 'Spend', 'Hyros leads'].map(metric => (
                  <th key={`${label}-${metric}`} style={{ ...CELL, textAlign: 'right', whiteSpace: 'nowrap' }}>{label} {metric}</th>
                )))}
                {WINDOWS.map(([label]) => ['FB CC leads', 'FB CC CPL'].map(metric => (
                  <th key={`${label}-${metric}`} title={FBCC_NOTE} style={{ ...CELL, textAlign: 'right', whiteSpace: 'nowrap', color: '#93c5fd' }}>{label} {metric}</th>
                )))}
              </tr>
            </thead>
            <tbody>
              {byState.states.map(item => {
                const all = item.state === 'All states';
                const cell = { ...CELL, textAlign: 'right', fontWeight: all ? 700 : 400 };
                return (
                  <tr key={item.state} style={all ? { background: 'var(--surface)' } : undefined}>
                    <td style={{ ...CELL, fontWeight: all ? 700 : 600 }}>
                      {item.state}
                      {isWebsiteLeadsOnly(item.state) && <WebsiteLeadsOnlyLabel state={item.state} inline />}
                    </td>
                    {WINDOWS.map(([, key]) => (
                      <Fragment key={key}>
                        <td style={{ ...cell, fontWeight: 700 }}>{money(item[key].cpl)}</td>
                        <td style={cell}>{money(item[key].spend)}</td>
                        <td style={cell}>
                          {num(item[key].hyrosLeads)}
                          {item[key].unattributedLeads > 0 && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> (incl. {num(item[key].unattributedLeads)} unattr.)</span>}
                        </td>
                      </Fragment>
                    ))}
                    {isWebsiteLeadsOnly(item.state)
                      ? <td colSpan={WINDOWS.length * 2} data-testid="fbcc-state-ca-wlo" style={{ ...cell, textAlign: 'center' }}><WebsiteLeadsOnlyLabel state={item.state} /></td>
                      : WINDOWS.map(([, key]) => {
                        const fb = fbccStateCell(doc, item.state, key);
                        return (
                          <Fragment key={`fb-${key}`}>
                            <td style={{ ...cell, color: '#93c5fd' }}>{fb ? num(fb.leads) : '—'}</td>
                            <td style={{ ...cell, color: '#93c5fd' }}>{fb ? money(fb.cpl) : '—'}</td>
                          </Fragment>
                        );
                      })}
                  </tr>
                );
              })}
            </tbody>
            <tbody data-testid="all-states-totals">
              <tr>
                <td colSpan={1 + WINDOWS.length * 5} style={{ ...CELL, paddingTop: 14, borderTop: '2px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      data-testid="refresh-totals"
                      onClick={() => refreshTotals(false)}
                      disabled={totalsButton.disabled}
                      aria-busy={totalsButton.busy}
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 12px', borderRadius: 6,
                        border: '1px solid #3b82f6', background: totalsButton.busy ? 'transparent' : '#2563eb', color: totalsButton.busy ? 'var(--text-muted)' : '#fff',
                        fontSize: 12, fontWeight: 600, cursor: totalsButton.disabled ? 'not-allowed' : 'pointer',
                      }}
                    >
                      {totalsButton.busy && <span aria-hidden="true" style={{ width: 10, height: 10, border: '2px solid var(--border)', borderTopColor: '#3b82f6', borderRadius: '50%', display: 'inline-block', animation: 'mva-spin 0.8s linear infinite' }} />}
                      {totalsButton.label}
                    </button>
                    <span data-testid="totals-updated" style={{ color: 'var(--text-muted)' }}>{totalsUpdated}</span>
                    <span style={{ color: 'var(--text-muted)' }}>· All-states totals come from their own refresh (all-status Meta spend, every Hyros lead), not the main Refresh data.</span>
                  </div>
                  {totalsButton.message && (
                    <div style={{ marginTop: 4, color: totalsButton.tone === 'error' ? '#ef4444' : (totalsButton.tone === 'warn' ? '#f59e0b' : 'var(--text-muted)') }}>{totalsButton.message}</div>
                  )}
                  {allRow.partial && (
                    <div style={{ marginTop: 4, color: '#f59e0b' }}>
                      Totals are partial{allRow.pending > 0 ? ` (${num(allRow.pending)} Hyros lead${allRow.pending === 1 ? '' : 's'} pending)` : ''}{allRow.unavailableAccounts.length ? `; missing accounts: ${allRow.unavailableAccounts.join(', ')}` : ''}. Press Refresh totals again to finish.
                    </div>
                  )}
                </td>
              </tr>
              <tr style={{ background: 'var(--surface)' }}>
                <td style={{ ...CELL, fontWeight: 700 }}>All states <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(separate refresh)</span></td>
                {WINDOWS.map(([, key]) => (
                  <Fragment key={key}>
                    <td style={{ ...CELL, textAlign: 'right', fontWeight: 700 }}>{allRow.refreshed ? money(allRow.row[key].cpl) : '—'}</td>
                    <td style={{ ...CELL, textAlign: 'right', fontWeight: 700 }}>{allRow.refreshed ? money(allRow.row[key].spend) : '—'}</td>
                    <td style={{ ...CELL, textAlign: 'right', fontWeight: 700 }}>
                      {allRow.refreshed ? num(allRow.row[key].hyrosLeads) : '—'}
                      {allRow.refreshed && allRow.row[key].unattributedLeads > 0 && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> (incl. {num(allRow.row[key].unattributedLeads)} unattr.)</span>}
                    </td>
                  </Fragment>
                ))}
                {/* FB CC is not part of the separate All-states refresh (kept independent of the main refresh). */}
                {WINDOWS.map(([, key]) => (
                  <Fragment key={`fb-all-${key}`}>
                    <td style={{ ...CELL, textAlign: 'right' }} title="FB CC leads are not in the separate All-states refresh.">—</td>
                    <td style={{ ...CELL, textAlign: 'right' }} title="FB CC leads are not in the separate All-states refresh.">—</td>
                  </Fragment>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
  );
}

export function MvaAdsBotView() {
  const [doc, setDoc] = useState(null);
  const [audit, setAudit] = useState(null);
  const [status, setStatus] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const [error, setError] = useState('');
  const [stateFilter, setStateFilter] = useState('all');
  const [campaignFilter, setCampaignFilter] = useState('all');
  const [actions, setActions] = useState(() => new Set(ACTIONS));
  const [open, setOpen] = useState(() => new Set());
  const [sort, setSort] = useState({ key: 'action', dir: 1 });
  const [flow, setFlow] = useState(IDLE);
  const flowActive = useRef(false);
  // The bottom All-states row: its own payload, refresh flow and lock, separate from the above.
  const [totalsDoc, setTotalsDoc] = useState(null);
  const [totalsFlow, setTotalsFlow] = useState(IDLE);
  const totalsActive = useRef(false);

  async function load() {
    try {
      const [dash, log, stamp] = await Promise.all([
        fetch(`${BASE}/api/mva/dashboard`).then(response => response.json()),
        fetch(`${BASE}/api/mva/audit`).then(response => response.json()),
        fetch(`${BASE}/api/mva/status`).then(response => response.json()).catch(() => null),
      ]);
      setDoc(dash);
      setAudit(log);
      setStatus(stamp);
      setError('');
    } catch (err) {
      setError(err.message || 'The dashboard could not be loaded.');
    } finally {
      setLoaded(true);
    }
  }

  async function loadTotals() {
    try {
      const response = await fetch(`${BASE}/api/mva/all-states`, { cache: 'no-store' });
      if (response.ok) setTotalsDoc(await response.json());
    } catch { /* the row keeps what it showed */ }
  }

  // "Refresh totals": POST /api/mva/all-states/refresh, poll GET /api/mva/all-states until it
  // stops, then re-read only that row. Never touches the main refresh or the dashboard.
  async function refreshTotals(follow = false) {
    if (totalsActive.current) return;
    totalsActive.current = true;
    try {
      await runRefreshFlow({
        follow,
        post: () => fetch(`${BASE}/api/mva/all-states/refresh`, { method: 'POST' }),
        getStatus: () => fetch(`${BASE}/api/mva/all-states`, { cache: 'no-store' }).then(response => {
          if (!response.ok) throw new Error(`status ${response.status}`);
          return response.json();
        }),
        reload: loadTotals,
        onChange: setTotalsFlow,
      });
    } finally {
      totalsActive.current = false;
    }
  }

  // Starts the server refresh (or, with follow, only waits for one that is already running),
  // polls /api/mva/status, then reloads the dashboard.
  async function refreshNow(follow = false) {
    if (flowActive.current) return;
    flowActive.current = true;
    try {
      await runRefreshFlow({
        follow,
        post: () => fetch(`${BASE}/api/mva/refresh`, { method: 'POST' }),
        getStatus: () => fetch(`${BASE}/api/mva/status`, { cache: 'no-store' }).then(response => {
          if (!response.ok) throw new Error(`status ${response.status}`);
          return response.json();
        }),
        reload: load,
        onChange: setFlow,
      });
    } finally {
      flowActive.current = false;
    }
  }

  useEffect(() => {
    load();
    loadTotals();
    const timer = setInterval(() => { load(); loadTotals(); }, 180000);
    const clock = setInterval(() => setNow(new Date()), 60000);
    return () => {
      clearInterval(timer);
      clearInterval(clock);
    };
  }, []);

  // A run started by the scheduler (or another browser) also disables the button until it ends.
  useEffect(() => {
    if (status?.running && !flowActive.current) refreshNow(true);
  }, [status?.running]);

  useEffect(() => {
    if (totalsDoc?.running && !totalsActive.current) refreshTotals(true);
  }, [totalsDoc?.running]);

  const adsets = useMemo(() => doc?.adsets || [], [doc]);
  const states = useMemo(() => [...new Set(adsets.map(row => row.state).filter(Boolean))].sort(), [adsets]);
  const campaigns = useMemo(() => {
    const rows = stateFilter === 'all' ? adsets : adsets.filter(row => row.state === stateFilter);
    return [...new Map(rows.map(row => [row.campaignId, row.campaignName || row.campaignId])).entries()];
  }, [adsets, stateFilter]);

  const visible = useMemo(() => {
    const rows = adsets.filter(row => (stateFilter === 'all' || row.state === stateFilter)
      && (campaignFilter === 'all' || row.campaignId === campaignFilter)
      && actions.has(row.action));
    const value = (row) => {
      if (sort.key === 'action') return RANK[row.action] ?? 9;
      if (sort.key === 'name') return row.name || '';
      if (sort.key === 'state') return row.state || '';
      const fields = {
        cpl5: ['d5', 'cpl'], cpl3: ['d3', 'cpl'], cpl30: ['d30', 'cpl'],
        leads5: ['d5', 'hyrosLeads'], leads3: ['d3', 'hyrosLeads'], leads30: ['d30', 'hyrosLeads'],
        spend5: ['d5', 'spend'], spend3: ['d3', 'spend'], spend30: ['d30', 'spend'],
        meta: ['d3', 'metaLeads'],
      };
      const fb = { fbccLeads5: ['d5', 'leads'], fbccLeads3: ['d3', 'leads'], fbccLeads30: ['d30', 'leads'], fbccCpl5: ['d5', 'cpl'], fbccCpl3: ['d3', 'cpl'], fbccCpl30: ['d30', 'cpl'] }[sort.key];
      if (fb) {
        const amount = fbccCell(row, fb[0])?.[fb[1]];
        return amount == null ? Infinity : amount;
      }
      if (fields[sort.key]) {
        const [windowKey, metric] = fields[sort.key];
        const amount = row.windows?.[windowKey]?.[metric];
        return amount == null ? Infinity : amount;
      }
      return row[sort.key] ?? -1;
    };
    return rows.slice().sort((a, b) => {
      const av = value(a);
      const bv = value(b);
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return cmp * sort.dir || String(a.name).localeCompare(String(b.name));
    });
  }, [adsets, stateFilter, campaignFilter, actions, sort]);

  function toggleAction(action) {
    setActions(current => {
      const next = new Set(current);
      if (next.has(action)) next.delete(action);
      else next.add(action);
      return next;
    });
  }

  const accountGroups = useMemo(() => groupByAccountCampaign(visible), [visible]);
  const byState = useMemo(() => stateTable(doc), [doc]);
  const hyros = useMemo(() => hyrosState(doc), [doc]);
  const leadsThrough = leadsThroughText(hyros, formatPt);
  const refresh = refreshView({ flow, status });
  const updated = updatedLine(pulledAt(status, doc), now, { formatPt, relativeAge });
  const allRow = allStatesRow(totalsDoc);
  const totalsButton = allStatesButton({ flow: totalsFlow, payload: totalsDoc });
  const totalsUpdated = allStatesUpdated(totalsDoc, now, { formatPt, relativeAge });

  const toggleRow = (id) => setOpen(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const changeSort = (key) => setSort(current => ({ key, dir: current.key === key ? -current.dir : 1 }));

  return (
    <div style={{ padding: 20, minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 12 }}>
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <h1 style={{ fontSize: 20, marginBottom: 4 }}>Mva Ads Bot</h1>
          <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
            Read only. The action uses the 3-day window. 5-day and 30-day numbers are context. Hyros leads are the cost-per-lead count.
          </div>
          <div data-testid="fbcc-note" style={{ color: '#93c5fd', fontSize: 12 }}>{FBCC_NOTE} FB CC columns show TX and FL only. CA: {WEBSITE_LEADS_ONLY_LABEL}.</div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, fontSize: 12 }}>
          <button
            type="button"
            data-testid="refresh-data"
            onClick={() => refreshNow(false)}
            disabled={refresh.disabled}
            aria-busy={refresh.busy}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 8, padding: '9px 16px', borderRadius: 8,
              border: '1px solid #3b82f6', background: refresh.busy ? 'transparent' : '#2563eb', color: refresh.busy ? 'var(--text-muted)' : '#fff',
              fontSize: 14, fontWeight: 600, cursor: refresh.disabled ? 'not-allowed' : 'pointer', opacity: refresh.disabled ? 0.8 : 1,
            }}
          >
            {refresh.busy && <span className="mva-spin" aria-hidden="true" style={{ width: 12, height: 12, border: '2px solid var(--border)', borderTopColor: '#3b82f6', borderRadius: '50%', display: 'inline-block', animation: 'mva-spin 0.8s linear infinite' }} />}
            {refresh.label}
          </button>
          <style>{'@keyframes mva-spin { to { transform: rotate(360deg); } }'}</style>
          {updated && <div style={{ color: 'var(--text-muted)' }}>{updated}</div>}
          {leadsThrough && <div data-testid="leads-through" style={{ color: hyros.partial ? '#f59e0b' : 'var(--text-muted)' }}>{leadsThrough}{hyros.partial ? ' · Hyros partial' : ''}</div>}
          {refresh.message && (
            <div role={refresh.tone === 'error' ? 'alert' : 'status'} style={{ maxWidth: 320, textAlign: 'right', color: refresh.tone === 'error' ? '#fb9292' : (refresh.tone === 'warn' ? '#f59e0b' : 'var(--text-muted)') }}>
              {refresh.message}
            </div>
          )}
        </div>
      </div>
      {loaded && <FreshnessBanner status={status} dashboard={doc} now={now} />}
      {error && <div style={{ color: '#fb9292', marginBottom: 12 }}>{error}</div>}
      {doc && doc.ready === false && <div style={{ color: 'var(--text-muted)', marginBottom: 12 }}>No snapshot yet. The scheduler publishes the first one between 7:00 and 23:00 Pacific.</div>}
      {(doc?.unavailableAccounts || []).length > 0 && (
        <div style={{ border: '1px solid #f59e0b', color: '#f59e0b', borderRadius: 8, padding: '8px 12px', marginBottom: 12, fontSize: 13 }}>
          {doc.unavailableAccounts.map(line => <div key={line}>{line}</div>)}
        </div>
      )}
      {doc?.rulesConfirmed && (!doc.rulesConfirmed.watch || !doc.rulesConfirmed.scale || !doc.rulesConfirmed.baseline) && (
        <div style={{ border: '1px solid #f59e0b', color: '#f59e0b', borderRadius: 8, padding: '8px 12px', marginBottom: 12, fontSize: 13 }}>
          Watch, Scale, and the early-life baseline bands are still unconfirmed. They are review labels, not budget changes.
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
        <select value={stateFilter} onChange={event => { setStateFilter(event.target.value); setCampaignFilter('all'); }} style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)' }}>
          <option value="all">All states</option>
          {states.map(state => <option key={state} value={state}>{state}</option>)}
        </select>
        <select value={campaignFilter} onChange={event => setCampaignFilter(event.target.value)} style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)', maxWidth: 280 }}>
          <option value="all">All campaigns</option>
          {campaigns.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        {ACTIONS.map(action => (
          <button key={action} type="button" onClick={() => toggleAction(action)} style={{
            border: '1px solid var(--border)', borderRadius: 8, padding: '6px 10px', cursor: 'pointer',
            background: actions.has(action) ? 'var(--surface)' : 'transparent', color: 'var(--text)',
          }}>{action}</button>
        ))}
      </div>

      {(doc?.baselineFlags || []).length > 0 && (
        <section style={{ marginBottom: 16, fontSize: 12 }}>
          <h2 style={{ fontSize: 15, marginBottom: 6 }}>Early-life baseline</h2>
          {doc.baselineFlags.map((flag, index) => (
            <div key={`${flag.adId}-${flag.metric}-${flag.scope}-${index}`} style={{ padding: '4px 0' }}>
              {flag.name} {flag.metric} is {flag.ratio.toFixed(2)}× the {flag.scope} median ({num(flag.value)} vs {num(flag.baseline)}, {flag.samples} prior ads).
            </div>
          ))}
        </section>
      )}

      {accountGroups.length > 0 && <HyrosPartialNote state={hyros} />}
      {accountGroups.map(account => (
        <section key={account.accountId || account.name} style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 17, marginBottom: 10, paddingBottom: 6, borderBottom: '2px solid var(--border)' }}>
            {account.name}
            <span style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 400, marginLeft: 8 }}>
              Live ad sets · {account.campaigns.length} campaign{account.campaigns.length === 1 ? '' : 's'} · {account.adsetCount} live ad set{account.adsetCount === 1 ? '' : 's'}
            </span>
            {hyros.partial && <span style={AMBER_TAG}>Hyros partial</span>}
          </h2>
          {account.campaigns.map(campaign => (
            <section key={campaign.campaignId} style={{ marginBottom: 16, border: '1px solid var(--border)', borderRadius: 8, padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'baseline' }}>
                <h3 style={{ fontSize: 15 }}>
                  {campaign.states.length > 0 && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{campaign.states.join(', ')} · </span>}
                  {campaign.campaignName}
                </h3>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {campaign.rows.length} live ad set{campaign.rows.length === 1 ? '' : 's'}:{' '}
                  {ACTIONS.filter(action => campaign.counts[action] > 0).map((action, index) => (
                    <span key={action}>{index > 0 ? ', ' : ''}<Chip action={action} provisional={hyros.partial} /> {campaign.counts[action]}</span>
                  ))}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 12, margin: '4px 0 2px' }}>
                <span style={{ color: 'var(--text-muted)', minWidth: 110 }}>Live ad sets</span>
                {WINDOWS.map(([label, key]) => (
                  <span key={key}>
                    <span style={{ color: 'var(--text-muted)' }}>{label}</span> CPL <strong>{money(campaign.totals[key].cpl)}</strong>
                    <span style={{ color: 'var(--text-muted)' }}>{' '}({money(campaign.totals[key].spend)} · {num(campaign.totals[key].hyrosLeads)} Hyros)</span>
                  </span>
                ))}
                {hyros.partial && <span style={{ color: '#f59e0b' }}>Hyros partial: leads low, CPL high</span>}
              </div>
              {(() => {
                const whole = campaignAllStatus(doc, campaign.campaignId);
                if (!whole) return <div style={{ marginBottom: 8 }} />;
                return (
                  <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 12, margin: '0 0 10px' }}>
                    <span style={{ color: 'var(--text-muted)', minWidth: 110 }}>Whole campaign</span>
                    {WINDOWS.map(([label, key]) => (
                      <span key={key}>
                        <span style={{ color: 'var(--text-muted)' }}>{label}</span> CPL <strong>{money(whole[key]?.cpl)}</strong>
                        <span style={{ color: 'var(--text-muted)' }}>{' '}({money(whole[key]?.spend)} · {num(whole[key]?.hyrosLeads)} Hyros)</span>
                      </span>
                    ))}
                  </div>
                );
              })()}
              <AdsetTable rows={campaign.rows} onSort={changeSort} open={open} onToggle={toggleRow} hyros={hyros} />
            </section>
          ))}
        </section>
      ))}
      {visible.length === 0 && loaded && doc && doc.ready !== false && (
        <div style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 16 }}>No ad sets match these filters.</div>
      )}


      <section style={{ marginTop: 16, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
        <h2 style={{ fontSize: 15, marginBottom: 4 }}>Cost per lead by state</h2>
        <p style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 8 }}>
          {byState.source === 'all'
            ? 'Whole-account totals: campaign-level spend for every campaign and ad set, paused ones included, divided by all Hyros leads in the window. Leads that cannot be tied to a campaign count in their Hyros state and are shown as unattr. The All-states row at the bottom has its own Refresh totals button and is not summed from these rows.'
            : 'Live ad sets only: this snapshot has no campaign-level totals yet, so paused ad sets are missing from these sums.'}
        </p>
        {byState.unavailableAccounts.length > 0 && (
          <p style={{ color: '#f59e0b', fontSize: 12, marginBottom: 8 }}>
            Missing accounts: {byState.unavailableAccounts.join(', ')}. Totals are low.
          </p>
        )}
        {leadsThrough && <p style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 8 }}>{leadsThrough}.</p>}
        {(byState.hyrosPartial || hyros.partial) && (
          <p data-testid="hyros-loading" style={{ color: '#f59e0b', border: '1px solid #f59e0b', borderRadius: 8, padding: '6px 10px', fontSize: 12, marginBottom: 8 }}>
            Hyros leads still loading{byState.hyrosPending > 0 ? ` (${num(byState.hyrosPending)} lead${byState.hyrosPending === 1 ? '' : 's'} pending)` : ''}. Hyros lead counts are low and CPL is too high until it finishes. It fills in over the next refreshes.
          </p>
        )}
        <StateTotalsTable byState={byState} doc={doc} totalsButton={totalsButton} totalsUpdated={totalsUpdated} allRow={allRow} refreshTotals={refreshTotals} />
        </section>

      <section style={{ marginTop: 16 }}>
        <h2 style={{ fontSize: 15, marginBottom: 6 }}>Self-audit</h2>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13, marginBottom: 8 }}>
          {ACTIONS.map(action => {
            const bucket = audit?.accuracy?.[action]?.d7;
            return <div key={action}><Chip action={action} /> day 7 {bucket?.resolved ? `${Math.round(bucket.rate * 100)}% of ${bucket.resolved}` : 'no resolved calls'}</div>;
          })}
        </div>
        <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>A new call is stored when the action changes. Day 1, day 3, and day 7 outcomes fill in after the fact.</div>
      </section>

      {/* Page footer, always last: unverified hypotheses about silent changes. Display only. */}
      <MvaHypotheses />
    </div>
  );
}

export default function MvaAdsBot() {
  return <Boundary><MvaAdsBotView /></Boundary>;
}
