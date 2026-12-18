import './adsTracking.css';
import {recentWins,daysBefore} from './recentWins.js';
import {pacificDay,historyStart,joinTracking} from './trackingLeads.js';
import {rankCreatives,replayPotential,mergeAdStructure,hasRankingData} from './creativePotential.js';
import {PotentialTools,PotentialDialog,Score} from './CreativePotential.jsx';
import CreativeLibrary from './CreativeLibrary.jsx';
import { queueLaunch, unqueueLaunch, openLauncher, useLaunchQueue } from './launchBus.js';
import { MobileTracking } from './MobileViews.jsx';
import { useIsMobile } from './useIsMobile.js';
import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { dbGetAll, dbUpsert, dbGetMeta, dbSetMeta, dbClearAll, dbDelete, dbClearStore } from './db.js';
import ChatPanel from './ChatPanel.jsx';
import { lsSet } from './sync.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';

async function apiFetch(path) {
  const res = await fetch(`${BASE}${path}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  if (Array.isArray(data)) {
    data.incomplete = !!res.headers.get('X-FB-Failed-Accounts') || res.headers.has('X-Stale-Minutes');
  }
  return data;
}

function useTrackingReport(start,end,version,mode) {
  const [report,setReport] = useState(null);
  useEffect(()=>{
    if (!start || !end || start>end) return;
    let stopped=false;
    let timer;
    async function poll(){
      try {
        const data=await apiFetch('/api/mva/tracking-leads?start='+start+'&end='+end+'&mode='+mode);
        if (data.mode!==mode || data.start!==start || data.end!==end) throw Error('Hyros date mismatch');
        if (!stopped) {setReport({...data,version}); if(data.loading) timer=setTimeout(poll,6000);}
      } catch(error) {
        if (!stopped) setReport({start,end,version,mode,error:error.message});
      }
    }
    timer=setTimeout(poll,300);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[start,end,version,mode]);
  return report?.start===start && report?.end===end && report?.version===version && report?.mode===mode ? report : null;
}

const US_STATES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
  'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT',
  'VA','WA','WV','WI','WY','DC',
]);

// Server now auto-excludes blacklisted dates (2026-03-28) from all FB data

// 'lead' excluded — it aggregates CAPI + pixel and inflates when CAPI has duplicates
const LEAD_ACTION_TYPES = [
  'offsite_conversion.fb_pixel_lead',
  'onsite_conversion.lead_grouped',
  'contact', 'schedule', 'submit_application',
];
function extractLeadsFromActions(actions = []) {
  for (const type of LEAD_ACTION_TYPES) {
    const a = (actions || []).find(x => x.action_type === type);
    if (a) return parseInt(a.value, 10) || 0;
  }
  return 0;
}

// City/county-targeted ads are named with one of these tokens ("0501-Lubbock-…").
const CITY_TERMS = ['lubbock', 'bexar', 'harris', 'tarrant'];
function isCityAd(adName) {
  const tokens = (adName || '').toLowerCase().split(/[^a-z]+/);
  return CITY_TERMS.some(c => tokens.includes(c));
}

// Split campaign name on separators and return the last token that is a valid US state.
function extractState(campaignName) {
  if (!campaignName) return null;
  const tokens = campaignName.trim().split(/[-–—\s_/|]+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i].toUpperCase();
    if (US_STATES.has(t)) return t;
  }
  return null;
}

// Remove state-customization markers from an ad name so state-specific
// variants collapse into one base name:
//   "0308-IG SC-1-WA-img"          → "0308-IG SC-1-img"   (hyphen-delimited state)
//   "0415-Notes 75k PR-1-img LSS OH" → "0415-Notes 75k PR-1-img"  ("LSS <STATE>" pair)
// Only whole segments/token pairs count — "SC" inside "IG SC" is untouched, and
// "LSS" without a valid state code after it is left alone.
function stripStateSegments(adName) {
  // "LSS <STATE>" pair (any separator style) marks a state-customized copy
  const base = adName
    .replace(/\s*[-–—]?\s*\bLSS[ _-]([A-Za-z]{2})\b/gi, (m, st) => (US_STATES.has(st.toUpperCase()) ? '' : m))
    .replace(/\s{2,}/g, ' ')
    .replace(/[-\s]+$/, '')
    .trim() || adName;
  const parts = base.split('-');
  const kept  = parts.filter(p => !US_STATES.has(p.trim().toUpperCase()));
  return kept.length && kept.length < parts.length ? kept.join('-') : base;
}

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtDateNum(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
}

function parseAdNameDate(adName) {
  const m = (adName || '').match(/^(\d{2})(\d{2})[-\s]/);
  if (!m) return null;
  const mm = parseInt(m[1]);
  const dd = parseInt(m[2]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const now  = new Date();
  const year = mm <= now.getMonth() + 1 ? now.getFullYear() : now.getFullYear() - 1;
  return new Date(year, mm - 1, dd).toISOString();
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const CHART_METRICS = [
  { key: 'leads', label: 'Leads/Day', color: '#3a8f5c', fmt: v => v },
  { key: 'spend', label: 'Spend/Day', color: '#6366f1', fmt: v => `$${v}` },
  { key: 'cpm',   label: 'CPM/Day',   color: '#f59e0b', fmt: v => v != null ? `$${v}` : '—' },
  { key: 'cpl',   label: 'Cost/Lead', color: '#ef4444', fmt: v => v != null ? `$${v}` : '—' },
];

const MODAL_METRICS = [
  { key: 'leads', label: 'Leads', color: '#3a8f5c', fmt: v => v },
  { key: 'spend', label: 'Spend', color: '#6366f1', fmt: v => `$${(v || 0).toFixed(2)}` },
];

const CHART_PERIODS = [
  { key: 'today', label: 'Today' },
  { key: '7',     label: '7D'   },
  { key: '30',    label: '30D'  },
  { key: '90',    label: '90D'  },
  { key: '365',   label: '1Y'   },
  { key: 'all',   label: 'All'  },
];

function CustomTooltip({ active, payload, label, metricKey }) {
  if (!active || !payload?.length) return null;
  const m = [...CHART_METRICS, ...MODAL_METRICS].find(x => x.key === metricKey);
  const val = payload[0]?.value;
  const display = m?.fmt ? m.fmt(val) : val;
  return (
    <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', fontSize: 12 }}>
      <div style={{ color: 'var(--text-muted)', marginBottom: 4 }}>{label}</div>
      <div style={{ fontWeight: 600 }}>{display}</div>
    </div>
  );
}

function SortArrow({ dir }) {
  return <span style={{ fontSize: 9, marginLeft: 3 }}>{dir === 'asc' ? '▲' : '▼'}</span>;
}

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DAYS   = ['Su','Mo','Tu','We','Th','Fr','Sa'];

function DateRangePicker({ start, end, onChange }) {
  const [open, setOpen]       = useState(false);
  const [hover, setHover]     = useState(null);
  const [selecting, setSel]   = useState(null); // first click date string
  const [dropPos, setDropPos] = useState({ top: 0, right: 0 });
  const today = new Date();
  const [viewYear, setViewYear] = useState(today.getFullYear());
  const [viewMonth, setViewMonth] = useState(today.getMonth());
  const btnRef  = useRef();
  const dropRef = useRef();

  useEffect(() => {
    if (!open) return;
    const handler = e => {
      const inBtn  = btnRef.current  && btnRef.current.contains(e.target);
      const inDrop = dropRef.current && dropRef.current.contains(e.target);
      if (!inBtn && !inDrop) setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  function openPicker() {
    if (btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      const calW = 264;
      const left = Math.min(r.right - calW, window.innerWidth - calW - 8);
      setDropPos({ top: r.bottom + 4, left: Math.max(8, left) });
    }
    setOpen(o => !o);
  }

  function isoDate(y, m, d) {
    return `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
  }

  function prevMonth() {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1); }
    else setViewMonth(m => m - 1);
  }
  function nextMonth() {
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1); }
    else setViewMonth(m => m + 1);
  }

  function handleDayClick(iso) {
    if (!selecting) {
      setSel(iso);
    } else {
      const [a, b] = [selecting, iso].sort();
      onChange(a, b);
      setSel(null);
      setOpen(false);
    }
  }

  function buildDays() {
    const first = new Date(viewYear, viewMonth, 1).getDay();
    const total = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < first; i++) cells.push(null);
    for (let d = 1; d <= total; d++) cells.push(isoDate(viewYear, viewMonth, d));
    return cells;
  }

  const lo = selecting && hover ? [selecting, hover].sort()[0] : start;
  const hi = selecting && hover ? [selecting, hover].sort()[1] : end;

  const label = start && end
    ? `${start.slice(5)} – ${end.slice(5)}`
    : start ? `${start.slice(5)} – ?` : 'Date range';

  const dropdown = open && createPortal(
    <div ref={dropRef} style={{
      position: 'fixed', top: dropPos.top, left: dropPos.left, zIndex: 9999,
      background: 'var(--surface)', border: '1px solid var(--border)',
      borderRadius: 10, padding: 12, boxShadow: '0 8px 32px rgba(0,0,0,0.18)',
      minWidth: 240,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <button className="btn btn--sm" onClick={prevMonth}>‹</button>
        <span style={{ fontWeight: 600, fontSize: 13 }}>{MONTHS[viewMonth]} {viewYear}</span>
        <button className="btn btn--sm" onClick={nextMonth}>›</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7,1fr)', gap: 2 }}>
        {DAYS.map(d => (
          <div key={d} style={{ textAlign: 'center', fontSize: 10, color: 'var(--text-muted)', fontWeight: 600, padding: '2px 0' }}>{d}</div>
        ))}
        {buildDays().map((iso, i) => {
          if (!iso) return <div key={i} />;
          const inRange = lo && hi && iso >= lo && iso <= hi;
          const isEdge  = iso === lo || iso === hi || iso === start || iso === end;
          return (
            <div
              key={iso}
              onMouseEnter={() => selecting && setHover(iso)}
              onClick={() => handleDayClick(iso)}
              style={{
                textAlign: 'center', fontSize: 12, padding: '4px 2px', borderRadius: 4, cursor: 'pointer',
                background: isEdge ? 'var(--green)' : inRange ? 'rgba(58,143,92,0.15)' : undefined,
                color: isEdge ? '#fff' : undefined,
                fontWeight: isEdge ? 700 : undefined,
              }}
            >
              {parseInt(iso.slice(8))}
            </div>
          );
        })}
      </div>
      {selecting && (
        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-muted)', textAlign: 'center' }}>
          Click end date ({selecting} selected)
        </div>
      )}
    </div>,
    document.body
  );

  return (
    <div>
      <button
        ref={btnRef}
        className={`btn btn--sm${(start || end) ? ' btn--primary' : ''}`}
        onClick={openPicker}
      >
        {label}
        {(start || end) && (
          <span
            style={{ marginLeft: 6, opacity: 0.7 }}
            onClick={e => { e.stopPropagation(); onChange('', ''); setSel(null); }}
          >✕</span>
        )}
      </button>
      {dropdown}
    </div>
  );
}

const AD_DETAIL_TABLE_COLS = [
  { key: 'adName',         label: 'Ad'                        },
  { key: 'delivery',       label: 'Delivery'                  },
  { key: 'budget',         label: 'Budget'                    },
  { key: 'adset',          label: 'Ad Set'                    },
  { key: 'spend',          label: 'Amount Spent'              },
  { key: 'fbLeads',        label: 'Results'                   },
  { key: 'cpl',            label: 'Cost per Result'           },
  { key: 'uniqueClicks',   label: 'Unique Link Clicks'        },
  { key: 'costPerClick',   label: 'Cost per Unique Link Click' },
  { key: 'cpm',            label: 'CPM'                       },
  { key: 'uniqueCtr',      label: 'Unique CTR'                },
  { key: 'frequency',      label: 'Frequency'                 },
  { key: 'videoPlayTime',  label: 'Video Avg Play Time'       },
  { key: 'created',        label: 'Date Created'              },
];

// ── Ad Detail Modal ───────────────────────────────────────────────────────────
function fmtPhone(p) {
  const d = (p || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1,4)}) ${d.slice(4,7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}`;
  return p;
}

function AdDetailModal({ mode, native, initialStart, initialEnd, version, adName, state, allAds, sheetByName, accountLabel, mergeGroups, allAdDailyInsights, onSyncMax, onUnmerge, onClose }) {
  const [period, setPeriod]           = useState('90');
  const [sortKey, setSortKey]         = useState('spend');
  const [sortDir, setSortDir]         = useState('desc');
  const [modalMetric, setModalMetric] = useState('leads');
  const [caseSortKey, setCaseSortKey] = useState('date');
  const [caseSortDir, setCaseSortDir] = useState('desc');
  const [tableStart, setTableStart]   = useState(initialStart);
  const [tableEnd, setTableEnd]       = useState(initialEnd);

  // GHL contacts + sheet cases still fetched on-demand for case attribution.
  const [ghlContacts, setGhlContacts] = useState([]);
  const [sheetCases, setSheetCases]   = useState([]);
  const [loadingGhl, setLoadingGhl]   = useState(false);
  const [ghlError, setGhlError]       = useState('');

  useEffect(() => {
    let cancelled = false;
    async function fetchData() {
      setLoadingGhl(true);
      setGhlError('');
      try {
        // Load cached GHL contacts first for instant display
        const cached = await dbGetAll('ghlContacts');
        if (!cancelled) setGhlContacts(cached);

        // Determine if GHL cache is stale (> 1 hour)
        const lastGhlSync = await dbGetMeta('lastGhlSync');
        const stale = !lastGhlSync || (Date.now() - new Date(lastGhlSync).getTime() > 3600 * 1000);

        const since = new Date(Date.now() - 2 * 365 * 864e5).toISOString();
        const now   = new Date().toISOString();

        const [freshGhl, sheetData] = await Promise.all([
          stale
            ? apiFetch(`/api/ghl/contacts?start=${encodeURIComponent(since)}&end=${encodeURIComponent(now)}`)
            : Promise.resolve(null),
          apiFetch('/api/sheets/cases'),
        ]);

        if (freshGhl && !cancelled) {
          await dbUpsert('ghlContacts', freshGhl);
          await dbSetMeta('lastGhlSync', now);
          const all = await dbGetAll('ghlContacts');
          if (!cancelled) setGhlContacts(all);
        }
        if (!cancelled) setSheetCases(sheetData);
      } catch (err) {
        if (!cancelled) setGhlError(err.message);
      } finally {
        if (!cancelled) setLoadingGhl(false);
      }
    }
    fetchData();
    return () => { cancelled = true; };
  }, []);

  function normalizePhone(p) {
    return (p || '').replace(/\D/g, '').slice(-10);
  }

  // Merge group this ad belongs to as canonical
  const mergeGroup = useMemo(() =>
    mergeGroups.find(g => g.canonical === adName),
    [mergeGroups, adName]
  );

  // All member names (for merged rows, includes canonical)
  const effectiveNames = useMemo(() =>
    mergeGroup ? mergeGroup.members : [adName],
    [mergeGroup, adName]
  );

  // FB instances: ads matching any effective name AND this state
  const fbInstances = useMemo(() =>
    allAds.filter(a =>
      effectiveNames.includes((a.name || '').trim()) &&
      extractState(a.campaignName) === state
    ),
    [allAds, effectiveNames, state]
  );

  const modalDailyInsights = useMemo(() => {
    const ids = new Set(fbInstances.map(a => a.id).filter(Boolean));
    const rows = allAdDailyInsights.filter(r => ids.has(r.ad_id));
    if (!tableStart || !tableEnd) return rows;
    return rows.filter(r => r.date_start >= tableStart && r.date_start <= tableEnd);
  }, [fbInstances, allAdDailyInsights, tableStart, tableEnd]);

  // Unique adsets this ad has lived in
  const adsets = useMemo(() => {
    const seen = new Set();
    return fbInstances.filter(a => {
      if (seen.has(a.adsetId)) return false;
      seen.add(a.adsetId);
      return true;
    }).map(a => ({ id: a.adsetId, name: a.adsetName, campaign: a.campaignName }));
  }, [fbInstances]);

  // Build phone → GHL contact lookup (for UTM attribution)
  const ghlByPhone = useMemo(() => {
    const map = {};
    for (const c of ghlContacts) {
      const key = normalizePhone(c.phone);
      if (key) map[key] = c;
    }
    return map;
  }, [ghlContacts]);

  // Enrich sheet cases with UTM data — prefer already-written sheet values, fall back to GHL match
  const attributedCases = useMemo(() =>
    sheetCases
      .map(sc => {
        if (sc.utmContent) return sc;
        const contact = ghlByPhone[normalizePhone(sc.phone)];
        return contact
          ? { ...sc, utmContent: contact.utmContent, utmMedium: contact.utmMedium }
          : null;
      })
      .filter(Boolean),
    [sheetCases, ghlByPhone]
  );

  // Cases for this specific ad + state
  const cases = useMemo(() =>
    attributedCases.filter(c => {
      const an = (c.utmContent || '').toLowerCase().trim();
      const matchesAd    = effectiveNames.some(n => n.toLowerCase().trim() === an);
      const matchesState = (c.state || '').toUpperCase() === state;
      return matchesAd && matchesState;
    }),
    [attributedCases, effectiveNames, state]
  );

  const totalLeads = cases.length;

  // Use stored ad-level daily insights (populated by syncAdMax)
  const fbAdIds = useMemo(() => new Set(fbInstances.map(a => a.id).filter(Boolean)), [fbInstances]);

  const adDailyInsights = useMemo(() =>
    allAdDailyInsights.filter(r => fbAdIds.has(r.ad_id)),
    [allAdDailyInsights, fbAdIds]
  );

  const hasStoredSpend = adDailyInsights.length > 0;

  // Manual lead corrections for this ad+state
  const cutoff = useMemo(() => {
    const today = pacificDay();
    if (period === 'all')   return null;
    if (period === 'today') return today;
    return new Date(Date.now() - parseInt(period) * 864e5).toISOString().slice(0, 10);
  }, [period]);

  const chartReport=useTrackingReport(native ? cutoff || historyStart(allAds,pacificDay()) : '',pacificDay(),version,mode);
  const chartData = useMemo(() => {
    const ceiling = period === 'today' ? new Date().toISOString().slice(0, 10) : null;
    const leadsMap = {};
    if(native) {
      for(const id of fbAdIds) for(const [day,count] of Object.entries(chartReport?.byAd?.[id]||{}))
        leadsMap[day]=(leadsMap[day]||0)+count;
    } else for (const c of loadingGhl ? [] : cases) {
      if (!c.date) continue;
      const day = c.date.slice(0, 10);
      if (cutoff   && day < cutoff)   continue;
      if (ceiling  && day > ceiling)  continue;
      leadsMap[day] = (leadsMap[day] || 0) + 1;
    }
    const spendMap = {};
    for (const row of adDailyInsights) {
      const date = row.date_start;
      if (!date || (cutoff && date < cutoff)) continue;
      if (ceiling && date > ceiling) continue;
      spendMap[date] = (spendMap[date] || 0) + (parseFloat(row.spend) || 0);
    }
    const allDates = new Set([...Object.keys(leadsMap), ...Object.keys(spendMap)]);
    return [...allDates].sort().map(date => ({
      date:  date.slice(5),
      leads: leadsMap[date] || 0,
      spend: +(spendMap[date] || 0).toFixed(2),
    }));
  }, [cases, loadingGhl, adDailyInsights, cutoff, native, fbAdIds, chartReport]);

  const modalReport=useTrackingReport(native ? tableStart && tableEnd ? tableStart : historyStart(allAds,pacificDay()) : '', tableStart && tableEnd ? tableEnd : pacificDay(),version,mode);
  // Table rows: one per FB ad instance

  const tableRows = useMemo(() =>
    fbInstances.map(a => {
      const rows    = modalDailyInsights.filter(r => r.ad_id === a.id);
      const leads = native ? modalReport?.counts ? modalReport.counts[a.id] ?? 0 : null : a.results || 0;
      const spend   = rows.reduce((s, r) => s + (parseFloat(r.spend)         || 0), 0);
      const impr    = rows.reduce((s, r) => s + (parseFloat(r.impressions)   || 0), 0);
      const uclicks = rows.reduce((s, r) => s + (parseFloat(r.unique_inline_link_clicks ?? r.unique_clicks) || 0), 0);
      return {
        id:           a.id,
        adName:       (a.name || '').trim(),
        delivery:     a.effectiveStatus || a.status || '—',
        budget:       a.daily_budget ? `$${(a.daily_budget/100).toFixed(0)}/day`
                    : a.lifetime_budget ? `$${(a.lifetime_budget/100).toFixed(0)} lifetime` : '—',
        adset:        a.adsetName    || '—',
        spend,
        fbLeads:      leads,
        cpl:          leads > 0 && spend > 0 ? spend / leads : null,
        uniqueClicks: uclicks,
        costPerClick: uclicks > 0 && spend > 0 ? spend / uclicks : null,
        cpm:          impr > 0 ? spend / impr * 1000 : null,
        uniqueCtr:    null,
        frequency:    null,
        videoPlayTime: null,
        created:      a.createdTime || '',
      };
    }),
    [fbInstances, modalDailyInsights, modalReport, native]
  );

  const sortedRows = useMemo(() => {
    return [...tableRows].sort((a, b) => {
      if (sortKey === 'adName') {
        const av = a.adName, bv = b.adName;
        if (av < bv) return sortDir === 'asc' ? -1 : 1;
        if (av > bv) return sortDir === 'asc' ?  1 : -1;
        return 0;
      }
      const av = a[sortKey] ?? -1, bv = b[sortKey] ?? -1;
      if (av < bv) return sortDir === 'asc' ? -1 : 1;
      if (av > bv) return sortDir === 'asc' ?  1 : -1;
      return 0;
    });
  }, [tableRows, sortKey, sortDir]);

  const totals = useMemo(() => ({
    spend:        tableRows.reduce((s, r) => s + r.spend,        0),
    fbLeads:      tableRows.some(r=>r.fbLeads==null && r.spend>0) || (native && !modalReport?.counts) ? null : tableRows.reduce((s, r) => s + r.fbLeads,      0),
    uniqueClicks: tableRows.reduce((s, r) => s + r.uniqueClicks, 0),
  }), [tableRows,native,modalReport]);

  function handleSort(key) {
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortKey(key); setSortDir('desc'); }
  }

  function fmtCell(row, key) {
    const val = row[key];
    if (key === 'delivery') {
      const color = val === 'ACTIVE' ? '#22c55e' : val === 'PAUSED' ? '#f59e0b' : '#94a3b8';
      return <span style={{ color, fontSize: 11, fontWeight: 600 }}>{val}</span>;
    }
    if (val == null || val === '—') return '—';
    if (key === 'spend') return `$${val.toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
    if (key === 'cpl' || key === 'costPerClick') return `$${val.toFixed(2)}`;
    if (key === 'cpm') return `$${val.toFixed(2)}`;
    if (key === 'uniqueCtr') return `${val.toFixed(2)}%`;
    if (key === 'frequency') return val.toFixed(2);
    if (key === 'created') return fmtDate(val);
    return val;
  }

  const activeModalMetric = MODAL_METRICS.find(m => m.key === modalMetric);

  return (
    <div className="ad-detail-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="ad-detail-panel">
        {/* Header */}
        <div className="col-mgr-head">
          <div>
            <div className="col-mgr-title">{adName}</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              {accountLabel(state)} ({state}) · {totalLeads} cases
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {mergeGroup && (mergeGroup.auto ? (
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }} title="These ad names differ only by a state code, so they're grouped automatically">
                Auto-grouped state variants
              </span>
            ) : (
              <button
                className="btn btn--sm"
                style={{ color: '#fb9292' }}
                onClick={() => onUnmerge(adName)}
                title="Split back into individual rows"
              >
                Unmerge
              </button>
            ))}
            <button className="col-mgr-x" onClick={onClose}>×</button>
          </div>
        </div>

        <div style={{ overflowY: 'auto', flex: 1, padding: '0 20px 24px' }}>

          {/* Combined members */}
          {mergeGroup && (
            <div style={{ marginTop: 14, marginBottom: 16, padding: '10px 14px', background: 'var(--bg)', borderRadius: 8, border: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 8 }}>
                Combined ads ({mergeGroup.members.length})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {mergeGroup.members.map(m => (
                  <span key={m} style={{
                    fontSize: 12,
                    background: m === adName ? '#163b28' : 'var(--surface)',
                    border: '1px solid var(--border)',
                    borderRadius: 5,
                    padding: '2px 8px',
                    color: m === adName ? '#065f46' : 'var(--text)',
                    fontWeight: m === adName ? 600 : 400,
                  }}>
                    {m}{m === adName ? ' (canonical)' : ''}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Adsets */}
          {adsets.length > 0 && (
            <div style={{ marginTop: 14, marginBottom: 18 }}>
              <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 8 }}>
                Adsets ({adsets.length})
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {adsets.map(as => (
                  <div key={as.id} style={{ background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '4px 10px', fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>{as.name || 'Unknown'}</span>
                    {as.campaign && <span style={{ color: 'var(--text-muted)', marginLeft: 6, fontSize: 11 }}>{as.campaign}</span>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Per-ad chart */}
          <div style={{ marginBottom: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                {MODAL_METRICS.map(m => (
                  <button
                    key={m.key}
                    className={`btn btn--sm${modalMetric === m.key ? ' btn--primary' : ''}`}
                    onClick={() => setModalMetric(m.key)}
                    disabled={m.key === 'spend' && !hasStoredSpend}
                    title={m.key === 'spend' && !hasStoredSpend ? 'Use Sync Max to pull spend data for this ad' : undefined}
                  >
                    {m.label}
                  </button>
                ))}
                {!hasStoredSpend && (
                  <button
                    className="btn btn--sm"
                    style={{ marginLeft: 4 }}
                    onClick={() => onSyncMax([adName])}
                    title="Pull all-time daily spend data for this ad"
                  >
                    Sync Max
                  </button>
                )}
                {hasStoredSpend && (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 4 }}>
                    {adDailyInsights.length} daily rows
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                {CHART_PERIODS.map(p => (
                  <button key={p.key} className={`btn btn--sm${period === p.key ? ' btn--primary' : ''}`} onClick={() => setPeriod(p.key)}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ background: 'var(--surface)', borderRadius: 10, border: '1px solid var(--border)', padding: '16px 8px 8px' }}>
              {chartData.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '32px 0', color: 'var(--text-muted)', fontSize: 13 }}>
                  {modalMetric === 'spend' && !hasStoredSpend
                    ? 'Click "Sync Max" above to pull spend data for this ad'
                    : 'No data in this period'}
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={180}>
                  <LineChart data={chartData} margin={{ top: 4, right: 20, bottom: 4, left: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                    <XAxis dataKey="date" tick={{ fontSize: 10, fill: 'var(--text-muted)' }} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--text-muted)' }} allowDecimals={false} />
                    <Tooltip content={<CustomTooltip metricKey={modalMetric} />} />
                    <Line type="linear" dataKey={modalMetric} stroke={activeModalMetric?.color || '#3a8f5c'} dot={false} strokeWidth={2} connectNulls />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          {/* FB Instances table */}
          {fbInstances.length > 0 && (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
                  {native ? modalReport?.error || (modalReport?.counts ? 'Hyros leads / Meta daily spend' : 'Loading Hyros...') : 'Meta'} - Ads ({fbInstances.length}){tableStart && tableEnd ? ` · ${tableStart} – ${tableEnd}` : ' · all time'}
                </div>
                <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                  <DateRangePicker
                    start={tableStart}
                    end={tableEnd}
                    onChange={(s, e) => { setTableStart(s); setTableEnd(e); }}
                  />
                </div>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="tracking-grid" style={{ minWidth: 900 }}>
                  <thead>
                    <tr>
                      {AD_DETAIL_TABLE_COLS.map(col => (
                        <th
                          key={col.key}
                          className="tracking-th-state tracking-th-sortable"
                          onClick={() => handleSort(col.key)}
                          style={{ whiteSpace: 'nowrap', cursor: 'pointer' }}
                        >
                          {col.label}
                          {sortKey === col.key && <SortArrow dir={sortDir} />}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedRows.map(row => (
                      <tr key={row.id}>
                        {AD_DETAIL_TABLE_COLS.map(col => (
                          <td key={col.key} className="tracking-td-cell" style={{
                            whiteSpace: col.key === 'adset' ? 'normal' : 'nowrap',
                            maxWidth: col.key === 'adset' ? 180 : col.key === 'adName' ? 200 : undefined,
                          }}>
                            {fmtCell(row, col.key)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td className="tracking-tfoot-label" colSpan={5}>Total</td>
                      <td className="tracking-td-total tracking-tfoot-label">${totals.spend.toLocaleString('en-US', { maximumFractionDigits: 0 })}</td>
                      <td className="tracking-td-total tracking-tfoot-label">{totals.fbLeads ?? "-"}</td>
                      <td className="tracking-td-total tracking-tfoot-label">
                        {totals.fbLeads > 0 && totals.spend > 0 ? `$${(totals.spend / totals.fbLeads).toFixed(0)}` : '—'}
                      </td>
                      <td className="tracking-td-total tracking-tfoot-label">{totals.uniqueClicks}</td>
                      {Array.from({ length: AD_DETAIL_TABLE_COLS.length - 9 }).map((_, i) => <td key={i} className="tracking-tfoot-label" />)}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>
          )}

          {/* GHL Leads list with delete */}
          {loadingGhl && ghlContacts.length === 0 && (
            <div style={{ padding: '16px 0', fontSize: 12, color: 'var(--text-muted)' }}>Loading cases…</div>
          )}
          {ghlError && (
            <div style={{ padding: '8px 12px', fontSize: 12, color: '#fb9292', background: '#3b1616', borderRadius: 6, marginTop: 8 }}>{ghlError}</div>
          )}
          {cases.length > 0 && (() => {
            const CASE_COLS = [
              { key: 'date',  label: 'Date'  },
              { key: 'name',  label: 'Name'  },
              { key: 'phone', label: 'Phone' },
            ];
            const sorted = [...cases].sort((a, b) => {
              const av = a[caseSortKey] || '', bv = b[caseSortKey] || '';
              if (av < bv) return caseSortDir === 'asc' ? -1 : 1;
              if (av > bv) return caseSortDir === 'asc' ?  1 : -1;
              return 0;
            });
            function handleCaseSort(key) {
              if (caseSortKey === key) setCaseSortDir(d => d === 'asc' ? 'desc' : 'asc');
              else { setCaseSortKey(key); setCaseSortDir(key === 'date' ? 'desc' : 'asc'); }
            }
            return (
              <div style={{ marginTop: 24 }}>
                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 8 }}>
                  Cases ({cases.length})
                  {loadingGhl && <span style={{ fontWeight: 400, marginLeft: 8, textTransform: 'none' }}>refreshing…</span>}
                </div>
                <div style={{ overflowX: 'auto' }}>
                  <table className="tracking-grid" style={{ minWidth: 560 }}>
                    <thead>
                      <tr>
                        {CASE_COLS.map(col => (
                          <th
                            key={col.key}
                            className="tracking-th-state tracking-th-sortable"
                            onClick={() => handleCaseSort(col.key)}
                            style={{ whiteSpace: 'nowrap', cursor: 'pointer', textAlign: 'left' }}
                          >
                            {col.label}{caseSortKey === col.key && <SortArrow dir={caseSortDir} />}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {sorted.map((c, i) => (
                        <tr key={c.phone + i} className="tracking-row">
                          <td className="tracking-td-cell" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                            {c.date ? fmtDate(c.date) : '—'}
                          </td>
                          <td className="tracking-td-cell" style={{ fontWeight: 500 }}>
                            {c.name || '—'}
                          </td>
                          <td className="tracking-td-cell" style={{ fontSize: 12 }}>
                            {fmtPhone(c.phone) || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })()}

          {fbInstances.length === 0 && cases.length === 0 && (
            <div className="empty" style={{ padding: 48 }}>No data found for this ad</div>
          )}

        </div>
      </div>
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────
export default function AdsTracking() {
  // Persistent data
  const mobile = useIsMobile();
  const [allDailyInsights, setAllDailyInsights] = useState([]);
  const [allAds, setAllAds]                     = useState([]);
  const [lastSync, setLastSync]                 = useState(null);

  // Row management
  const [deletedAds, setDeletedAds]   = useState(new Set());  // hidden ad names
  const [mergeGroups, setMergeGroups] = useState([]);          // [{canonical, members}]

  // Ad-level daily insights (selectively synced)
  const [allAdDailyInsights, setAllAdDailyInsights] = useState([]);
  const [syncingAdMax, setSyncingAdMax]             = useState(false);
  const [adMaxNote, setAdMaxNote]                   = useState('');


  // Sync
  const [syncing, setSyncing]     = useState(false);
  const [syncNote, setSyncNote]   = useState('');
  const [syncError, setSyncError] = useState('');
  const syncingRef = useRef(false);

  // Structure sync — fetches ad metadata only (no insights), minimal FB API usage
  const [structureSync, setStructureSync] = useState({ running: false, accountStatus: {}, error: null, lastRun: null });



  // UI
  const [accountNames, setAccountNames] = useState(() => {
    try { return JSON.parse(localStorage.getItem('trackingAccountNames') || '{}'); }
    catch { return {}; }
  });
  const [editingState, setEditingState] = useState(null);
  const [editValue, setEditValue]       = useState('');
  const [adDetail, setAdDetail]         = useState(null);   // { adName, state }
  const [chartMetric, setChartMetric]   = useState('leads');
  const [chartPeriod, setChartPeriod]   = useState('all');
  const [sortKey, setSortKey]           = useState('date');
  const [sortDir, setSortDir]           = useState('desc');
  const [reuseMonths, setReuseMonths]   = useState(() => parseInt(localStorage.getItem('reuseThresholdMonths'), 10) || 2);
  const [cutoffEnabled, setCutoffEnabled] = useState(true);
  const [cutoffDate, setCutoffDate]       = useState('2026-03-08');
  const [leadCutoffEnabled, setLeadCutoffEnabled] = useState(true);
  const [leadCutoffDate, setLeadCutoffDate]       = useState('2026-04-20');
  const [leadCutoffAds, setLeadCutoffAds]         = useState(null);
  const [leadCutoffLoading, setLeadCutoffLoading] = useState(false);
  const [leadCutoffError, setLeadCutoffError]     = useState('');
  const [hideCityAds, setHideCityAds]     = useState(() => localStorage.getItem('hideCityAds') === '1');
  const [stateCountFilter, setStateCountFilter] = useState('');
  const [filterTags, setFilterTags]       = useState([]);
  const [filterMode, setFilterMode]       = useState('or');
  const [filterInput, setFilterInput]     = useState('');
  // Custom date range for the grid
  const [rangeStart, setRangeStart]     = useState('');
  const [rangeEnd, setRangeEnd]         = useState('');
  const [rangeAds, setRangeAds]         = useState(null);
  const [loadingRange, setLoadingRange] = useState(false);
  const [rangeError, setRangeError]     = useState('');
  const [gridRefresh, setGridRefresh] = useState(0);
  const [colOrder, setColOrder]         = useState(() => {
    try { const s = localStorage.getItem('trackingColOrder'); return s ? JSON.parse(s) : null; }
    catch { return null; }
  });
  const [dragOverCol, setDragOverCol]   = useState(null);
  const dragColRef = useRef(null);

  // Resizable columns / rows
  const [colWidths, setColWidths]   = useState({});
  const [rowHeights, setRowHeights] = useState({});

  // Cases data (loaded on mount)
  const [ghlContacts, setGhlContacts] = useState([]);
  const [sheetCases, setSheetCases]   = useState([]);
  const [loadingCases, setLoadingCases] = useState(false);
  const [casesError, setCasesError]   = useState('');
  const casesLoadedRef = useRef(false);

  const [importing, setImporting]         = useState(false);
  const [importResult, setImportResult]   = useState(null); // { added, skipped }
  const [importError, setImportError]     = useState('');


  // Row selection / merge
  const [selecting, setSelecting]     = useState(false);
  const launchQueue = useLaunchQueue();   // ads queued for the Relaunch tab's launcher (rocket buttons)
  const [selectedRows, setSelectedRows] = useState(new Set());
  const [mergeDialog, setMergeDialog]   = useState(null); // { names, canonical }

  // CPL comparison (prev calendar month vs last 7 days)
  const [cplRows, setCplRows]     = useState([]);
  const [cplLoading, setCplLoading] = useState(false);
  const [cplError, setCplError]   = useState('');

  // GHL is still used for Cases (ghlContacts below).

  // Hyros CSV reports — thank you page UTM data (PST dates)
  const [hyrosReportsByDate, setHyrosReportsByDate] = useState({});
  useEffect(() => {
    fetch(`${BASE}/api/hyros/reports`)
      .then(r => r.json())
      .then(d => {
        if (!d.ok) return;
        const map = {};
        for (const r of (d.reports || [])) map[r.date] = r.totalLeads;
        setHyrosReportsByDate(map);
      })
      .catch(() => {});
  }, []);

  // ── Derived merge maps ──────────────────────────────────────────────────────
  // Manual merge groups + auto state-fold groups: ad names identical except a
  // standalone state-code segment combine under the state-less base name.
  // Names already in a manual group are left alone (manual wins).
  const allMergeGroups = useMemo(() => {
    const manualMembers = new Set(mergeGroups.flatMap(g => g.members));
    const byBase = new Map();
    for (const a of allAds) {
      const name = (a.name || '').trim();
      if (!name || manualMembers.has(name)) continue;
      const base = stripStateSegments(name);
      if (!byBase.has(base)) byBase.set(base, new Set());
      byBase.get(base).add(name);
    }
    const combined = [...mergeGroups];
    for (const [base, set] of byBase) {
      if (set.size < 2) continue;
      const idx = combined.findIndex(g => g.canonical === base);
      if (idx >= 0) {
        combined[idx] = { ...combined[idx], members: [...new Set([...combined[idx].members, ...set])] };
      } else {
        combined.push({ canonical: base, members: [...set], auto: true });
      }
    }
    return combined;
  }, [mergeGroups, allAds]);

  const memberToCanonical = useMemo(() => {
    const map = {};
    for (const g of allMergeGroups) for (const m of g.members) map[m] = g.canonical;
    return map;
  }, [allMergeGroups]);

  const absorbedMembers = useMemo(() => {
    const set = new Set();
    for (const g of allMergeGroups)
      for (const m of g.members)
        if (m !== g.canonical) set.add(m);
    return set;
  }, [allMergeGroups]);

  // Fetch aggregated insights for custom date range; clear when range is cleared
  useEffect(() => {
    if (!rangeStart || !rangeEnd || rangeStart > rangeEnd) {
      setRangeAds(null); setRangeError(''); setLoadingRange(false); return;
    }
    let cancelled = false;
    setRangeAds(null); setLoadingRange(true); setRangeError('');
    apiFetch(`/api/facebook/ads?start=${rangeStart}&end=${rangeEnd}`)
      .then(data => { if (!cancelled) { setRangeAds(data); setRangeError(data.incomplete ? 'Selected date range is incomplete or cached because some Facebook accounts could not refresh. Try Sync Now after the cooldown.' : ''); setLoadingRange(false); } })
      .catch(err  => { if (!cancelled) { setRangeError(err.message); setLoadingRange(false); } });
    return () => { cancelled = true; };
  }, [rangeStart, rangeEnd, gridRefresh]);

  // Fetch ad-level insights restricted to the lead-cutoff window.
  // FB returns each ad with results/spend aggregated over [leadCutoffDate, today], so the
  // cells become "leads generated since X" instead of lifetime totals.
  useEffect(() => {
    if (!leadCutoffEnabled || !leadCutoffDate) {
      setLeadCutoffAds(null); setLeadCutoffError(''); setLeadCutoffLoading(false); return;
    }
    let cancelled = false;
    setLeadCutoffAds(null); setLeadCutoffLoading(true); setLeadCutoffError('');
    const today = pacificDay();
    apiFetch(`/api/facebook/ads?start=${leadCutoffDate}&end=${today}`)
      .then(data => { if (!cancelled) { setLeadCutoffAds(data); setLeadCutoffError(data.incomplete ? 'Lead-date results are incomplete or cached because some Facebook accounts could not refresh. Try Sync Now after the cooldown.' : ''); setLeadCutoffLoading(false); } })
      .catch(err  => { if (!cancelled) { setLeadCutoffError(err.message); setLeadCutoffLoading(false); } });
    return () => { cancelled = true; };
  }, [leadCutoffEnabled, leadCutoffDate, gridRefresh]);

  // Grid source priority: manual range > lead cutoff window > lifetime
  // adNames (row visibility) is still derived from allAds + ad-creation cutoff elsewhere.
  const [mode,setMode] = useState(()=>localStorage.getItem('trackingMode') === 'meta' ? 'meta' : 'submission');
  const native=mode!=='meta';
  const todayPT=pacificDay();
  const [winsOnly,showWins]=useState(false);
  const [minWins,setMinWins]=useState(2);
  const [delivery,setDelivery]=useState(null);
  const [retryWins,retry]=useState(0);
  const winVersion=todayPT+'/'+gridRefresh+'/'+retryWins;
  const winReport=useTrackingReport(winsOnly?daysBefore(todayPT,13):'',todayPT,winVersion,'submission');
  useEffect(()=>{
    if(!winsOnly || delivery?.version===winVersion) return;
    let stopped=false;
    apiFetch('/api/facebook/daily?level=ad&full=true&spendOnly=true&start='+daysBefore(todayPT,20)+'&end='+todayPT)
      .then(rows=>{
        if(!Array.isArray(rows)) throw Error();
        if(!stopped) setDelivery({rows,version:winVersion});
      }).catch(()=>{if(!stopped) setDelivery({error:true,version:winVersion});});
    return ()=>{stopped=true;};
  },[winsOnly,winVersion,todayPT,delivery]);

  const history=useMemo(()=>historyStart(allAds,todayPT),[allAds,todayPT]);
  const custom=!!(rangeStart && rangeEnd && rangeStart<=rangeEnd);
  const since=custom ? rangeStart : leadCutoffEnabled && leadCutoffDate ? leadCutoffDate : history;
  const until=custom ? rangeEnd : todayPT;
  const sourceAds=custom ? rangeAds : leadCutoffEnabled && leadCutoffDate ? leadCutoffAds : allAds;
  const report=useTrackingReport(native && allAds.length ? since : '',until,gridRefresh,mode);
  const historyReport=useTrackingReport(native && allAds.length && (history!==since || until!==todayPT) ? history : '',todayPT,gridRefresh,mode);
  const lifetime=history===since && until===todayPT ? report : historyReport;
  const joined=useMemo(()=>joinTracking(sourceAds||[],report?.counts),[sourceAds,report]);
  const nativeReady=!!(native && report?.counts && sourceAds && joined.matched.length);
  const activeAds=nativeReady ? joined.matched : sourceAds || allAds;
  const sourceControl=<div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',fontSize:12,margin:'8px 0'}}>
    <label>Lead source <select disabled={cplLoading} value={mode} onChange={e=>{setMode(e.target.value);localStorage.setItem('trackingMode',e.target.value);setCplRows([]);}}>
      <option value="submission">Hyros - Last click per submission</option><option value="meta">Meta results</option>
    </select></label>
    <span role="status" style={{color:native&&!nativeReady?'#d97706':'var(--text-muted)'}}>
      {nativeReady ? (report.stale?'Last good data. ':report.loading?'Refreshing. ':'')+report.stages+' state stages / '+report.credits+' credits / '+report.unmatched+' stages without ad IDs. Meta spend. Updated '+new Date(report.at).toLocaleTimeString()
       : !native ? 'Showing Meta results and spend.' : (report?.error || (report?.counts && sourceAds ? 'No matching Hyros IDs.' : report?.progress ? 'Loading journeys '+report.progress.done+' / '+report.progress.total+'.' : 'Loading Hyros and Meta reports.'))+' Showing Meta results until matched.'}
    </span>
    {native && report?.error && <button className="btn btn--sm" onClick={()=>setGridRefresh(v=>v+1)}>Retry</button>}
    {native && <details><summary>Attribution</summary><small>Each qualifying state stage counts once for the last ad clicked before it. Repeat submissions count when Hyros records separate stages. Later clicks keep earlier credits intact.</small></details>}
  </div>;

  // ── Load from IndexedDB ─────────────────────────────────────────────────────
  async function loadFromDB() {
    const [insights, ads, adDaily, syncTime, deleted, merges] = await Promise.all([
      dbGetAll('fbDailyInsights'),
      dbGetAll('fbAds'),
      dbGetAll('adDailyInsights'),
      dbGetMeta('lastSync'),
      dbGetMeta('deletedAds'),
      dbGetMeta('mergeGroups'),
    ]);
    setAllDailyInsights(insights);
    setAllAds(ads);
    setAllAdDailyInsights(adDaily);
    setLastSync(syncTime);
    setDeletedAds(new Set(deleted || []));
    setMergeGroups(merges || []);
    return ads;
  }

  // ── Cases fetch — loads from cache instantly, re-fetches from API if stale ───
  async function loadCases() {
    if (casesLoadedRef.current) return;
    casesLoadedRef.current = true;
    setLoadingCases(true);
    setCasesError('');
    try {
      // Show cached GHL contacts + sheet cases immediately
      const [cachedGhl, cachedCases] = await Promise.all([
        dbGetAll('ghlContacts'),
        dbGetMeta('sheetCasesData'),
      ]);
      if (cachedGhl.length)      setGhlContacts(cachedGhl);
      if (cachedCases?.cases)    setSheetCases(cachedCases.cases);

      // Re-fetch from APIs only if stale
      const now          = new Date().toISOString();
      const lastGhlSync  = await dbGetMeta('lastGhlSync');
      const ghlStale     = !lastGhlSync  || (Date.now() - new Date(lastGhlSync).getTime()          > 3600 * 1000);
      const casesStale   = !cachedCases  || (Date.now() - new Date(cachedCases.fetchedAt).getTime() > 1800 * 1000);
      const since        = new Date(Date.now() - 2 * 365 * 864e5).toISOString();

      if (!ghlStale && !casesStale) { setLoadingCases(false); return; }

      const [freshGhl, sheetData] = await Promise.all([
        ghlStale  ? apiFetch(`/api/ghl/contacts?start=${encodeURIComponent(since)}&end=${encodeURIComponent(now)}`) : Promise.resolve(null),
        casesStale ? apiFetch('/api/sheets/cases') : Promise.resolve(null),
      ]);

      if (freshGhl) {
        await dbUpsert('ghlContacts', freshGhl);
        await dbSetMeta('lastGhlSync', now);
        setGhlContacts(await dbGetAll('ghlContacts'));
      }
      if (sheetData) {
        await dbSetMeta('sheetCasesData', { cases: sheetData, fetchedAt: now });
        setSheetCases(sheetData);
      }
    } catch (err) {
      setCasesError(err.message);
      casesLoadedRef.current = false;
    } finally {
      setLoadingCases(false);
    }
  }

  // Load cases on-demand only — fires when the user opens the per-ad case modal.
  // Previously ran on every Ads Tracking mount, which triggered a 2-year GHL contacts
  // pagination (~26k+ contacts) regardless of whether the user looked at any cases.
  useEffect(() => {
    if (adDetail) loadCases();
  }, [adDetail]);

  // ── Monthly sheet import ─────────────────────────────────────────────────────
  async function importMonth() {
    if (importing) return;
    setImporting(true);
    setImportError('');
    setImportResult(null);
    try {
      const res = await fetch(`${BASE}/api/sheets/import-month`, { method: 'POST' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || res.statusText);
      setImportResult(json);
      // Bust cases cache so fresh data loads
      await dbSetMeta('sheetCasesData', null);
      casesLoadedRef.current = false;
      await loadCases();
    } catch (err) {
      setImportError(err.message);
    } finally {
      setImporting(false);
    }
  }

  // ── FB sync ─────────────────────────────────────────────────────────────────
  // force=true bypasses the server cache (fresh FB pull) — reserved for explicit
  // user actions; the automatic staleness sync uses the server's prefetched cache
  const sync = useCallback(async (force = false) => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setSyncError('');
    setSyncNote('Starting sync…');
    try {
      const lastSyncTime = await dbGetMeta('lastSync');
      const isFirstSync  = !lastSyncTime;
      const now          = new Date().toISOString();

      setSyncNote('Fetching ads + insights…');
      const dailyPreset = isFirstSync ? 'maximum' : 'last_14d';

      const [ads, dailyRaw] = await Promise.all([
        apiFetch(`/api/facebook/ads?date_preset=maximum${force ? '&force=1' : ''}&_t=${Date.now()}`),
        apiFetch(`/api/facebook/daily?date_preset=${dailyPreset}&_t=${Date.now()}`),
      ]);

      setSyncNote(`Got ${ads.length} ads, ${dailyRaw.length} daily rows — saving…`);

      const dailyRecords = dailyRaw.map(r => ({
        ...r,
        id: `${r.date_start}|${r.campaign_id || r.adset_id || r.ad_id || 'agg'}`,
      }));

      // Merge: if an ad's new results=0 but DB already has results>0 for it,
      // preserve the old count (guards against rate-limited insights wiping data).
      const existingAds = await dbGetAll('fbAds');
      const existingAdsById = new Map(existingAds.map(a => [a.id, a]));
      const existingResultsById = Object.fromEntries(
        existingAds.filter(a => (a.results || 0) > 0).map(a => [a.id, a.results])
      );
      const mergedAds = ads.map(a =>
        ads.incomplete && existingAdsById.get(a.id)?.results != null ? existingAdsById.get(a.id) :
        (a.results || 0) === 0 && existingResultsById[a.id]
          ? { ...a, results: existingResultsById[a.id] }
          : a
      );
      const rateLimited = !mergedAds.some(a => (a.results || 0) > 0) && existingAds.some(a => (a.results || 0) > 0);

      await Promise.all([
        dbUpsert('fbAds', mergedAds),
        dbUpsert('fbDailyInsights', dailyRecords),
      ]);

      const incomplete = ads.incomplete || dailyRaw.incomplete;
      if (!incomplete) await dbSetMeta('lastSync', now);
      await loadFromDB();
      if (incomplete) {
        setSyncNote('Some Facebook accounts could not refresh. Previously saved data is retained; sync is incomplete.');
      } else if (rateLimited) {
        setSyncNote(`⚠ FB rate-limited: leads not returned by API. Try re-syncing in a few minutes.`);
      } else {
        setSyncNote(`Done — ${ads.length} ads loaded`);
      }
    } catch (err) {
      console.error('Sync error:', err);
      setSyncError(err.message);
      setSyncNote('');
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      // Refresh the date-window payload used by the grid, even if the
      // independent lifetime/daily sync failed. Normal server caching applies.
      setGridRefresh(version => version + 1);
    }
  }, []);

  // On mount: load cache, sync FB if stale
  useEffect(() => {
    dbClearStore('sheetImport').catch(() => {});
    dbSetMeta('trackingColumns', null).catch(() => {});
    loadFromDB().then(async cachedAds => {
      const ts    = await dbGetMeta('lastSync');
      const stale = !ts || (Date.now() - new Date(ts).getTime() > 24 * 3600 * 1000);
      if (stale || !hasRankingData(cachedAds)) sync();
    });
  }, []);

  async function resetData() {
    if (!window.confirm('Clear all stored tracking data and re-sync from scratch?')) return;
    await dbClearAll();
    // Don't clear allAds — ad structure (adset IDs, campaign names) is needed for
    // GHL lead matching. It gets refreshed by the upcoming sync() call anyway.
    setAllDailyInsights([]);
    setGhlContacts([]);
    setSheetCases([]);
    setLastSync(null);
    setSyncNote('');
    setSyncError('');
    casesLoadedRef.current = false;
    sync(true);
    loadCases();
  }

  // ── Structure sync — ad metadata only, no insights, minimal API usage ──────
  const syncStructure = useCallback(async () => {
    if (structureSync.running) return;
    setStructureSync(s => ({ ...s, running: true, error: null, accountStatus: {} }));
    try {
      const data = await apiFetch('/api/facebook/structure');
      // Merge into fbAds — preserves existing spend/results for ads that come back,
      // while keeping stale data for any accounts that failed
      if (data.ads?.length) {
        const previous=await dbGetAll('fbAds');
        await dbUpsert('fbAds', mergeAdStructure(previous,data.ads));
        // Reload allAds from DB so the grid updates immediately
        const fresh = await dbGetAll('fbAds');
        setAllAds(fresh);
      }
      setStructureSync({ running: false, accountStatus: data.accountStatus || {}, error: null, lastRun: Date.now() });
    } catch (err) {
      setStructureSync(s => ({ ...s, running: false, error: err.message }));
    }
  }, [structureSync.running]);

  // Auto-trigger structure sync on load if we have no ad structure at all
  useEffect(() => {
    if (allAds.length === 0 && !structureSync.running && !structureSync.lastRun) {
      syncStructure();
    }
  }, [allAds.length, structureSync.running, structureSync.lastRun]);

  // ── Delete an ad permanently ────────────────────────────────────────────────
  async function deleteAd(adName) {
    if (!window.confirm(`Hide "${adName}" from the grid permanently?\n\nYou can restore it later by clearing tracking data.`)) return;
    const next = new Set(deletedAds);
    next.add(adName);
    setDeletedAds(next);
    await dbSetMeta('deletedAds', [...next]);
  }

  // ── Merge selected rows ─────────────────────────────────────────────────────
  function openMergeDialog() {
    const names = [...selectedRows];
    setMergeDialog({ names, canonical: names[0] });
  }

  async function confirmMerge() {
    const { names, canonical } = mergeDialog;
    if (!canonical || !names.includes(canonical)) return;
    // Selected rows can be auto state-fold groups — absorb their raw member
    // names so the manual group fully replaces the auto one
    const expanded = [...new Set(names.flatMap(n => {
      const g = allMergeGroups.find(g => g.canonical === n);
      return g ? [n, ...g.members] : [n];
    }))];
    // Remove any existing groups that overlap these names
    const filtered = mergeGroups.filter(g => !g.members.some(m => expanded.includes(m)));
    const next = [...filtered, { canonical, members: expanded }];
    setMergeGroups(next);
    await dbSetMeta('mergeGroups', next);
    setMergeDialog(null);
    setSelectedRows(new Set());
    setSelecting(false);
  }

  async function unmergeGroup(canonical) {
    const next = mergeGroups.filter(g => g.canonical !== canonical);
    setMergeGroups(next);
    await dbSetMeta('mergeGroups', next);
  }

  // Sync all-time ad-level daily data for specific ad names (selective API pull)
  async function syncAdMax(adNamesList) {
    if (syncingAdMax) return;
    setSyncingAdMax(true);
    setAdMaxNote('');
    try {
      // Resolve all effective names (including merged members)
      const effectiveNames = new Set();
      for (const name of adNamesList) {
        effectiveNames.add(name);
        const group = allMergeGroups.find(g => g.canonical === name);
        if (group) group.members.forEach(m => effectiveNames.add(m));
      }
      // Find FB ad IDs for these names
      const adIds = allAds
        .filter(a => effectiveNames.has((a.name || '').trim()))
        .map(a => a.id)
        .filter(Boolean);
      if (!adIds.length) {
        setAdMaxNote('No FB ad IDs found — run Sync Now first to load ads');
        return;
      }
      setAdMaxNote(`Fetching ${adIds.length} ad IDs across accounts…`);
      const data = await apiFetch(
        `/api/facebook/daily?date_preset=maximum&ad_ids=${encodeURIComponent(adIds.join(','))}`
      );
      const records = data.map(r => ({ ...r, id: `${r.date_start}|${r.ad_id}` }));
      await dbUpsert('adDailyInsights', records);
      const all = await dbGetAll('adDailyInsights');
      setAllAdDailyInsights(all);
      setAdMaxNote(`Synced ${adNamesList.length} ad${adNamesList.length !== 1 ? 's' : ''} · ${records.length} daily rows`);
      setSelectedRows(new Set());
      setSelecting(false);
    } catch (err) {
      setAdMaxNote(`Sync failed: ${err.message.slice(0, 80)}`);
    } finally {
      setSyncingAdMax(false);
    }
  }

  async function fetchCplComparison() {
    setCplLoading(true);
    setCplError('');
    try {
      const now       = new Date();
      const prevEnd   = new Date(now.getFullYear(), now.getMonth(), 0);
      const prevStart = new Date(prevEnd.getFullYear(), prevEnd.getMonth(), 1);
      const last7End  = new Date();
      const last7Start = new Date(Date.now() - 6 * 864e5);
      const fmtDate   = d => d.toISOString().slice(0, 10);

      const [prevFbRes, last7FbRes] = await Promise.all([
        fetch(`${BASE}/api/facebook/campaigns?start=${fmtDate(prevStart)}&end=${fmtDate(prevEnd)}`),
        fetch(`${BASE}/api/facebook/campaigns?start=${pacificDay(last7Start)}&end=${pacificDay(last7End)}`),
      ]);
      if (!prevFbRes.ok || !last7FbRes.ok) throw new Error('Failed to fetch campaign data');
      let [prevCampaigns, last7Campaigns] = await Promise.all([
        prevFbRes.json(), last7FbRes.json(),
      ]);

      if(native) {
        const apply=async(rows,start,end)=>{
          const data=await apiFetch('/api/mva/tracking-leads?start='+start+'&end='+end+'&mode='+mode);
          if(!data.counts) throw Error('Hyros is still loading. Retry after the sync completes.');
          const totals=new Map();
          for(const a of allAds) totals.set(a.campaignId,(totals.get(a.campaignId)||0)+(data.counts[a.id]||0));
          return rows.map(r=>({...r,results:totals.get(r.id)||0}));
        };
        [prevCampaigns,last7Campaigns]=await Promise.all([apply(prevCampaigns,fmtDate(prevStart),fmtDate(prevEnd)),apply(last7Campaigns,pacificDay(last7Start),pacificDay(last7End))]);
      }
      const prevMap  = Object.fromEntries(prevCampaigns.map(c => [c.name, c]));
      const last7Map = Object.fromEntries(last7Campaigns.map(c => [c.name, c]));
      const names    = [...new Set([...Object.keys(prevMap), ...Object.keys(last7Map)])].sort();

      const cpl = (fbCampaign) => {
        const spend = parseFloat(fbCampaign?.spend) || 0;
        const leads = parseFloat(fbCampaign?.results) || 0;
        return leads > 0 ? spend / leads : null;
      };

      const rows = names
        .map(name => ({
          name,
          prevCpl:    cpl(prevMap[name]),
          last7Cpl:   cpl(last7Map[name]),
          prevSpend:  parseFloat(prevMap[name]?.spend)   || 0,
          last7Spend: parseFloat(last7Map[name]?.spend)  || 0,
          prevLeads:  parseFloat(prevMap[name]?.results) || 0,
          last7Leads: parseFloat(last7Map[name]?.results) || 0,
        }))
        .filter(r => r.prevCpl != null || r.last7Cpl != null);

      setCplRows(rows);
    } catch (e) {
      setCplError(e.message);
    } finally {
      setCplLoading(false);
    }
  }

  function toggleRowSelect(adName) {
    setSelectedRows(prev => {
      const next = new Set(prev);
      if (next.has(adName)) next.delete(adName);
      else next.add(adName);
      return next;
    });
  }

  // ── Derived data ────────────────────────────────────────────────────────────
  const states = useMemo(() => {
    const set = new Set();
    for (const a of allAds) {
      const s = extractState(a.campaignName);
      if (s) set.add(s);
    }
    return [...set].sort();
  }, [allAds]);

  const orderedStates = useMemo(() => {
    if (!colOrder) return states;
    const existing = colOrder.filter(s => states.includes(s));
    const newOnes  = states.filter(s => !colOrder.includes(s));
    return [...existing, ...newOnes];
  }, [states, colOrder]);

  // Earliest createdTime per canonical ad name (from FB createdTime field)
  const firstCreated = useMemo(() => {
    const map = {};
    for (const a of allAds) {
      const raw = (a.name || '').trim();
      if (!raw || !a.createdTime) continue;
      const canonical = memberToCanonical[raw] || raw;
      const d = a.createdTime.slice(0, 10); // 'YYYY-MM-DD'
      if (!map[canonical] || d < map[canonical]) map[canonical] = d;
    }
    return map;
  }, [allAds, memberToCanonical]);

  // Ad names: from FB ads only, excluding deleted, absorbed members, and cutoff-filtered ads
  const adNames = useMemo(() => {
    const seen  = new Set();
    const names = [];
    for (const a of allAds) {
      const name = (a.name || '').trim();
      if (!name || seen.has(name) || deletedAds.has(name) || absorbedMembers.has(name)) continue;
      const canonical = memberToCanonical[name] || name;
      // Cutoff filter: hide ads whose earliest creation date is before the cutoff
      if (!winsOnly && cutoffEnabled && cutoffDate) {
        const created = firstCreated[canonical];
        if (created && created < cutoffDate) continue;
      }
      seen.add(name);
      names.push(name);
    }
    // Auto state-fold groups can have a canonical that isn't a real ad name
    // (e.g. no plain "0308-IG SC-1-img" ad exists); give them a row when any
    // member is visible
    const rawNames = new Set(allAds.map(a => (a.name || '').trim()));
    for (const g of allMergeGroups) {
      if (seen.has(g.canonical) || rawNames.has(g.canonical)) continue;
      if (deletedAds.has(g.canonical) || absorbedMembers.has(g.canonical)) continue;
      if (!g.members.some(m => rawNames.has(m) && !deletedAds.has(m))) continue;
      if (!winsOnly && cutoffEnabled && cutoffDate) {
        const created = firstCreated[g.canonical];
        if (created && created < cutoffDate) continue;
      }
      seen.add(g.canonical);
      names.push(g.canonical);
    }
    return names;
  }, [allAds, deletedAds, absorbedMembers, memberToCanonical, firstCreated, cutoffEnabled, cutoffDate, allMergeGroups,winsOnly]);

  const sheetByName = {};

  // Grid: FB result counts per ad per state, summed from each ad's insights.
  // Two independent cutoffs with different semantics:
  //   - cutoffDate (ad name cutoff): which ads to DISPLAY in the grid — filters adNames
  //     by ad creation date. Ads created before this date don't get a row at all.
  //   - leadCutoffDate: WHICH LEADS TO COUNT — only leads generated on or after this date
  //     contribute to each cell, with event counts applied by ad ID before grouping.
  const leadsMap = useMemo(() => {
    const map = {};
    for (const adName of adNames) { map[adName] = {}; for (const st of states) map[adName][st] = 0; }

    for (const a of activeAds) {
      const rawName = (a.name || '').trim();
      const state   = extractState(a.campaignName);
      if (!rawName || !state || deletedAds.has(rawName)) continue;
      const adName  = memberToCanonical[rawName] || rawName;

      const fbResults = a.results || 0;
      if (map[adName]?.[state] !== undefined)
        map[adName][state] += fbResults;
    }
    return map;
  }, [adNames, states, activeAds, deletedAds, memberToCanonical]);

  // Alias for backward-compat with existing grid render references
  const grid = leadsMap;

  // ── Cases grid (sheet cases attributed via GHL UTM) ────────────────────────
  const ghlByPhone = useMemo(() => {
    const map = {};
    for (const c of ghlContacts) {
      const key = (c.phone || '').replace(/\D/g, '').slice(-10);
      if (!key) continue;
      // Prefer contacts that have UTM attribution data
      if (!map[key] || (!map[key].utmContent && c.utmContent)) map[key] = c;
    }
    return map;
  }, [ghlContacts]);

  // Write GHL UTM data + col E status for all sheet rows once GHL contacts are loaded
  useEffect(() => {
    if (!ghlContacts.length || !sheetCases.length) return;

    // Name-based fallback: normalized full name
    const ghlByName = {};
    for (const c of ghlContacts) {
      const key = (c.name || '').toLowerCase().replace(/\s+/g, '');
      if (key && (!ghlByName[key] || (!ghlByName[key].utmContent && c.utmContent))) ghlByName[key] = c;
    }

    // Pass 1 — build best UTM per phone across all GHL contacts AND already-enriched sheet cases
    // This powers the "Referral" detection: if a case has no GHL UTM but shares a phone
    // with a case that does, it inherits that attribution.
    const phoneToUTM = {};
    for (const c of ghlContacts) {
      const phone = (c.phone || '').replace(/\D/g, '').slice(-10);
      if (!phone) continue;
      if (!phoneToUTM[phone] || (!phoneToUTM[phone].utmContent && c.utmContent)) phoneToUTM[phone] = c;
    }
    for (const sc of sheetCases) {
      if (!sc.utmContent) continue;
      const phone = (sc.phone || '').replace(/\D/g, '').slice(-10);
      if (phone && !phoneToUTM[phone]?.utmContent) {
        phoneToUTM[phone] = { utmContent: sc.utmContent, utmCampaign: sc.utmCampaign, utmAdset: sc.utmAdset, utmTerm: sc.utmTerm, dateAdded: sc.date };
      }
    }

    const toEnrich   = [];
    const statusOnly = [];
    const tagIds     = new Set(); // all GHL contact IDs to tag as "signed" (new + previously matched)

    // Tag GHL contacts for ALL cases that have a match — including already-enriched ones
    for (const sc of sheetCases) {
      const pk = (sc.phone || '').replace(/\D/g, '').slice(-10);
      const nk = (sc.name  || '').toLowerCase().replace(/\s+/g, '');
      const c  = (pk && ghlByPhone[pk]) || (nk && ghlByName[nk]) || null;
      if (c?.id) tagIds.add(c.id);
    }

    // Pass 2 — classify each unenriched case
    for (const sc of sheetCases) {
      if (sc.utmContent) continue; // already has data in sheet col I

      const phoneKey = (sc.phone || '').replace(/\D/g, '').slice(-10);
      const nameKey  = (sc.name  || '').toLowerCase().replace(/\s+/g, '');
      const contact  = (phoneKey && ghlByPhone[phoneKey]) || (nameKey && ghlByName[nameKey]) || null;

      function buildRow(src, status) {
        const missingDate = !sc.date && src.dateAdded;
        return {
          rowIndex:     sc.rowIndex,
          ghlContactId: src.id || null,
          utmCampaign:  src.utmCampaign || '',
          utmAdset:     src.utmAdset    || '',
          utmContent:   src.utmContent  || '',
          utmTerm:      src.utmTerm     || '',
          status,
          date: missingDate ? new Date(src.dateAdded).toLocaleDateString('en-US') : undefined,
        };
      }

      if (contact?.utmContent) {
        // Determine if this is the same person or a referral by comparing names
        const scName   = (sc.name      || '').toLowerCase().replace(/\s+/g, '');
        const cName    = (contact.name || '').toLowerCase().replace(/\s+/g, '');
        const samePerson = scName && cName && (scName === cName || scName.includes(cName) || cName.includes(scName));
        toEnrich.push(buildRow(contact, samePerson ? 'Matched' : 'Referral'));
      } else if (phoneKey && phoneToUTM[phoneKey]?.utmContent) {
        toEnrich.push(buildRow(phoneToUTM[phoneKey], 'Referral'));
      } else if (contact) {
        statusOnly.push({ rowIndex: sc.rowIndex, status: 'No attribution' });
      } else {
        statusOnly.push({ rowIndex: sc.rowIndex, status: 'No match' });
      }
    }

    if (toEnrich.length) {
      fetch(`${BASE}/api/sheets/enrich-utm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toEnrich),
      }).catch(err => console.warn('UTM enrich error:', err.message));

    }

    // Tag ALL matched GHL contacts as "signed" (new + previously enriched)
    if (tagIds.size) {
      fetch(`${BASE}/api/ghl/tag-contacts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contactIds: [...tagIds], tags: ['signed'] }),
      }).catch(err => console.warn('GHL tag error:', err.message));
    }
    if (statusOnly.length) {
      fetch(`${BASE}/api/sheets/mark-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(statusOnly),
      }).catch(err => console.warn('Mark status error:', err.message));
    }
  }, [ghlContacts, sheetCases]); // eslint-disable-line react-hooks/exhaustive-deps

  // Match cases from column I (ad name) — populated by sheet or just-enriched GHL data
  const attributedCases = useMemo(() => {
    const start = rangeStart ? rangeStart : null;
    const end   = rangeEnd   ? rangeEnd   : null;
    return sheetCases
      .map(sc => {
        if (sc.utmContent) return sc;
        const key = (sc.phone || '').replace(/\D/g, '').slice(-10);
        const contact = ghlByPhone[key];
        return contact ? { ...sc, utmContent: contact.utmContent } : null;
      })
      .filter(sc => {
        if (!sc?.utmContent) return false;
        if (!sc.date) return !start; // no date = only show when no range set
        const d = sc.date.slice(0, 10);
        if (start && d < start) return false;
        if (end   && d > end)   return false;
        return true;
      });
  }, [sheetCases, ghlByPhone, rangeStart, rangeEnd]);

  const caseGrid = useMemo(() => {
    const map = {};
    for (const adName of adNames) {
      map[adName] = {};
      for (const st of states) map[adName][st] = 0;
    }
    for (const c of attributedCases) {
      const rawAdName = (c.utmContent || '').trim();
      const canonical = memberToCanonical[rawAdName] || rawAdName;
      const st = (c.state || '').toUpperCase();
      if (map[canonical]?.[st] !== undefined) {
        map[canonical][st]++;
      }
    }
    return map;
  }, [adNames, states, attributedCases, memberToCanonical]);

  // Spend per ad per state — from aggregated insights in activeAds
  const spendGrid = useMemo(() => {
    const map = {};
    for (const adName of adNames) { map[adName] = {}; for (const st of states) map[adName][st] = 0; }
    for (const a of activeAds) {
      const rawName = (a.name || '').trim();
      const st      = extractState(a.campaignName);
      if (!rawName || !st || deletedAds.has(rawName)) continue;
      const adName  = memberToCanonical[rawName] || rawName;
      if (map[adName]?.[st] !== undefined)
        map[adName][st] += parseFloat(a.spend) || 0;
    }
    return map;
  }, [adNames, states, activeAds, deletedAds, memberToCanonical]);

  // Adset sizes: how many ads are in each adset (across all states)
  const adsetSizes = useMemo(() => {
    const map = {};
    for (const a of allAds) {
      if (a.adsetId) map[a.adsetId] = (map[a.adsetId] || 0) + 1;
    }
    return map;
  }, [allAds]);

  // Cell status per adName × state: 'solo' (green) | 'shared' (blue) | 'off' (none)
  // One pass over the active ads (filtering all ads per ad × state took ~3 s per recompute)
  const cellStatus = useMemo(() => {
    const live = {};   // canonical ad → state → 'solo' | 'shared'
    for (const a of allAds) {
      if ((a.effectiveStatus || a.status) !== 'ACTIVE') continue;
      const raw = (a.name || '').trim();
      const canonical = memberToCanonical[raw] || raw;
      const st = extractState(a.campaignName);
      if (!canonical || !st) continue;
      const row = live[canonical] || (live[canonical] = {});
      if ((adsetSizes[a.adsetId] || 1) === 1) row[st] = 'solo';
      else if (!row[st]) row[st] = 'shared';
    }
    const map = {};
    for (const adName of adNames) {
      map[adName] = {};
      for (const st of states) map[adName][st] = live[adName]?.[st] || 'off';
    }
    return map;
  }, [adNames, states, allAds, memberToCanonical, adsetSizes]);

  // First used: earliest date among all members' ad names
  const firstUsed = useMemo(() => {
    const map = {};
    const toCheck = new Set([...adNames, ...allMergeGroups.flatMap(g => g.members)]);
    for (const rawName of toCheck) {
      const iso = parseAdNameDate(rawName);
      if (!iso) continue;
      const canonical = memberToCanonical[rawName] || rawName;
      if (!map[canonical] || iso < map[canonical]) map[canonical] = iso;
    }
    return map;
  }, [adNames, allMergeGroups, memberToCanonical]);

  // Whether an ad has ever existed in a campaign for a given state (any status)
  const usedInState = useMemo(() => {
    const map = {};
    for (const a of allAds) {
      const rawName = (a.name || '').trim();
      const st      = extractState(a.campaignName);
      if (!rawName || !st) continue;
      const adName  = memberToCanonical[rawName] || rawName;
      if (!map[adName]) map[adName] = {};
      map[adName][st] = true;
    }
    return map;
  }, [allAds, memberToCanonical]);

  // Last time an ad ran in each state. FB has no direct "last delivered" field;
  // updatedTime (last modification — usually the moment it was paused) is the
  // proxy, with "active" overriding it for ads currently running.
  const lastUsedGrid = useMemo(() => {
    const map = {};
    for (const a of allAds) {
      const rawName = (a.name || '').trim();
      const st      = extractState(a.campaignName);
      if (!rawName || !st) continue;
      const adName = memberToCanonical[rawName] || rawName;
      if (!map[adName]) map[adName] = {};
      const cell = map[adName][st] || (map[adName][st] = { active: false, last: null });
      if ((a.effectiveStatus || a.status) === 'ACTIVE') cell.active = true;
      const t = a.updatedTime || a.createdTime;
      if (t && (!cell.last || t > cell.last)) cell.last = t;
    }
    return map;
  }, [allAds, memberToCanonical]);

  // Ad names with ad-level daily data synced (the ✓ badge), computed once instead of per row
  const dailySyncedNames = useMemo(() => {
    const ids = new Set(allAdDailyInsights.map(r => r.ad_id));
    return new Set(allAds.filter(a => ids.has(a.id)).map(a => a.name?.trim()));
  }, [allAdDailyInsights, allAds]);

  // Most recent activity per ad across all states
  const lastUsedByAd = useMemo(() => {
    const map = {};
    for (const [adName, byState] of Object.entries(lastUsedGrid)) {
      let active = false, last = null;
      for (const c of Object.values(byState)) {
        if (c.active) active = true;
        if (c.last && (!last || c.last > last)) last = c.last;
      }
      map[adName] = { active, last };
    }
    return map;
  }, [lastUsedGrid]);

  const [target,setTarget]=useState('');
  const [opportunity,setOpportunity]=useState('');
  const [explanation,setExplanation]=useState(null);
  const rankingAds=useMemo(()=>native && lifetime?.counts ? joinTracking(allAds,lifetime.counts).matched : allAds,[allAds,native,lifetime]);
  const nativeRanking=!!(native && lifetime?.counts);
  const rankingReady=useMemo(()=>hasRankingData(rankingAds),[rankingAds]);
  const rankingInput=useMemo(()=>({
    ads:rankingAds, canonical:memberToCanonical, stateOf:a=>extractState(a.campaignName),
    daily:nativeRanking?allAdDailyInsights.map(r=>({...r,results:lifetime.byAd[r.ad_id]?.[r.date_start]||0})):allAdDailyInsights, states, hidden:deletedAds
  }),[rankingAds,nativeRanking,lifetime,memberToCanonical,allAdDailyInsights,states,deletedAds]);
  const potential=useMemo(()=>rankingReady ? rankCreatives({...rankingInput,target}) : new Map(),[rankingReady,rankingInput,target]);
  const replay=useMemo(()=>explanation===''?replayPotential(rankingInput):null,[explanation,rankingInput]);
  function changeOpportunity(st,mode) {
    setTarget(st);
    setOpportunity(mode);
    if (st || mode) {setSortKey('potential');setSortDir('desc');}
  }
  const opportunityTools=!rankingReady ? <small role="status">
    {syncing || !allAds.length ? 'Loading potential scores from Meta history...' : 'Potential unavailable. Synced ads have no spend and results. Retry Sync Now.'}
  </small> : <>
    <small role="status">{nativeRanking ? 'Potential uses Hyros event history from '+history+' and Meta spend.' : 'Potential uses Meta history.'}{native && !nativeRanking && (lifetime?.error ? ' '+lifetime.error : ' Loading Hyros history...')}</small>
    <PotentialTools states={states} target={target} mode={opportunity} change={changeOpportunity}
      reset={()=>changeOpportunity('','')} explain={()=>setExplanation('')}/>
    {explanation!==null && (explanation==='' || potential.has(explanation)) &&
      <PotentialDialog item={potential.get(explanation)} close={()=>setExplanation(null)} replay={replay}/>}
  </>;

  const sortedAdNames = useMemo(() => {
    return [...adNames].sort((a, b) => {
      if (sortKey==='potential') {
        const x=potential.get(a), y=potential.get(b);
        if (!x || !y) return Number(!!y)-Number(!!x);
        return (x.score-y.score)*(sortDir==='asc'?1:-1) || y.total.leads-x.total.leads || a.localeCompare(b);
      }
      // Unused-first state sort: ads never run in this state on top (by total
      // leads), then ads already run there (by leads in this state)
      if (sortKey.startsWith('unused:')) {
        const st    = sortKey.slice(7);
        const aUsed = usedInState[a]?.[st] ? 1 : 0;
        const bUsed = usedInState[b]?.[st] ? 1 : 0;
        if (aUsed !== bUsed) return aUsed - bUsed;
        if (!aUsed) {
          const at = states.reduce((s, s2) => s + (grid[a]?.[s2] || 0), 0);
          const bt = states.reduce((s, s2) => s + (grid[b]?.[s2] || 0), 0);
          return bt - at;
        }
        return (grid[b]?.[st] || 0) - (grid[a]?.[st] || 0);
      }
      // Reuse-candidate state sort: ads last used in this state over the
      // dormancy threshold ago on top — oldest month first, most leads in this
      // state first within a month. Active/recent/never-used ads sink below,
      // ordered by leads in this state.
      if (sortKey.startsWith('reuse:')) {
        const st = sortKey.slice(6);
        const cutoff = Date.now() - reuseMonths * 30 * 24 * 3600 * 1000;
        const infoFor = n => {
          const c = lastUsedGrid[n]?.[st];
          const leads = grid[n]?.[st] || 0;
          if (!c?.last || c.active || new Date(c.last).getTime() >= cutoff)
            return { dormant: false, leads };
          return { dormant: true, month: c.last.slice(0, 7), leads };
        };
        const ai = infoFor(a), bi = infoFor(b);
        if (ai.dormant !== bi.dormant) return ai.dormant ? -1 : 1;
        if (ai.dormant && ai.month !== bi.month) return ai.month < bi.month ? -1 : 1;
        return bi.leads - ai.leads;
      }
      // Ads with no date always sink to the bottom regardless of sort direction
      if (sortKey === 'date') {
        const aHas = !!firstUsed[a], bHas = !!firstUsed[b];
        if (aHas && !bHas) return -1;
        if (!aHas && bHas) return 1;
        if (!aHas && !bHas) return 0;
        const av = firstUsed[a], bv = firstUsed[b];
        if (av < bv) return sortDir === 'asc' ? -1 : 1;
        if (av > bv) return sortDir === 'asc' ?  1 : -1;
        return 0;
      }
      let av, bv;
      if (sortKey === 'name') {
        av = a.toLowerCase(); bv = b.toLowerCase();
        if (av < bv) return sortDir === 'asc' ? -1 : 1;
        if (av > bv) return sortDir === 'asc' ?  1 : -1;
        return 0;
      } else if (sortKey === 'spend') {
        av = states.reduce((s, st) => s + (spendGrid[a]?.[st] || 0), 0);
        bv = states.reduce((s, st) => s + (spendGrid[b]?.[st] || 0), 0);
      } else if (sortKey === 'cpl') {
        const aLeads = states.reduce((s, st) => s + (grid[a]?.[st] || 0), 0);
        const bLeads = states.reduce((s, st) => s + (grid[b]?.[st] || 0), 0);
        const aSpend = states.reduce((s, st) => s + (spendGrid[a]?.[st] || 0), 0);
        const bSpend = states.reduce((s, st) => s + (spendGrid[b]?.[st] || 0), 0);
        av = aLeads > 0 ? aSpend / aLeads : Infinity;
        bv = bLeads > 0 ? bSpend / bLeads : Infinity;
      } else if (sortKey === 'cpc') {
        const aCases = states.reduce((s, st) => s + (caseGrid[a]?.[st] || 0), 0);
        const bCases = states.reduce((s, st) => s + (caseGrid[b]?.[st] || 0), 0);
        const aSpend = states.reduce((s, st) => s + (spendGrid[a]?.[st] || 0), 0);
        const bSpend = states.reduce((s, st) => s + (spendGrid[b]?.[st] || 0), 0);
        av = aCases > 0 ? aSpend / aCases : Infinity;
        bv = bCases > 0 ? bSpend / bCases : Infinity;
      } else if (sortKey === 'lastUsed') {
        const aa = lastUsedByAd[a], bb = lastUsedByAd[b];
        av = aa?.active ? Number.MAX_SAFE_INTEGER : (aa?.last ? new Date(aa.last).getTime() : 0);
        bv = bb?.active ? Number.MAX_SAFE_INTEGER : (bb?.last ? new Date(bb.last).getTime() : 0);
      } else if (sortKey === 'total') {
        av = states.reduce((s, st) => s + (grid[a]?.[st] || 0), 0);
        bv = states.reduce((s, st) => s + (grid[b]?.[st] || 0), 0);
      } else if (sortKey === 'totalCases') {
        av = states.reduce((s, st) => s + (caseGrid[a]?.[st] || 0), 0);
        bv = states.reduce((s, st) => s + (caseGrid[b]?.[st] || 0), 0);
      } else {
        av = grid[a]?.[sortKey] || 0;
        bv = grid[b]?.[sortKey] || 0;
      }
      // Zeros always sink to the bottom regardless of sort direction
      const aZero = av === 0 || av === Infinity;
      const bZero = bv === 0 || bv === Infinity;
      if (aZero && !bZero) return 1;
      if (!aZero && bZero) return -1;
      if (av < bv) return sortDir === 'asc' ? -1 : 1;
      if (av > bv) return sortDir === 'asc' ?  1 : -1;
      return 0;
    });
  }, [adNames, potential, sortKey, sortDir, grid, caseGrid, spendGrid, firstUsed, states, usedInState, lastUsedByAd, lastUsedGrid, reuseMonths]);

  const winData=delivery?.version===winVersion ? delivery : null;
  const winError=winData?.error || winReport?.error || winReport?.stale;
  const winReady=!!(winsOnly && !winError && winData?.rows && winReport?.byAd && !winReport.loading);
  const wins=useMemo(()=>winReady?recentWins({
    ads:allAds,daily:winData.rows,byAd:winReport.byAd,end:todayPT,
    stateOf:a=>extractState(a.campaignName),canonical:memberToCanonical,hidden:deletedAds,min:minWins
  }):new Map(),[winReady,winData,winReport,allAds,todayPT,memberToCanonical,deletedAds,minWins]);
  function winLabel(name){
    return wins.get(name)?.map(w=><div key={w.id} style={{fontSize:12,color:'var(--green)',whiteSpace:'normal',marginTop:5,lineHeight:1.45}} title={'Ad '+w.id+' / Last spend '+w.last}>
      <b>{w.state} &middot; ${w.cpl.toFixed(2)} CPL</b> vs ${w.goal} goal &middot; {w.leads} leads<br/>
      Started {w.first.slice(5)} &middot; ${w.spend.toFixed(2)} spent
    </div>);
  }
  const winControl=<><label style={{display:'inline-flex',alignItems:'center',gap:6,fontSize:13}}>
    <input type="checkbox" checked={winsOnly} onChange={e=>showWins(e.target.checked)}/> Recent wins
  </label>
  {winsOnly && <>
    <select aria-label="Minimum winning leads" value={minWins} onChange={e=>setMinWins(+e.target.value)} style={{background:'var(--surface)',color:'var(--text)',padding:6,border:'1px solid var(--border)',borderRadius:6}}>
      {[1,2,3,5].map(n=><option key={n} value={n}>{n}+ leads</option>)}
    </select>
    <small style={{flexBasis:'100%',lineHeight:1.5}} role="status">
      {winError?'Recent wins unavailable. ':!winReady?'Checking Meta spend and Hyros submissions... ':winData.rows.incomplete?'Partial or cached Meta data. Some wins may be missing. ':!wins.size?'No qualifying tests. ':''}
      {winError && <button onClick={()=>retry(v=>v+1)}>Retry</button>}
      {' '}Tests started in the last 14 days, including restarts after 7 days without spend. Green figures use Hyros submissions and Meta spend per ad ID through today at or below state goal. Creation cutoff ignored. Other columns keep their selected dates and source.
    </small>
  </>}</>;
  const matchingAdNames = useMemo(() => {
    const base = sortedAdNames.filter(n=>{
      if (winsOnly && !wins.has(n)) return false;
      if (hideCityAds && isCityAd(n)) return false;
      if (!rankingReady) return true;
      const item=potential.get(n);
      return (!target || item?.available.includes(target)) && (!opportunity || item?.tags.includes(opportunity));
    });
    if (!filterTags.length) return base;
    const tags = filterTags.map(t => t.toLowerCase());
    return base.filter(name => {
      const n = name.toLowerCase();
      return filterMode === 'or'
        ? tags.some(t => n.includes(t))
        : tags.every(t => n.includes(t));
    });
  }, [sortedAdNames, filterTags, filterMode, hideCityAds, target, opportunity, potential, rankingReady,winsOnly,wins]);

  // Use the same all-history, merged state membership as the unused-state sort.
  const byStateCount = useMemo(() => {
    const groups = new Map();
    for (const name of matchingAdNames) {
      const count = Object.keys(usedInState[name] || {}).length;
      if (!groups.has(count)) groups.set(count, []);
      groups.get(count).push(name);
    }
    return groups;
  }, [matchingAdNames, usedInState]);
  const visibleAdNames = stateCountFilter === '' ? matchingAdNames : (byStateCount.get(Number(stateCountFilter)) || []);
  const stateCountControl = (
    <label title="Distinct campaign states across synced history, including paused and zero-spend placements. Copies in one state count once."
      style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-muted)' }}>
      States used
      <select aria-label="States used" value={stateCountFilter} onChange={e => setStateCountFilter(e.target.value)}
        style={{ font: 'inherit', color: 'var(--text)', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px', cursor: 'pointer' }}>
        <option value="">Any count</option>
        {Array.from({length: Math.max(states.length, Number(stateCountFilter))}, (_, i) => i + 1).map(n =>
          <option key={n} value={n}>{n} {n === 1 ? 'state' : 'states'}{!mobile && ' (' + (byStateCount.get(n)?.length || 0) + ')'}</option>
        )}
      </select>
    </label>
  );

  function startColResize(key, defaultW, e) {
    e.preventDefault(); e.stopPropagation();
    const startX = e.clientX, startW = colWidths[key] ?? defaultW;
    const onMove = ev => setColWidths(p => ({ ...p, [key]: Math.max(40, startW + ev.clientX - startX) }));
    const onUp   = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function startRowResize(adName, e) {
    e.preventDefault(); e.stopPropagation();
    const startY = e.clientY, startH = rowHeights[adName] ?? 36;
    const onMove = ev => setRowHeights(p => ({ ...p, [adName]: Math.max(28, startH + ev.clientY - startY) }));
    const onUp   = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function handleSort(key) {
    // Unused-first and reuse modes have a fixed order; clicking again turns them off
    if (key.startsWith('unused:') || key.startsWith('reuse:')) {
      if (sortKey === key) { setSortKey('spend'); setSortDir('desc'); }
      else { setSortKey(key); setSortDir('desc'); }
      return;
    }
    if (sortKey === key) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    // lastUsed defaults ascending: longest-dormant ads (reuse candidates) on top
    else { setSortKey(key); setSortDir(key === 'name' || key === 'lastUsed' ? 'asc' : 'desc'); }
  }

  function onColDragStart(i) { dragColRef.current = i; }
  function onColDragOver(e, i) { e.preventDefault(); setDragOverCol(i); }
  function onColDrop(i) {
    if (dragColRef.current === null || dragColRef.current === i) {
      dragColRef.current = null; setDragOverCol(null); return;
    }
    const next = [...orderedStates];
    const [moved] = next.splice(dragColRef.current, 1);
    next.splice(i, 0, moved);
    setColOrder(next);
    lsSet('trackingColOrder', JSON.stringify(next));
    dragColRef.current = null; setDragOverCol(null);
  }

  const { chartStart, chartEnd } = useMemo(() => {
    const today = pacificDay();
    if (rangeStart && rangeEnd) return { chartStart: rangeStart, chartEnd: rangeEnd };
    if (chartPeriod === 'all')   return { chartStart: null, chartEnd: null };
    if (chartPeriod === 'today') return { chartStart: today, chartEnd: today };
    const start = new Date(Date.now() - parseInt(chartPeriod) * 864e5).toISOString().slice(0, 10);
    return { chartStart: start, chartEnd: today };
  }, [chartPeriod, rangeStart, rangeEnd]);

  const chartData = useMemo(() => {
    const fbMap = {};
    for (const row of allDailyInsights) {
      const date = row.date_start;
      if (!date) continue;
      if (chartStart && date < chartStart) continue;
      if (chartEnd   && date > chartEnd)   continue;
      if (!fbMap[date]) fbMap[date] = { spend: 0, cpm_sum: 0, cpm_count: 0 };
      fbMap[date].spend += parseFloat(row.spend) || 0;
      if (row.cpm) { fbMap[date].cpm_sum += parseFloat(row.cpm); fbMap[date].cpm_count++; }
    }
    // Only show dates we have CSV data for; clamp FB-only dates to earliest CSV upload
    const dataByDate=nativeReady ? report.daily : hyrosReportsByDate;
    const csvDates = Object.keys(dataByDate);
    const earliestCsv = nativeReady ? since : csvDates.length ? csvDates.sort()[0] : null;
    const allDates = new Set([
      ...Object.keys(fbMap).filter(d => earliestCsv && d >= earliestCsv),
      ...csvDates.filter(d => {
        if (chartStart && d < chartStart) return false;
        if (chartEnd   && d > chartEnd)   return false;
        return true;
      }),
    ]);
    return [...allDates].sort().map(date => {
      const fb     = fbMap[date] || { spend: 0, cpm_sum: 0, cpm_count: 0 };
      const leads  = dataByDate[date] || 0;
      const spend  = +(fb.spend).toFixed(2);
      const cpm    = fb.cpm_count > 0 ? +(fb.cpm_sum / fb.cpm_count).toFixed(2) : null;
      const cpl    = leads > 0 && spend > 0 ? +(spend / leads).toFixed(2) : null;
      return { date: date.slice(5), leads, spend, cpm, cpl };
    });
  }, [allDailyInsights, hyrosReportsByDate, chartStart, chartEnd, nativeReady, report, since]);


  function saveAccountName(state, name) {
    const next = { ...accountNames, [state]: name.trim() || state };
    setAccountNames(next);
    lsSet('trackingAccountNames', JSON.stringify(next));
    setEditingState(null);
  }

  function accountLabel(state) {
    return accountNames[state] || state;
  }

  const activeMetric = CHART_METRICS.find(m => m.key === chartMetric);

  // ── AI Chat context snapshot ─────────────────────────────────────────────────
  const chatContext = useMemo(() => {
    const totalSpend  = activeAds.reduce((s, a) => s + (parseFloat(a.spend) || 0), 0);
    const totalLeads  = adNames.reduce((s, a) => s + states.reduce((ss, st) => ss + (leadsMap[a]?.[st] || 0), 0), 0);
    const overallCPL  = totalLeads > 0 ? (totalSpend / totalLeads).toFixed(2) : null;

    // Per-state summary
    const byState = {};
    for (const st of states) {
      const leads = adNames.reduce((s, a) => s + (leadsMap[a]?.[st] || 0), 0);
      const spend = adNames.reduce((s, a) => s + (spendGrid[a]?.[st] || 0), 0);
      const cases = adNames.reduce((s, a) => s + (caseGrid[a]?.[st] || 0), 0);
      byState[st] = {
        leads,
        spend: parseFloat(spend.toFixed(2)),
        cases,
        cpl: leads > 0 ? parseFloat((spend / leads).toFixed(2)) : null,
      };
    }

    // Per-ad summary (all ads, sorted by leads)
    const byAd = adNames
      .map(name => {
        const leads = states.reduce((s, st) => s + (leadsMap[name]?.[st] || 0), 0);
        const spend = states.reduce((s, st) => s + (spendGrid[name]?.[st] || 0), 0);
        const cases = states.reduce((s, st) => s + (caseGrid[name]?.[st] || 0), 0);
        // Include per-state breakdown for this ad so Claude can see where each ad's cases came from
        const stateBreakdown = {};
        for (const st of states) {
          const stLeads = leadsMap[name]?.[st] || 0;
          const stCases = caseGrid[name]?.[st] || 0;
          if (stLeads > 0 || stCases > 0) {
            stateBreakdown[st] = { leads: stLeads, cases: stCases };
          }
        }
        return {
          name,
          leads,
          spend: parseFloat(spend.toFixed(2)),
          cases,
          cpl: leads > 0 ? parseFloat((spend / leads).toFixed(2)) : null,
          cpc: cases > 0 ? parseFloat((spend / cases).toFixed(2)) : null,
          stateBreakdown,
        };
      })
      .sort((a, b) => b.leads - a.leads);

    return {
      leadSource:nativeReady?'Hyros '+mode:'Meta',
      dateRange: rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : { preset: chartPeriod || 'all' },
      totals: { spend: parseFloat(totalSpend.toFixed(2)), leads: totalLeads, cpl: overallCPL ? parseFloat(overallCPL) : null },
      byState,
      ads: byAd,
      adCount: adNames.length,
      stateCount: states.length,
    };
  }, [mode, nativeReady, activeAds, adNames, states, leadsMap, spendGrid, caseGrid, rangeStart, rangeEnd, chartPeriod]);

  // ── Render ──────────────────────────────────────────────────────────────────
  const [view,setView] = useState('States');
  const [panel,setPanel] = useState('');
  const [wide,setWide] = useState(()=>localStorage.getItem('trackingColumns')==='all');
  const showScore = wide || sortKey==='potential' || panel==='Potential' || !!(target || opportunity);
  const sorts = {date:'Created',lastUsed:'Last used',name:'Ad name',potential:'Potential',spend:'Spend',cpl:'CPL',cpc:'Cost per case',total:'Leads',totalCases:'Cases'};
  const toggle = name => <button className="btn btn--sm" aria-expanded={panel===name}
    onClick={()=>setPanel(panel===name?'':name)}>{name} {panel===name?'−':'+'}</button>;
  const filters = [
    !winsOnly && cutoffEnabled && 'Created since '+cutoffDate,
    leadCutoffEnabled && 'Leads since '+leadCutoffDate,
    hideCityAds && 'City ads hidden', target && 'Test in '+target, opportunity
  ].filter(Boolean);
  const dataTools = <div className="at-tools">
    {sourceControl}
    <div className="at-line">
          {/* Ad structure status row */}
          {(() => {
            const statuses = structureSync.accountStatus;
            const accounts = Object.keys(statuses);
            const okCount  = accounts.filter(a => statuses[a] === 'ok').length;
            const failed   = accounts.filter(a => statuses[a] !== 'ok');
            return (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {structureSync.running ? (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    Syncing ad structure… (no insights, minimal API usage)
                  </span>
                ) : accounts.length > 0 ? (
                  <>
                    <span style={{ fontSize: 11, color: okCount === accounts.length ? 'var(--green-dark)' : '#d97706' }}>
                      Ad structure: {allAds.length} ads · {okCount}/{accounts.length} accounts loaded
                    </span>
                    {failed.length > 0 && (
                      <span style={{ fontSize: 11, color: '#fb9292' }}>
                        ({failed.length} failed — rate limited)
                      </span>
                    )}
                  </>
                ) : allAds.length > 0 ? (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {allAds.length} ads loaded from cache
                  </span>
                ) : null}
                {structureSync.error && (
                  <span style={{ fontSize: 11, color: '#fb9292' }}>Structure sync failed: {structureSync.error}</span>
                )}
                <button
                  className="btn btn--sm"
                  onClick={syncStructure}
                  disabled={structureSync.running || syncing}
                  title="Fetch ad names, IDs and campaign structure only — no insights, minimal API usage"
                  style={{ fontSize: 11 }}
                >
                  {structureSync.running ? 'Syncing structure…' : '↻ Sync Structure'}
                </button>
              </div>
            );
          })()}
        {loadingCases && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Loading cases…</span>}
        {casesError && <span style={{ fontSize: 11, color: '#fb9292' }}>{casesError}</span>}
        {importing && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Importing monthly cases…</span>}
        {!importing && importResult && (
          <span style={{ fontSize: 11, color: 'var(--green-dark)' }}>
            Imported: +{importResult.added} new · {importResult.skipped} already present
          </span>
        )}
        {importError && (
          <span style={{ fontSize: 11, color: '#fb9292' }} title={importError}>
            Import failed — {importError.slice(0, 60)}
          </span>
        )}
        <button
          className="btn btn--sm"
          onClick={importMonth}
          disabled={importing}
          title="Import current month's cases into the master sheet"
        >
          {importing ? 'Importing…' : 'Import Month'}
        </button>
            <button className="btn btn--sm" onClick={resetData} disabled={syncing} title="Clear all stored data and re-sync">
              Reset
            </button>
    </div>
  </div>;
  if (mobile) return (
    <MobileTracking stateCountControl={<div className="at-mobile">
      {stateCountControl}{winControl}
      <details><summary>Potential {target} {opportunity}</summary>{opportunityTools}</details>
      <details><summary>Lead source · {nativeReady?'Hyros':'Meta'} {native&&!nativeReady?'(fallback)':''}</summary>{sourceControl}</details>
    </div>}
      potential={potential} openScore={setExplanation} rankFirst={sortKey==='potential'} releaseSort={()=>setSortKey('date')} winLabel={winsOnly?winLabel:null} discover={!!(opportunity||target||winsOnly)} adNames={visibleAdNames} grid={grid} states={states} stateLabel={accountLabel}
      createdOf={name => firstCreated[memberToCanonical[name] || name]}
      leadsSince={rangeAds ? `${rangeStart} to ${rangeEnd}` : leadCutoffEnabled ? leadCutoffDate : 'all time'}
      lastSync={lastSync ? timeAgo(lastSync) : null} syncing={syncing} onSync={() => sync(false)} loading={leadCutoffLoading} />
  );

  return (
    <div className="at-page">
      <div className="at-line at-head">
        <div className="tab-title">Ads Tracking</div>
        <nav aria-label="Tracking views">
          {['States','Trends','CPL comparison','Creative library'].map(v=>
            <button key={v} aria-pressed={view===v} onClick={()=>{setView(v);setPanel('');}}>{v}</button>)}
        </nav>
        <div className="at-line at-right">
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Last synced: {lastSync ? timeAgo(lastSync) : 'never'}
            </span>
            {launchQueue.length > 0 && (
              <button
                className="btn btn--sm"
                style={{ borderColor: 'var(--green)', color: 'var(--green-dark)' }}
                onClick={openLauncher}
                title={`Open the Relaunch tab with these ads: ${launchQueue.join(', ')}`}
              >
                Open launcher ({launchQueue.length})
              </button>
            )}
            <button
              className="btn btn--sm btn--primary"
              onClick={() => sync(false)}
              disabled={syncing}
              title="Loads from the server's cache (kept fresh by the bot). For a guaranteed-fresh pull, text 'refresh' to the Telegram bot first — it uses the backup app's API quota."
            >
              {syncing ? 'Syncing…' : 'Sync Now'}
            </button>

          {toggle('Data')}
        </div>
      </div>
      <div hidden={panel!=='Data'}>{dataTools}</div>
      {panel!=='Data' && (structureSync.error || importError || casesError || Object.values(structureSync.accountStatus).some(x=>x!=='ok')) &&
        <button className="btn btn--sm" onClick={()=>setPanel('Data')}>Check data sync</button>}
          {syncing && syncNote && (
            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{syncNote}</span>
          )}
          {!syncing && syncNote && !syncError && (
            <span style={{ fontSize: 11, color: 'var(--green-dark)' }}>{syncNote}</span>
          )}
          {syncError && (
            <span style={{ fontSize: 11, color: '#fb9292' }}>
              Sync failed — {syncError}
            </span>
          )}
      {(loadingRange || leadCutoffLoading) && (
        <div role="status" style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
          Refreshing leads for the selected dates...
        </div>
      )}
      {(rangeError || (leadCutoffEnabled && leadCutoffError)) && (
        <div role="status" style={{ fontSize: 12, color: '#f2bd65', marginBottom: 12 }}>
          {rangeError || leadCutoffError}
        </div>
      )}
      <div hidden={view!=='Creative library'}>
      <CreativeLibrary ads={allAds} merges={allMergeGroups} deleted={deletedAds} />
      </div>
      {view!=='Creative library' && <div className="at-line at-range">
        <button className="at-source" onClick={()=>setPanel('Data')} title="Change lead source">
          {nativeReady?'Hyros submissions':native?'Meta fallback':'Meta results'} · Meta spend
        </button>
        {native && (!nativeReady || report.stale) && <span role="status">{report?.error || (report?.stale?'Cached data':'Waiting for Hyros matches')}</span>}
            {CHART_PERIODS.map(p => (
              <button key={p.key} className={`btn btn--sm${chartPeriod === p.key ? ' btn--primary' : ''}`} onClick={() => {
                const today = pacificDay();
                setChartPeriod(p.key);
                if (p.key === 'all') {
                  setRangeStart(''); setRangeEnd('');
                } else if (p.key === 'today') {
                  setRangeStart(today); setRangeEnd(today);
                } else {
                  const start = pacificDay(Date.now() - (parseInt(p.key) - 1) * 864e5);
                  setRangeStart(start); setRangeEnd(today);
                }
              }}>
                {p.label}
              </button>
            ))}
            <span style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 4 }}>|</span>
            <DateRangePicker
              start={rangeStart}
              end={rangeEnd}
              onChange={(s, e) => { setRangeStart(s); setRangeEnd(e); setChartPeriod(''); }}
            />
      </div>}
      {view==='Trends' && <>
      {/* Charts */}
      <div style={{ marginBottom: 32 }}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            {CHART_METRICS.map(m => (
              <button key={m.key} className={`btn btn--sm${chartMetric === m.key ? ' btn--primary' : ''}`} onClick={() => setChartMetric(m.key)}>
                {m.label}
              </button>
            ))}
          </div>
        </div>
        <div style={{ background: 'var(--surface)', borderRadius: 12, border: '1px solid var(--border)', padding: '20px 8px 8px' }}>
          {chartData.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text-muted)', fontSize: 13 }}>
              {syncing ? 'Loading data…' : 'No data yet — click Sync Now'}
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={220}>
              <LineChart data={chartData} margin={{ top: 4, right: 24, bottom: 4, left: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: 'var(--text-muted)' }} />
                <YAxis tick={{ fontSize: 10, fill: 'var(--text-muted)' }} />
                <Tooltip content={<CustomTooltip metricKey={chartMetric} />} />
                <Line type="linear" dataKey={chartMetric} stroke={activeMetric?.color || '#3a8f5c'} dot={false} strokeWidth={2} connectNulls />
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
      </>}
      <div hidden={view!=='States'}>
      <section className="at-filters">
        <div className="at-line">
        <div style={{ display: 'flex', alignItems: 'center', gap: 0, border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', background: 'var(--bg)' }}>
          <input
            aria-label="Filter ads by keyword" type="text"
            value={filterInput}
            onChange={e => setFilterInput(e.target.value)}
            onKeyDown={e => {
              if ((e.key === 'Enter' || e.key === ',') && filterInput.trim()) {
                e.preventDefault();
                const tag = filterInput.trim().replace(/,$/, '');
                if (tag && !filterTags.includes(tag)) setFilterTags(t => [...t, tag]);
                setFilterInput('');
              }
              if (e.key === 'Backspace' && !filterInput && filterTags.length) {
                setFilterTags(t => t.slice(0, -1));
              }
            }}
            placeholder="Keyword + Enter"
            style={{ fontSize: 12, padding: '5px 10px', border: 'none', background: 'transparent', color: 'var(--text)', outline: 'none', minWidth: 180 }}
          />
        </div>
        {stateCountControl}{winControl}
          {toggle('Filters')}{toggle('Potential')}
          <div className="at-line at-right">
            <label>Sort <select value={sortKey} onChange={e=>handleSort(e.target.value)}>
              {!sorts[sortKey] && <option value={sortKey}>{sortKey}</option>}
              {Object.entries(sorts).map(([key,label])=><option key={key} value={key}>{label}</option>)}
            </select></label>
            <button className="btn btn--sm" aria-label="Reverse sort" onClick={()=>setSortDir(d=>d==='asc'?'desc':'asc')} disabled={/^(unused|reuse):/.test(sortKey)}>{sortDir==='asc'?'↑':'↓'}</button>
            <button className="btn btn--sm" aria-pressed={wide} onClick={()=>{localStorage.setItem('trackingColumns',wide?'states':'all');setWide(!wide);}}>{wide?'State focus':'All columns'}</button>
        <button
          className={`btn btn--sm${selecting ? ' btn--primary' : ''}`}
          onClick={() => { setSelecting(s => !s); setSelectedRows(new Set()); }}
        >
          {selecting ? 'Cancel Select' : 'Select Rows'}
        </button>
          </div>
        {filterTags.length > 0 && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              {filterTags.map(tag => (
                <span key={tag} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, padding: '2px 8px', borderRadius: 12, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }}>
                  {tag}
                  <button onClick={() => setFilterTags(t => t.filter(x => x !== tag))} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0, fontSize: 12, lineHeight: 1 }}>×</button>
                </span>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 0, border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', fontSize: 11 }}>
              {['or', 'and'].map(m => (
                <button key={m} onClick={() => setFilterMode(m)} style={{ padding: '3px 10px', border: 'none', cursor: 'pointer', fontWeight: filterMode === m ? 700 : 400, background: filterMode === m ? 'var(--surface)' : 'transparent', color: filterMode === m ? 'var(--text)' : 'var(--text-muted)', textTransform: 'uppercase', fontSize: 10, letterSpacing: '0.05em' }}>
                  {m}
                </button>
              ))}
            </div>
            <button onClick={() => { setFilterTags([]); setFilterInput(''); }} style={{ fontSize: 11, padding: '2px 8px', borderRadius: 4, border: '1px solid var(--border)', background: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>
              Clear
            </button>
          </>
        )}
      </div>
        <div hidden={panel!=='Filters'}><div className="at-line at-tools">
        {/* Ad name cutoff — controls which ads appear in the grid */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-muted)', userSelect: 'none' }} title="Hide ads whose earliest creation date is before this date">
          <input
            type="checkbox"
            checked={!winsOnly && cutoffEnabled} disabled={winsOnly}
            onChange={e => setCutoffEnabled(e.target.checked)}
            style={{ accentColor: 'var(--green)', width: 13, height: 13 }}
          />
          Ads created after
          <input
            type="date"
            value={cutoffDate}
            onChange={e => setCutoffDate(e.target.value)}
            disabled={winsOnly || !cutoffEnabled}
            style={{
              fontSize: 11, padding: '1px 4px', borderRadius: 4,
              border: '1px solid var(--border)', background: 'var(--bg)',
              color: cutoffEnabled ? 'var(--text)' : 'var(--text-muted)',
              opacity: cutoffEnabled ? 1 : 0.5,
            }}
          />
        </label>
        {/* Lead cutoff — restricts cell values to leads GENERATED on/after this date (and matching spend). Independent of the ad cutoff. */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-muted)', userSelect: 'none' }} title="Only counts leads generated on or after this date. Ads created earlier still appear in the grid (subject to the ad name cutoff) — they show just the leads they earned in this window. Spend in cells is also restricted to this window so CPL stays meaningful.">
          <input
            type="checkbox"
            checked={leadCutoffEnabled}
            onChange={e => setLeadCutoffEnabled(e.target.checked)}
            style={{ accentColor: 'var(--green)', width: 13, height: 13 }}
          />
          Leads generated after
          <input
            type="date"
            value={leadCutoffDate}
            onChange={e => setLeadCutoffDate(e.target.value)}
            disabled={!leadCutoffEnabled}
            style={{
              fontSize: 11, padding: '1px 4px', borderRadius: 4,
              border: '1px solid var(--border)', background: 'var(--bg)',
              color: leadCutoffEnabled ? 'var(--text)' : 'var(--text-muted)',
              opacity: leadCutoffEnabled ? 1 : 0.5,
            }}
          />
        </label>
        {/* City ads toggle — hides ads named for a city/county (lubbock, bexar, harris, tarrant) */}
        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-muted)', userSelect: 'none' }} title={`Hide city-specific ads — names containing: ${CITY_TERMS.join(', ')}`}>
          <input
            type="checkbox"
            checked={hideCityAds}
            onChange={e => { setHideCityAds(e.target.checked); lsSet('hideCityAds', e.target.checked ? '1' : '0'); }}
            style={{ accentColor: 'var(--green)', width: 13, height: 13 }}
          />
          Hide city ads
        </label>
        </div></div>
        <div hidden={panel!=='Potential'} className="at-tools">{opportunityTools}</div>
        {panel!=='Filters' && filters.length>0 && <button className="at-summary" onClick={()=>setPanel(target||opportunity?'Potential':'Filters')}>{filters.join('   ·   ')}</button>}
      </section>
      <div className="at-line at-stats">
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          {(winsOnly || target || opportunity || stateCountFilter || filterTags.length > 0 || hideCityAds) ? `${visibleAdNames.length} of ${adNames.length} ads` : `${adNames.length} unique ads`}
          {deletedAds.size > 0 && ` · ${deletedAds.size} hidden`}
          {(rangeStart && rangeEnd) && ` · ${rangeStart} – ${rangeEnd}`}
        </span>
        {sortKey.startsWith('reuse:') && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-muted)' }}>
            Dormant for
            <select
              value={reuseMonths}
              onChange={e => {
                const v = parseInt(e.target.value, 10);
                setReuseMonths(v);
                lsSet('reuseThresholdMonths', String(v));
              }}
            >
              <option value={2}>2+ months</option>
              <option value={3}>3+ months</option>
            </select>
          </label>
        )}
        <span> {orderedStates.length} states</span>
        <span className="at-right"><b>Leads</b> | <em>Cases</em> &nbsp; · &nbsp; Click a state for options</span>
      </div>

      {adNames.length>0 && !visibleAdNames.length && <p>No creatives match these filters. Try another state or clear a filter.</p>}
      {adNames.length === 0 ? (
        <div className="empty">
          <div className="empty-icon">📊</div>
          <div className="empty-title">{syncing ? 'Loading…' : 'No data yet'}</div>
          <div className="empty-desc">
            {syncing ? 'This may take a moment on first sync.' : 'Click "Sync Now" to load your ads and leads.'}
          </div>
        </div>
      ) : (
        <div className="tracking-grid-wrap" tabIndex={0} role="region" aria-label="Ad performance by state">
          <table className="tracking-grid" style={{ tableLayout: 'fixed' }}>
            <colgroup>
              {selecting && <col style={{ width: 32 }} />}
              <col style={{ width: colWidths.adName ?? 240 }} />
              {showScore && <>
              <col style={{ width: 136 }} />
              </>}
              {wide && <>
              <col style={{ width: colWidths.date  ?? 90 }} />
              <col style={{ width: colWidths.lastUsed ?? 90 }} />
              <col style={{ width: colWidths.spend ?? 80 }} />
              </>}
              <col style={{ width: colWidths.cpl   ?? 70 }} />
              {wide && <>
              <col style={{ width: colWidths.cpc   ?? 70 }} />
              </>}
              <col style={{ width: colWidths.total      ?? 65 }} />
              {wide && <>
              <col style={{ width: colWidths.totalCases ?? 65 }} />
              </>}
              {orderedStates.map(st => <col key={st} style={{ width: colWidths[st] ?? 62 }} />)}
            </colgroup>
            <thead>
              <tr>
                {selecting && <th className="tracking-th-state" style={{ width: 32 }} />}
                <th className="tracking-th-ad tracking-th-sortable" onClick={() => handleSort('name')}>
                  Ad Name {sortKey === 'name' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('adName', 240, e)} />
                </th>
              {showScore && <>
                <th className="tracking-th-state tracking-th-sortable" aria-sort={sortKey==='potential'?(sortDir==='desc'?'descending':'ascending'):'none'}>
                  <button type="button" style={{background:'none',border:0,color:'inherit',cursor:'pointer',font:'inherit'}} onClick={()=>handleSort('potential')}>Potential {sortKey==='potential' && <SortArrow dir={sortDir} />}</button>
                </th>
              </>}
              {wide && <>
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('date')}>
                  Date Created {sortKey === 'date' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('date', 90, e)} />
                </th>
                <th
                  className="tracking-th-state tracking-th-sortable"
                  onClick={() => handleSort('lastUsed')}
                  title="Most recent activity across all states — sort ascending to surface long-dormant ads worth reusing"
                >
                  Last Used {sortKey === 'lastUsed' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('lastUsed', 90, e)} />
                </th>
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('spend')} style={{ color: '#94a3b8' }}>
                  Spend {sortKey === 'spend' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('spend', 80, e)} />
                </th>
              </>}
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('cpl')} style={{ color: '#82d9a2' }}>
                  CPL {sortKey === 'cpl' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('cpl', 70, e)} />
                </th>
              {wide && <>
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('cpc')} style={{ color: '#3b82f6' }}>
                  CPC {sortKey === 'cpc' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('cpc', 70, e)} />
                </th>
              </>}
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('total')}>
                  Leads {sortKey === 'total' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('total', 65, e)} />
                </th>
              {wide && <>
                <th className="tracking-th-state tracking-th-sortable" onClick={() => handleSort('totalCases')} style={{ color: '#3b82f6' }}>
                  Cases {sortKey === 'totalCases' && <SortArrow dir={sortDir} />}
                  <div className="col-resize-handle" onMouseDown={e => startColResize('totalCases', 65, e)} />
                </th>
              </>}
                {orderedStates.map((state, i) => {
                  const colSpend = visibleAdNames.reduce((s, a) => s + (spendGrid[a]?.[state] || 0), 0);
                  const colLeads = visibleAdNames.reduce((s, a) => s + (grid[a]?.[state]      || 0), 0);
                  const colCases = visibleAdNames.reduce((s, a) => s + (caseGrid[a]?.[state]  || 0), 0);
                  return (
                  <th
                    key={state}
                    className={`tracking-th-state${dragOverCol === i ? ' tracking-th-drag-over' : ''}`}
                    draggable
                    onDragStart={() => onColDragStart(i)}
                    onDragOver={e => onColDragOver(e, i)}
                    onDrop={() => onColDrop(i)}
                    onDragEnd={() => { dragColRef.current = null; setDragOverCol(null); }}
                  >
                    <button className="at-state" aria-pressed={sortKey===state || sortKey.endsWith(':'+state)} popoverTarget={'at-'+state}
                      title={accountLabel(state)+' · Sort and view totals'}
                      aria-label={state+' options'}
                      onClick={e=>{
                        const rect=e.currentTarget.getBoundingClientRect();
                        const menu=document.getElementById('at-'+state);
                        menu.style.left=Math.max(6,Math.min(rect.left,window.innerWidth-195))+'px';
                        menu.style.top=Math.max(6,Math.min(rect.bottom,window.innerHeight-325))+'px';
                      }}>
                      {state} {sortKey===state?<SortArrow dir={sortDir}/>:sortKey.endsWith(':'+state)?'•':'⌄'}
                      {accountLabel(state)!==state && <small>{accountLabel(state)}</small>}
                      <small>{colLeads || colCases ? colLeads+' | '+colCases : '—'}</small>
                    </button>
                    <div popover="auto" className="at-menu" id={'at-'+state} draggable={false}
                      onDragStart={e=>{e.preventDefault();e.stopPropagation();}}
                      onClick={e=>{if(e.target.closest('.tracking-sort-btn'))e.currentTarget.hidePopover();}}>
                      {editingState === state ? (
                        <form style={{ margin: 0 }} onSubmit={e => { e.preventDefault(); saveAccountName(state, editValue); }}>
                          <input
                            autoFocus
                            className="tracking-name-input"
                            value={editValue}
                            onChange={e => setEditValue(e.target.value)}
                            onBlur={() => saveAccountName(state, editValue)}
                            onClick={e => e.stopPropagation()}
                          />
                        </form>
                      ) : (
                        <button
                          className="tracking-acct-name"
                          title="Click to rename"
                          onClick={e => { e.stopPropagation(); setEditingState(state); setEditValue(accountNames[state] || accountLabel(state)); }}
                        >
                          {accountLabel(state)}
                        </button>
                      )}
                      <button
                        className={`tracking-sort-btn${sortKey === state ? ' tracking-sort-btn--active' : ''}`}
                        onClick={e => { handleSort(state); }}
                        title="Sort by this column"
                      >
                        Sort by leads {sortKey === state && <SortArrow dir={sortDir} />}
                      </button>
                      <button
                        className={`tracking-sort-btn${sortKey === `unused:${state}` ? ' tracking-sort-btn--active' : ''}`}
                        onClick={e => { handleSort(`unused:${state}`); }}
                        title="Ads never run in this state first (by total leads), then used ads (by leads here). Click again to turn off."
                      >
                        Unused first
                      </button>
                      <button
                        className={`tracking-sort-btn${sortKey === `reuse:${state}` ? ' tracking-sort-btn--active' : ''}`}
                        onClick={e => { handleSort(`reuse:${state}`); }}
                        title={`Ads last used in ${state} over ${reuseMonths} months ago on top — oldest month first, most leads here first within a month. Click again to turn off.`}
                      >
                        Reuse dormant ads
                      </button>
                      <div className="col-stat-block">
                        {colLeads > 0 && <span style={{ color: '#82d9a2', fontWeight: 700 }}>{colLeads} leads</span>}
                        {colCases > 0 && <span style={{ color: '#3b82f6', fontWeight: 700 }}>{colCases} cases</span>}
                        {colSpend > 0 && <span style={{ color: '#64748b' }}>${colSpend.toLocaleString('en-US', { maximumFractionDigits: 0 })}</span>}
                        {colSpend > 0 && colLeads > 0 && <span style={{ color: '#82d9a2' }}>CPL ${(colSpend / colLeads).toFixed(0)}</span>}
                        {colSpend > 0 && colCases > 0 && <span style={{ color: '#3b82f6' }}>CPC ${(colSpend / colCases).toFixed(0)}</span>}
                      </div>
                    </div>
                    <div className="col-resize-handle" onMouseDown={e => startColResize(state, 62, e)} />
                  </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visibleAdNames.map(adName => {
                const row        = grid[adName]      || {};
                const caseRow    = caseGrid[adName]  || {};
                const spendRow   = spendGrid[adName] || {};
                const mergeGroup = allMergeGroups.find(g => g.canonical === adName);
                const totalLeads = orderedStates.reduce((s, st) => s + (row[st]     || 0), 0);
                const totalCases = orderedStates.reduce((s, st) => s + (caseRow[st] || 0), 0);
                const totalSpend = orderedStates.reduce((s, st) => s + (spendRow[st] || 0), 0);
                const cpl        = totalLeads > 0 ? totalSpend / totalLeads : null;
                const cpc        = totalCases > 0 ? totalSpend / totalCases : null;
                const isSelected = selectedRows.has(adName);
                return (
                  <tr key={adName} className={isSelected ? 'tracking-row-selected' : ''} onClick={selecting ? () => toggleRowSelect(adName) : undefined} style={{ height: rowHeights[adName] ?? undefined, ...(selecting ? { cursor: 'pointer' } : {}) }}>
                    {selecting && (
                      <td className="tracking-td-cell" style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleRowSelect(adName)}
                          onClick={e => e.stopPropagation()}
                          style={{ accentColor: 'var(--green)', width: 14, height: 14 }}
                        />
                      </td>
                    )}
                    <td className="tracking-td-ad" title={adName}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                        <span className="tracking-ad-name">{adName}</span>
                        {mergeGroup && (
                          <span className="tracking-merge-badge">{mergeGroup.members.length} ads</span>
                        )}
                        {(mergeGroup ? mergeGroup.members : [adName]).some(n => dailySyncedNames.has(n)) && (
                          <span className="tracking-synced-badge" title="Ad-level daily data synced">✓</span>
                        )}
                        {!selecting && (
                          <>
                            <button
                              className="ad-row-sync-btn"
                              onClick={e => { e.stopPropagation(); syncAdMax([adName]); }}
                              disabled={syncingAdMax}
                              title="Sync all-time daily data for this ad"
                            >
                              ↻
                            </button>
                            <button
                              className="ad-row-sync-btn"
                              onClick={e => { e.stopPropagation(); launchQueue.includes(adName) ? unqueueLaunch(adName) : queueLaunch(adName); }}
                              title={launchQueue.includes(adName)
                                ? 'Queued for the launcher — click to remove'
                                : 'Add to the launcher (pick as many ads as you like, then "Open launcher" at the top)'}
                              style={launchQueue.includes(adName) ? { background: 'var(--green-light)', borderColor: 'var(--green)' } : undefined}
                            >
                              🚀
                            </button>
                            <button
                              className="ad-row-delete-btn"
                              onClick={e => { e.stopPropagation(); deleteAd(adName); }}
                              title="Hide this ad permanently"
                            >
                              ×
                            </button>
                          </>
                        )}
                      </div>
                      {winsOnly && winLabel(adName)}
                      <div className="row-resize-handle" onMouseDown={e => startRowResize(adName, e)} />
                    </td>
              {showScore && <>
                    <td className="tracking-td-total"><Score item={potential.get(adName)} open={setExplanation}/></td>
              </>}
              {wide && <>
                    <td className="tracking-td-date">{fmtDateNum(firstUsed[adName])}</td>
                    <td className="tracking-td-date">
                      {lastUsedByAd[adName]?.active
                        ? <span style={{ color: '#82d9a2', fontWeight: 700 }}>Active</span>
                        : fmtDateNum(lastUsedByAd[adName]?.last)}
                    </td>
                    <td className="tracking-td-total" style={{ color: '#94a3b8', fontSize: 12 }}>
                      {totalSpend > 0 ? `$${totalSpend.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '—'}
                    </td>
              </>}
                    <td className="tracking-td-total" style={{ color: '#82d9a2', fontSize: 12 }}>
                      {cpl != null ? `$${cpl.toFixed(0)}` : '—'}
                    </td>
              {wide && <>
                    <td className="tracking-td-total" style={{ color: '#3b82f6', fontSize: 12 }}>
                      {cpc != null ? `$${cpc.toFixed(0)}` : '—'}
                    </td>
              </>}
                    <td className="tracking-td-total" style={{ fontWeight: 700 }}>
                      {totalLeads > 0 ? totalLeads : '—'}
                    </td>
              {wide && <>
                    <td className="tracking-td-total" style={{ fontWeight: 700, color: '#3b82f6' }}>
                      {totalCases > 0 ? totalCases : '—'}
                    </td>
              </>}
                    {orderedStates.map(state => {
                      const leads    = row[state]     || 0;
                      const cases    = caseRow[state] || 0;
                      // lastUsedGrid has a cell for every (canonical ad, state) any ad ran in; scanning
                      // allAds here instead cost ~19k cells × 8k ads per render
                      const everUsed = !!lastUsedGrid[adName]?.[state];
                      const status  = cellStatus[adName]?.[state];
                      const cellBg  = status === 'solo' ? 'rgba(34,197,94,0.12)' : status === 'shared' ? 'rgba(59,130,246,0.12)' : undefined;
                      const lu          = lastUsedGrid[adName]?.[state];
                      const reuseActive = sortKey === `reuse:${state}`;
                      return (
                        <td key={state} className="tracking-td-cell" style={cellBg ? { background: cellBg } : undefined}>
                          {everUsed
                            ? (
                                <button
                                  className="tracking-cell-btn"
                                  onClick={e => { e.stopPropagation(); setAdDetail({ adName, state }); }}
                                  title={lu?.active ? 'Active now' : lu?.last ? `Last used ${fmtDate(lu.last)}` : undefined}
                                  style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1 }}
                                >
                                  <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                    <span className={`cell-leads${leads === 0 ? ' cell-zero' : ''}`}>{leads}</span>
                                    <span className="cell-sep">|</span>
                                    <span className={`cell-cases${cases === 0 ? ' cell-zero' : ''}`}>{cases}</span>
                                  </span>
                                  {reuseActive && (
                                    <span style={{ fontSize: 9, color: lu?.active ? '#16a34a' : '#94a3b8', fontWeight: lu?.active ? 700 : 400 }}>
                                      {lu?.active ? 'active' : lu?.last ? fmtDateNum(lu.last) : ''}
                                    </span>
                                  )}
                                </button>
                              )
                            : <span className="tracking-cell-empty">—</span>
                          }
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                {selecting && <td />}
                <td className="tracking-td-ad tracking-tfoot-label">Total</td>
              {showScore && <>
                <td />
              </>}
              {wide && <>
                <td className="tracking-td-date tracking-tfoot-label" />
                <td className="tracking-td-date tracking-tfoot-label" />
              </>}
                {(() => {
                  const totSpend = visibleAdNames.reduce((s, a) => s + orderedStates.reduce((s2, st) => s2 + (spendGrid[a]?.[st] || 0), 0), 0);
                  const totLeads = visibleAdNames.reduce((s, a) => s + orderedStates.reduce((s2, st) => s2 + (grid[a]?.[st]      || 0), 0), 0);
                  const totCases = visibleAdNames.reduce((s, a) => s + orderedStates.reduce((s2, st) => s2 + (caseGrid[a]?.[st]  || 0), 0), 0);
                  return (<>
              {wide && <>
                    <td className="tracking-td-total tracking-tfoot-label" style={{ color: '#94a3b8' }}>
                      {totSpend > 0 ? `$${totSpend.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : '—'}
                    </td>
              </>}
                    <td className="tracking-td-total tracking-tfoot-label" style={{ color: '#82d9a2' }}>
                      {totLeads > 0 ? `$${(totSpend / totLeads).toFixed(0)}` : '—'}
                    </td>
              {wide && <>
                    <td className="tracking-td-total tracking-tfoot-label" style={{ color: '#3b82f6' }}>
                      {totCases > 0 ? `$${(totSpend / totCases).toFixed(0)}` : '—'}
                    </td>
              </>}
                    <td className="tracking-td-total tracking-tfoot-label" style={{ fontWeight: 700 }}>
                      {totLeads > 0 ? totLeads : '—'}
                    </td>
              {wide && <>
                    <td className="tracking-td-total tracking-tfoot-label" style={{ fontWeight: 700, color: '#3b82f6' }}>
                      {totCases > 0 ? totCases : '—'}
                    </td>
              </>}
                  </>);
                })()}
                {orderedStates.map(state => {
                  const leads = visibleAdNames.reduce((s, a) => s + (grid[a]?.[state]     || 0), 0);
                  const cases = visibleAdNames.reduce((s, a) => s + (caseGrid[a]?.[state] || 0), 0);
                  return (
                    <td key={state} className="tracking-td-total tracking-tfoot-label">
                      {(leads > 0 || cases > 0) ? (
                        <span style={{ display: 'flex', alignItems: 'center', gap: 5, justifyContent: 'center' }}>
                          <span className="cell-leads">{leads}</span>
                          <span className="cell-sep">|</span>
                          <span className="cell-cases">{cases}</span>
                        </span>
                      ) : '—'}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {/* Floating action bar (1+ rows selected) */}
      {selecting && selectedRows.size >= 1 && (
        <div style={{
          position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
          background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 10,
          padding: '10px 18px', display: 'flex', gap: 12, alignItems: 'center',
          boxShadow: '0 4px 24px rgba(0,0,0,0.18)', zIndex: 200, flexWrap: 'wrap',
        }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{selectedRows.size} ad{selectedRows.size !== 1 ? 's' : ''} selected</span>
          <button
            className="btn btn--sm btn--primary"
            onClick={() => syncAdMax([...selectedRows])}
            disabled={syncingAdMax}
            title="Fetch all-time daily data for these ads only (efficient — no full account scan)"
          >
            {syncingAdMax ? 'Syncing…' : 'Sync Max'}
          </button>
          <button
            className="btn btn--sm"
            onClick={() => { queueLaunch([...selectedRows]); setSelectedRows(new Set()); setSelecting(false); }}
            title="Queue these ads for the launcher (stay on this tab; use 'Open launcher' when ready)"
          >
            🚀 Add to launcher
          </button>
          {selectedRows.size >= 2 && (
            <button className="btn btn--sm" onClick={openMergeDialog}>
              Combine
            </button>
          )}
          <button className="btn btn--sm" onClick={() => { setSelectedRows(new Set()); setSelecting(false); }}>
            Cancel
          </button>
          {adMaxNote && (
            <span style={{ fontSize: 11, color: adMaxNote.startsWith('Sync failed') ? '#dc2626' : 'var(--green-dark)', maxWidth: 300 }}>
              {adMaxNote}
            </span>
          )}
        </div>
      )}

      </div>
      <div hidden={view!=='CPL comparison'}>
      {/* ── CPL Comparison ──────────────────────────────────────────────────── */}
      {(() => {
        const now      = new Date();
        const prevMonthName = now.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC',
          ...(new Date(now.getFullYear(), now.getMonth(), 0).getMonth() !== now.getMonth() - 1
            ? {} : {}) });
        const prevLabel = new Date(now.getFullYear(), now.getMonth() - 1, 1)
          .toLocaleString('en-US', { month: 'long', year: 'numeric' });
        const fmt$ = v => v != null ? `$${v.toFixed(2)}` : '—';
        const th = { padding: '8px 14px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', borderBottom: '2px solid var(--border)', whiteSpace: 'nowrap', textAlign: 'right', background: 'var(--surface)' };
        const thL = { ...th, textAlign: 'left' };
        const td = { padding: '8px 14px', fontSize: 13, borderBottom: '1px solid var(--border)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' };
        const tdL = { ...td, textAlign: 'left', color: 'var(--text)', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

        return (
          <div style={{ padding: '32px 24px 24px', borderTop: '2px solid var(--border)', marginTop: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 16, flexWrap: 'wrap' }}>
              <div>
                <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>CPL Comparison</span>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 10 }}>
                  {prevLabel} vs last 7 days — per campaign
                </span>
              </div>
              <button className="btn btn--sm" onClick={fetchCplComparison} disabled={cplLoading} style={{ marginLeft: 'auto' }}>
                {cplLoading ? 'Loading…' : cplRows.length ? 'Refresh' : 'Load'}
              </button>
              {cplError && <span style={{ fontSize: 12, color: '#fb9292' }}>{cplError}</span>}
            </div>

            {cplRows.length > 0 && (
              <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
                <table style={{ borderCollapse: 'collapse', width: '100%' }}>
                  <thead>
                    <tr>
                      <th style={thL}>Campaign</th>
                      <th style={th}>{prevLabel} CPL</th>
                      <th style={th}>{prevLabel} Leads</th>
                      <th style={th}>Last 7D CPL</th>
                      <th style={th}>Last 7D Leads</th>
                      <th style={{ ...th, borderLeft: '2px solid var(--border)' }}>Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cplRows.map((r, i) => {
                      const change = r.prevCpl != null && r.last7Cpl != null
                        ? ((r.last7Cpl - r.prevCpl) / r.prevCpl) * 100
                        : null;
                      const changeColor = change == null ? 'var(--text-muted)'
                        : change > 10  ? '#dc2626'
                        : change < -10 ? '#16a34a'
                        : 'var(--text-muted)';
                      return (
                        <tr key={r.name} style={{ background: i % 2 === 0 ? 'transparent' : 'var(--bg)' }}>
                          <td style={tdL} title={r.name}>{r.name}</td>
                          <td style={td}>{fmt$(r.prevCpl)}</td>
                          <td style={{ ...td, color: 'var(--text-muted)' }}>{r.prevLeads || '—'}</td>
                          <td style={td}>{fmt$(r.last7Cpl)}</td>
                          <td style={{ ...td, color: 'var(--text-muted)' }}>{r.last7Leads || '—'}</td>
                          <td style={{ ...td, borderLeft: '2px solid var(--border)', fontWeight: 700, color: changeColor }}>
                            {change == null ? '—'
                              : `${change >= 0 ? '+' : ''}${change.toFixed(1)}%`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {!cplLoading && cplRows.length === 0 && !cplError && (
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                Click <strong>Load</strong> to fetch CPL comparison data.
              </div>
            )}
          </div>
        );
      })()}

      </div>
      {/* Merge dialog */}
      {mergeDialog && (
        <div className="col-mgr-overlay" onClick={e => e.target === e.currentTarget && setMergeDialog(null)}>
          <div className="col-mgr-panel" style={{ width: 440 }}>
            <div className="col-mgr-head">
              <div className="col-mgr-title">Combine {mergeDialog.names.length} Ads</div>
              <button className="col-mgr-x" onClick={() => setMergeDialog(null)}>×</button>
            </div>
            <div style={{ padding: '16px 20px' }}>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 14 }}>
                Choose which name to display as the canonical (merged) row:
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 320, overflowY: 'auto' }}>
                {mergeDialog.names.map(name => (
                  <label key={name} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 8px', borderRadius: 6, cursor: 'pointer', background: mergeDialog.canonical === name ? 'var(--bg)' : 'transparent' }}>
                    <input
                      type="radio"
                      name="mergeCanonical"
                      value={name}
                      checked={mergeDialog.canonical === name}
                      onChange={() => setMergeDialog(d => ({ ...d, canonical: name }))}
                      style={{ accentColor: 'var(--green)' }}
                    />
                    <span style={{ fontSize: 13 }}>{name}</span>
                  </label>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 }}>
                <button className="btn btn--sm" onClick={() => setMergeDialog(null)}>Cancel</button>
                <button className="btn btn--sm btn--primary" onClick={confirmMerge}>
                  Combine
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Ad Detail Modal */}
      {adDetail && (
        <AdDetailModal mode={mode} native={native} initialStart={since} initialEnd={until} version={gridRefresh}
          adName={adDetail.adName}
          state={adDetail.state}
          allAds={allAds}
          sheetByName={sheetByName}
          accountLabel={accountLabel}
          mergeGroups={allMergeGroups}
          allAdDailyInsights={allAdDailyInsights}
          onSyncMax={syncAdMax}
          onUnmerge={unmergeGroup}
          onClose={() => setAdDetail(null)}
        />
      )}

      {/* AI Chat Assistant */}
      <ChatPanel context={chatContext} />
    </div>
  );
}
