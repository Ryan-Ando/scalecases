import { Component, Fragment, useEffect, useMemo, useRef, useState } from 'react';
import MvaSparkline from './mvaSparkline.jsx';
import { describeFreshness, formatPt, pulledAt, relativeAge } from './mvaFreshness.js';
import { actionLabel, hyrosState, leadsThroughText, partialNote, rowPartial } from './mvaHyros.js';
import { campaignAllStatus, groupByAccountCampaign, stateTable } from './mvaLayout.js';
import { IDLE, refreshView, runRefreshFlow, updatedLine } from './mvaRefresh.js';
import { allStatesButton, allStatesRow, allStatesUpdated } from './mvaAllStates.js';

import AdFeedbackMenu from './AdFeedbackMenu.jsx';
import MvaHypotheses from './MvaHypotheses.jsx';
import { FBCC_NOTE, WEBSITE_LEADS_ONLY_LABEL, fbccCell, fbccStateCell, fbccTag, isWebsiteLeadsOnly } from './mvaFbcc.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const RANK = { Kill: 0, 'Cut 20%': 1, Watch: 2, 'Scale hard': 3, Scale: 4, Keep: 5 };
const ACTIONS = Object.keys(RANK);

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
  const color = action === 'Kill' ? '#fb9292' : action === 'Cut 20%' ? '#ff9157' : action === 'Watch' ? '#f59e0b' : action.startsWith('Scale') ? '#82d9a2' : '#a3afc0';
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

// Compact sort control (replaces the clickable column headers of the old wide table). Same sort keys
// and the same toggle behaviour: picking the current key flips the direction.
const SORT_OPTIONS = [
  ['action', 'Action'], ['name', 'Ad set'],
  ['cpl5', 'CPL 5D'], ['cpl3', 'CPL 3D'], ['cpl30', 'CPL 30D'],
  ['leads5', 'Hyros leads 5D'], ['leads3', 'Hyros leads 3D'], ['leads30', 'Hyros leads 30D'],
  ['fbccLeads5', 'FB CC leads 5D'], ['fbccLeads3', 'FB CC leads 3D'], ['fbccLeads30', 'FB CC leads 30D'],
  ['fbccCpl5', 'FB CC CPL 5D'], ['fbccCpl3', 'FB CC CPL 3D'], ['fbccCpl30', 'FB CC CPL 30D'],
  ['spend5', 'Spend 5D'], ['spend3', 'Spend 3D'], ['spend30', 'Spend 30D'],
  ['cpm', 'CPM'], ['cpulc', 'Cost / unique click'], ['hyrosRevenue', 'Hyros revenue'],
  ['velocity', 'Velocity'], ['ctrDecay', 'CTR decay'], ['hookRate', 'Hook rate'], ['state', 'State'],
];

export function SortControl({ sort, onSort, onDir }) {
  return (
    <span data-testid="sort-control" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
      <label htmlFor="mva-sort" style={{ color: 'var(--text-muted)' }}>Sort</label>
      <select id="mva-sort" value={sort.key} onChange={event => onSort(event.target.value)} style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)' }}>
        {SORT_OPTIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button type="button" onClick={onDir} aria-label={sort.dir === 1 ? 'Sort ascending, click for descending' : 'Sort descending, click for ascending'}
        title={sort.dir === 1 ? 'Ascending' : 'Descending'}
        style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text)', cursor: 'pointer' }}>
        {sort.dir === 1 ? '▲' : '▼'}
      </button>
    </span>
  );
}

const ROW_TD = { padding: '4px 8px', borderBottom: '1px solid var(--border)', verticalAlign: 'top' };
const MUTED = { color: 'var(--text-muted)' };
// Far-left slot for the action badge; ad rows (no action) keep an empty slot of the same width so names align.
const ACTION_SLOT_WIDTH = 96;
const ACTION_SLOT = { flex: '0 0 auto', width: ACTION_SLOT_WIDTH, fontSize: 13 };

// One compact stat block: "5D  CPL $x · N leads · $y". Same money()/num() formats as the old columns.
// boldCpl keeps the old bold 3D CPL.
function StatBlock({ label, windowKey, windows, boldCpl = false }) {
  const w = windows?.[windowKey] || {};
  return (
    <span data-testid="stat-block" data-window={windowKey} style={{ display: 'inline-flex', gap: 5, alignItems: 'baseline', whiteSpace: 'nowrap', padding: '1px 7px', border: '1px solid var(--border)', borderRadius: 6 }}>
      <span style={{ ...MUTED, fontWeight: 600 }}>{label}</span>
      <span><span style={MUTED}>CPL </span><strong style={{ fontWeight: boldCpl ? 700 : 600 }}>{money(w.cpl)}</strong></span>
      <span><span style={MUTED}>· </span>{num(w.hyrosLeads)}<span style={MUTED}> leads</span></span>
      <span><span style={MUTED}>· </span>{money(w.spend)}</span>
    </span>
  );
}

function StatBlocks({ windows }) {
  return (
    <span data-testid="stat-blocks" style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
      {WINDOWS.map(([label, key]) => <StatBlock key={key} label={label} windowKey={key} windows={windows} boldCpl={key === 'd3'} />)}
    </span>
  );
}

// Facebook lead data to the right of the stat blocks: TX/FL FB CC leads and CPL per window, the CA
// "website leads only — not used for decisions" label, "—" for other states. Display only.
function FbBlock({ row, isAd = false }) {
  const box = { display: 'inline-flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap', whiteSpace: 'nowrap', color: '#93c5fd' };
  if (isWebsiteLeadsOnly(row.state) || isWebsiteLeadsOnly(row.fbcc?.state)) {
    return <span data-testid="fb-block" data-kind="ca-wlo" style={box}><WebsiteLeadsOnlyLabel /></span>;
  }
  const tag = isAd ? null : fbccTag(row);
  return (
    <span data-testid="fb-block" style={box} title={FBCC_NOTE}>
      <span style={{ fontWeight: 600 }}>FB CC</span>
      {WINDOWS.map(([label, key]) => {
        const cell = isAd ? null : fbccCell(row, key);
        return (
          <span key={key} data-testid="fb-window" data-window={key}>
            <span style={MUTED}>{label} </span>{cell ? num(cell.leads) : '—'}<span style={MUTED}> leads · </span>{cell ? money(cell.cpl) : '—'}
          </span>
        );
      })}
      {tag && tag.text !== WEBSITE_LEADS_ONLY_LABEL && <span data-testid="fbcc-tag" title={tag.title} style={{ color: tag.tone === 'ok' ? '#93c5fd' : 'var(--text-muted)', fontSize: 11 }}>{tag.text}</span>}
    </span>
  );
}

// The remaining old columns, compact: label + value, same formats.
function ExtraStats({ items }) {
  return (
    <span data-testid="extra-stats" style={{ display: 'inline-flex', gap: 10, flexWrap: 'wrap', whiteSpace: 'nowrap', fontSize: 11 }}>
      {items.map(([label, value]) => <span key={label}><span style={MUTED}>{label} </span>{value}</span>)}
    </span>
  );
}

// One campaign's ad set list. Layout only: each ad set (and expanded ad) is one row with
// the action on the far left, then the name; the 5D/3D/30D stat blocks sit under it with the FB data and
// the other metric items directly beside them.
export function AdsetTable({ rows, open, onToggle, hyros = null }) {
  return (
    <div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
        <tbody>
          {rows.map(row => {
            const partial = rowPartial(row, hyros);
            return (
              <Fragment key={row.id}>
                <tr data-testid="adset-row" onClick={() => onToggle(row.id)} style={{ cursor: 'pointer' }}>
                  <td style={ROW_TD}>
                    {/* Line 1: the action (far left), then the name, the feedback menu and the sparkline. */}
                    <div data-testid="row-line-name" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <div data-testid="row-action" title={row.reason} style={ACTION_SLOT}>
                        <Chip action={row.action} provisional={partial} />
                      </div>
                      <div data-testid="row-name" style={{ fontWeight: 600, flex: '1 1 auto', minWidth: 0 }}>
                        {row.name}
                        {row.alreadyOff ? <span style={{ ...MUTED, fontWeight: 400 }}> · already off</span> : null}
                        {row.leadMismatch ? <span style={{ ...MUTED, fontWeight: 400 }}> · lead mismatch</span> : null}
                        {partial ? <span style={{ color: '#f59e0b', fontWeight: 400 }}> · Hyros partial</span> : null}
                      </div>
                      <AdFeedbackMenu row={row} />
                      <div data-testid="row-spark" style={{ flex: '0 0 auto' }} title="First 12h"><MvaSparkline points={row.sparkline} /></div>
                    </div>
                    {/* Line 2: 5D / 3D / 30D stat blocks, the FB lead data, then the metric items right beside the FB data. */}
                    <div data-testid="row-line-stats" style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', marginTop: 3, paddingLeft: ACTION_SLOT_WIDTH + 12 }}>
                      <StatBlocks windows={row.windows} />
                      <FbBlock row={row} />
                      <ExtraStats items={[
                        ['CPM', money(row.cpm)],
                        ['Cost / unique click', money(row.cpulc)],
                        ['Hyros revenue', money(row.hyrosRevenue)],
                        ['Velocity', row.velocity == null ? '—' : `${money(row.velocity)}/h`],
                        ['CTR decay', row.ctrDecay == null ? '—' : row.ctrDecay.toFixed(2)],
                        ['Hook rate', pct(row.hookRate)],
                        ['State', row.state || '—'],
                      ]} />
                    </div>
                  </td>
                </tr>
                {open.has(row.id) && (row.ads || []).map(ad => (
                  <tr key={ad.id} data-testid="ad-row" style={{ background: 'rgba(255,255,255,0.02)' }}>
                    <td style={{ ...ROW_TD, paddingLeft: 26 }}>
                      <div data-testid="row-line-name" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div data-testid="row-action-spacer" aria-hidden="true" style={ACTION_SLOT} />
                        <div data-testid="row-name" style={{ flex: '1 1 auto', minWidth: 0 }}>
                          {ad.creative?.url ? <a href={ad.creative.url} target="_blank" rel="noreferrer" style={{ color: '#82d9a2' }}>{ad.name}</a> : ad.name}
                        </div>
                        <AdFeedbackMenu row={row} ad={ad} />
                        <div style={{ flex: '0 0 auto' }} title="First 12h"><MvaSparkline points={ad.sparkline} /></div>
                      </div>
                      {ad.leadMismatch ? <div style={{ color: '#f59e0b', paddingLeft: ACTION_SLOT_WIDTH + 12 }}>Meta leads {num(ad.windows?.d3?.metaLeads)} vs Hyros leads {num(ad.windows?.d3?.hyrosLeads)} · revenue {money(ad.hyrosRevenue)}</div> : null}
                      <div data-testid="row-line-stats" style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap', marginTop: 3, paddingLeft: ACTION_SLOT_WIDTH + 12 }}>
                        <StatBlocks windows={ad.windows} />
                        <FbBlock row={row} isAd />
                        <ExtraStats items={[
                          ['CPM', money(ad.windows?.d3?.cpm)],
                          ['Cost / unique click', money(ad.windows?.d3?.cpulc)],
                          ['Hyros revenue', money(ad.hyrosRevenue)],
                          ['CTR decay', ad.ctrDecay == null ? '—' : ad.ctrDecay.toFixed(2)],
                          ['Hook rate', pct(ad.hookRate)],
                          ['State', ad.state || row.state || '—'],
                        ]} />
                      </div>
                    </td>
                  </tr>
                ))}
              </Fragment>
            );
          })}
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
      return cmp * sort.dir || (sort.key === 'action' && (b.windows.d5.spend - a.windows.d5.spend)) || String(a.name).localeCompare(String(b.name));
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

  return (
    <div style={{ padding: 20, minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 12 }}>
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <h1 style={{ fontSize: 20, marginBottom: 4 }}>Mva Ads Bot</h1>
          <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>
            Read only. {doc?.ruleVersion || 'Legacy snapshot'} | Hyros leads only. 3D recommendations use 5D and 30D confirmation and a morning check before 1 PM Pacific.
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
          Review only. Limit scale steps to 20%. For a CBO, review cuts at campaign level or watch.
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
        <SortControl sort={sort} onSort={key => setSort({ key, dir: 1 })} onDir={() => setSort(current => ({ ...current, dir: -current.dir }))} />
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
              <AdsetTable rows={campaign.rows} open={open} onToggle={toggleRow} hyros={hyros} />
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
        <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>A new call is stored when the version, rule or action changes. Day 1, day 3, and day 7 outcomes fill in after the fact.</div>
      </section>

      {!!audit?.study?.length && <details style={{ marginTop: 12 }}>
        <summary>v2.6 learning lab | Day 7 outcomes</summary>
        <p>Each row groups calls by action and rule. On goal uses 3D Hyros CPL at the first available review after seven days. Missing reviews are excluded from observed counts.</p>
        <table>
          <thead><tr>{['Action / rule', 'Calls', 'Observed', 'On goal', 'Watch', 'Kill'].map(label =>
            <th key={label} style={{ padding: 8 }}>{label}</th>)}</tr></thead>
          <tbody>{audit.study.map(group => <tr key={group.key}>
            <th>{group.key}</th>
            {['calls', 'observed', 'onGoal', 'watches', 'kills'].map(k =>
              <td key={k} style={{ textAlign: 'center' }}>{group[k]}</td>)}
          </tr>)}</tbody>
        </table>
      </details>}

      {/* Page footer, always last: unverified hypotheses about silent changes. Display only. */}
      <MvaHypotheses />
    </div>
  );
}

export default function MvaAdsBot() {
  return <Boundary><MvaAdsBotView /></Boundary>;
}
