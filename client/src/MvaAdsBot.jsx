import { Component, Fragment, useEffect, useMemo, useRef, useState } from 'react';
import MvaSparkline from './mvaSparkline.jsx';
import { describeFreshness, formatPt, pulledAt, relativeAge } from './mvaFreshness.js';
import { campaignAllStatus, groupByAccountCampaign, stateTable } from './mvaLayout.js';
import { IDLE, refreshView, runRefreshFlow, updatedLine } from './mvaRefresh.js';

import { WithFeedbackMenu } from './AdFeedbackMenu.jsx';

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

function Chip({ action }) {
  const color = action === 'Kill' ? '#fb9292' : action === 'Watch' ? '#f59e0b' : action === 'Scale' ? '#82d9a2' : '#a3afc0';
  return <strong style={{ color }}>{action}</strong>;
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

function AdsetTableHead({ onSort }) {
  return (
    <thead>
      <tr>
        {[
          ['name', 'Ad set'], ['action', 'Action'],
          ['cpl5', 'CPL 5D'], ['cpl3', 'CPL 3D'], ['cpl30', 'CPL 30D'],
          ['leads5', 'Hyros leads 5D'], ['leads3', 'Hyros leads 3D'], ['meta', 'Meta leads 3D'], ['leads30', 'Hyros leads 30D'],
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
export function AdsetTable({ rows, open, onToggle, onSort }) {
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
                  <div style={{ color: 'var(--text-muted)' }}>{row.campaignName}{row.alreadyOff ? ' · already off' : ''}{row.leadMismatch ? ' · lead mismatch' : ''}</div>
                </td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }} title={row.reason}><Chip action={row.action} /></td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d5?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)', fontWeight: 700 }}>{money(row.windows?.d3?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{money(row.windows?.d30?.cpl)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d5?.hyrosLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d3?.hyrosLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d3?.metaLeads)}</td>
                <td style={{ padding: 6, borderBottom: '1px solid var(--border)' }}>{num(row.windows?.d30?.hyrosLeads)}</td>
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
    const timer = setInterval(load, 180000);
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
  const refresh = refreshView({ flow, status });
  const updated = updatedLine(pulledAt(status, doc), now, { formatPt, relativeAge });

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

      {accountGroups.map(account => (
        <section key={account.accountId || account.name} style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 17, marginBottom: 10, paddingBottom: 6, borderBottom: '2px solid var(--border)' }}>
            {account.name}
            <span style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 400, marginLeft: 8 }}>
              Live ad sets · {account.campaigns.length} campaign{account.campaigns.length === 1 ? '' : 's'} · {account.adsetCount} live ad set{account.adsetCount === 1 ? '' : 's'}
            </span>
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
                    <span key={action}>{index > 0 ? ', ' : ''}<Chip action={action} /> {campaign.counts[action]}</span>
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
              <AdsetTable rows={campaign.rows} onSort={changeSort} open={open} onToggle={toggleRow} />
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
            ? 'Whole-account totals: campaign-level spend for every campaign and ad set, paused ones included, divided by all Hyros leads in the window. Leads that cannot be tied to a campaign count in their Hyros state and are shown as unattr. All states combined is the last row.'
            : 'Live ad sets only: this snapshot has no campaign-level totals yet, so paused ad sets are missing from these sums.'}
        </p>
        {byState.unavailableAccounts.length > 0 && (
          <p style={{ color: '#f59e0b', fontSize: 12, marginBottom: 8 }}>
            Missing accounts: {byState.unavailableAccounts.join(', ')}. Totals are low.
          </p>
        )}
        {byState.hyrosPartial && (
          <p data-testid="hyros-loading" style={{ color: '#f59e0b', border: '1px solid #f59e0b', borderRadius: 8, padding: '6px 10px', fontSize: 12, marginBottom: 8 }}>
            Hyros leads still loading{byState.hyrosPending > 0 ? ` (${num(byState.hyrosPending)} lead${byState.hyrosPending === 1 ? '' : 's'} pending)` : ''}. Hyros lead counts are low and CPL is too high until it finishes. It fills in over the next refreshes.
          </p>
        )}
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                <th style={{ ...CELL, textAlign: 'left' }}>State</th>
                {WINDOWS.map(([label]) => ['CPL', 'Spend', 'Hyros leads'].map(metric => (
                  <th key={`${label}-${metric}`} style={{ ...CELL, textAlign: 'right', whiteSpace: 'nowrap' }}>{label} {metric}</th>
                )))}
              </tr>
            </thead>
            <tbody>
              {[...byState.states, byState.all].map(item => {
                const all = item.state === 'All states';
                const cell = { ...CELL, textAlign: 'right', fontWeight: all ? 700 : 400 };
                return (
                  <tr key={item.state} style={all ? { background: 'var(--surface)' } : undefined}>
                    <td style={{ ...CELL, fontWeight: all ? 700 : 600 }}>{item.state}</td>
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
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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
    </div>
  );
}

export default function MvaAdsBot() {
  return <Boundary><MvaAdsBotView /></Boundary>;
}
