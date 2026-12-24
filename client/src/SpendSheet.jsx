import { countLiveAdsetsByType } from './liveAdsets.js';
import { MobileSpendTop } from './MobileViews.jsx';
import { useIsMobile } from './useIsMobile.js';
import { pacingWindows } from './pacingWindows.js';
import { useState, useEffect, useMemo, useRef, Fragment } from 'react';
import { dbGetAll, dbUpsert } from './db.js';
import { lsSet, lsRemove, SETTINGS_EVENT, conflictKey } from './sync.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';

const US_STATES = new Set([
  'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
  'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT',
  'VA','WA','WV','WI','WY','DC',
]);

function extractState(campaignName) {
  if (!campaignName) return null;
  const tokens = campaignName.trim().split(/[-–—\s_/|]+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i].toUpperCase();
    if (US_STATES.has(t)) return t;
  }
  return null;
}

// Brand resolution: explicit brand tokens (Halo, Bulktide) win over the LSS default.
// If neither token appears, the campaign is treated as LSS. All matching is
// case-insensitive on whole tokens.
function extractBrand(campaignName) {
  if (!campaignName) return 'LSS';
  const tokens = campaignName.split(/[-–—\s_/|]+/).map(t => t.toUpperCase());
  if (tokens.includes('HALO'))     return 'Halo';
  if (tokens.includes('BULKTIDE')) return 'Bulktide';
  return 'LSS';
}

// Composite grouping key for the Spend Sheet — '<brand> <state>' when both present,
// just the state code when no brand is detectable.
function extractGroup(campaignName) {
  const state = extractState(campaignName);
  if (!state) return null;
  const brand = extractBrand(campaignName);
  return brand ? `${brand} ${state}` : state;
}

// Client/brand of a group key ('LSS TX' → 'LSS'). Legacy plain state keys are LSS.
function brandOf(groupKey) {
  const first = (groupKey || '').split(' ')[0];
  return !first || US_STATES.has(first) ? 'LSS' : first;
}
// Strip the brand prefix for display inside a brand section ('LSS TX' → 'TX').
function stateLabel(groupKey, brand) {
  return groupKey.startsWith(brand + ' ') ? groupKey.slice(brand.length + 1) : groupKey;
}
// Group keys by client — LSS first, other clients alphabetical.
function groupByBrand(keys) {
  const m = new Map();
  for (const k of keys) {
    const b = brandOf(k);
    if (!m.has(b)) m.set(b, []);
    m.get(b).push(k);
  }
  return [...m.entries()].sort(([a], [b]) => (a === 'LSS' ? -1 : b === 'LSS' ? 1 : a.localeCompare(b)));
}

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

function fmt(v) {
  if (!v && v !== 0) return '';
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function fmtOrDash(v) {
  if (v == null || v === '') return '—';
  return fmt(v);
}

// ── Pacing helpers ────────────────────────────────────────────────────────────
const PACING_KEY = 'spend_pacing_v2';
// One-time migration: any pacing config stored under a plain state code (the
// pre-brand-split format, e.g. 'GA') gets relabelled to 'LSS <state>' since all
// historical data was LSS. Existing branded keys are preserved as-is; if both
// versions of a key already exist, the already-branded one wins (newer config).
// Idempotent — running it on already-migrated config is a no-op.
function loadPacing() {
  try {
    const raw = JSON.parse(localStorage.getItem(PACING_KEY) || '{}');
    const next = {};
    let changed = false;
    // Pass 1: keep all already-branded keys (LSS *, Halo *) as the source of truth.
    for (const [k, v] of Object.entries(raw)) {
      if (!US_STATES.has(k)) next[k] = v;
    }
    // Pass 2: rewrite each plain state key to 'LSS <state>' unless an LSS entry already exists.
    for (const [k, v] of Object.entries(raw)) {
      if (!US_STATES.has(k)) continue;
      const newKey = `LSS ${k}`;
      changed = true;
      if (next[newKey] != null) continue; // existing branded config wins
      next[newKey] = v;
    }
    if (changed) {
      try { lsSet(PACING_KEY, JSON.stringify(next)); } catch { /* storage full */ }
    }
    return next;
  } catch { return {}; }
}

const VIEW_KEY = 'spendSheetView';
function thisMonth() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
function loadView() {
  const d = new Date();
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
    if (v && v.savedIn === thisMonth() && Number.isInteger(v.year) && v.month >= 0 && v.month <= 11) return { year: v.year, month: v.month };
  } catch { /* fall through */ }
  return { year: d.getFullYear(), month: d.getMonth() };
}
function saveView(v) {
  const out = { year: v.year, month: v.month };
  lsSet(VIEW_KEY, JSON.stringify({ ...out, savedIn: thisMonth() }));
  return out;
}
// { value, at, diffs: ['TX dates Oct 1–Nov 15 → …', …] } or null
function loadPacingConflict() {
  try {
    const c = JSON.parse(localStorage.getItem(conflictKey(PACING_KEY)) || 'null');
    if (!c?.value) return null;
    const mine = JSON.parse(c.value), shared = JSON.parse(localStorage.getItem(PACING_KEY) || '{}');
    const total = cfg => Object.values(cfg?.monthlyBudgets || {}).reduce((t, v) => t + (parseFloat(v) || 0), 0);
    const diffs = [];
    for (const g of [...new Set([...Object.keys(mine), ...Object.keys(shared)])].sort()) {
      const a = mine[g], b = shared[g];
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      const parts = [];
      if ((a?.startDate || '') !== (b?.startDate || '') || (a?.endDate || '') !== (b?.endDate || ''))
        parts.push(`dates ${a?.startDate || '—'} → ${a?.endDate || '—'} here, ${b?.startDate || '—'} → ${b?.endDate || '—'} shared`);
      if (total(a) !== total(b)) parts.push(`budgets $${total(a).toLocaleString()} here, $${total(b).toLocaleString()} shared`);
      if (!a) parts.push('only in the shared copy'); else if (!b) parts.push('only on this device');
      diffs.push(`${g}: ${parts.join('; ') || 'other settings differ'}`);
    }
    if (!diffs.length) { localStorage.removeItem(conflictKey(PACING_KEY)); return null; }
    return { ...c, diffs };
  } catch { return null; }
}
function loadExpanded() {
  try { return new Set(JSON.parse(localStorage.getItem('spendSheetExpanded') || '[]')); } catch { return new Set(); }
}

const TZ_OPTIONS = [
  { label: 'ET', value: 'America/New_York' },
  { label: 'CT', value: 'America/Chicago' },
  { label: 'MT', value: 'America/Denver' },
  { label: 'PT', value: 'America/Los_Angeles' },
];

function fractionOfDayRemainingInTz(ianaTimezone) {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTimezone, hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false,
  }).formatToParts(now);
  const get = type => parseInt(parts.find(p => p.type === type)?.value || '0');
  const elapsed = get('hour') * 3600 + get('minute') * 60 + get('second');
  return (86400 - elapsed) / 86400;
}

function daysLeft(endDate, ianaTimezone = 'America/New_York') {
  if (!endDate) return null;
  const now = new Date();
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: ianaTimezone }).format(now);
  const end = new Date(endDate + 'T00:00:00');
  const todayMidnight = new Date(todayStr + 'T00:00:00');
  const fullDaysAfterToday = Math.floor((end - todayMidnight) / 86400000);
  if (fullDaysAfterToday < 0) return 0;
  return Math.max(1, fullDaysAfterToday + fractionOfDayRemainingInTz(ianaTimezone));
}
function monthsBetween(startDate, endDate) {
  if (!startDate || !endDate) return [];
  const months = [];
  const s = new Date(startDate + 'T00:00:00');
  const e = new Date(endDate   + 'T00:00:00');
  let cur  = new Date(s.getFullYear(), s.getMonth(), 1);
  const last = new Date(e.getFullYear(), e.getMonth(), 1);
  while (cur <= last) {
    months.push(`${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`);
    cur.setMonth(cur.getMonth() + 1);
  }
  return months;
}
function monthLabel(ym) {
  const [y, m] = ym.split('-');
  return `${MONTH_NAMES[parseInt(m) - 1]} ${y}`;
}

export default function SpendSheet() {
  const [insights, setInsights]     = useState([]);
  const [adsetsLoaded, setAdsetsLoaded] = useState(false);
  const [adsets, setAdsets]         = useState([]);
  const mobile = useIsMobile();
  const [loadingBudget, setLoadingBudget] = useState(false);
  const [budgetError, setBudgetError] = useState('');
  const [loading, setLoading]       = useState(true);
  const [syncing, setSyncing]       = useState(false);
  const [syncError, setSyncError]   = useState('');
  // Month being viewed: shared across devices; a view saved in an earlier calendar month
  // falls back to the current month so a new month opens on itself
  const [{ year: viewYear, month: viewMonth }, setView] = useState(loadView);
  const setViewYear  = fn => setView(v => saveView({ ...v, year: typeof fn === 'function' ? fn(v.year) : fn }));
  const setViewMonth = fn => setView(v => saveView({ ...v, month: typeof fn === 'function' ? fn(v.month) : fn }));

  // Pacing state
  const [pacing, setPacing]             = useState(() => loadPacing());
  const [newPacingBrand, setNewPacingBrand] = useState('LSS');
  const [newPacingState, setNewPacingState] = useState('TX');
  const [addRowNote, setAddRowNote] = useState('');

  // Mirror the pacing config to the server (debounced) so the Telegram
  // digest's "spend" command can compute shortfalls without the browser
  useEffect(() => {
    const t = setTimeout(() => {
      fetch(`${BASE}/api/digest/pacing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pacing),
      }).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [pacing]);

  const [pacingSpend, setPacingSpend]   = useState({});
  const [pacingSpendDetail, setPacingSpendDetail] = useState({}); // state → [{campaign_name, spend}]
  const [spendDetailModal, setSpendDetailModal]   = useState(null); // state key or null
  const [pacingLoading, setPacingLoading] = useState(false);
  const [pacingError, setPacingError]   = useState('');
  const pacingRequest = useRef(0);
  const [expandedRows, setExpandedRows] = useState(loadExpanded);
  // This device's budgets differed from the shared copy when it synced: offer to use them everywhere
  const [pacingConflict, setPacingConflict] = useState(loadPacingConflict);
  function resolveConflict(useMine) {
    if (useMine && pacingConflict) {
      lsSet(PACING_KEY, pacingConflict.value);
      setPacing(loadPacing());
    }
    try { localStorage.removeItem(conflictKey(PACING_KEY)); } catch { /* storage blocked */ }
    setPacingConflict(null);
  }

  // Another device changed a shared setting: take it now, without a reload
  useEffect(() => {
    const onRemote = e => {
      const keys = e.detail?.keys || [];
      if (keys.includes(PACING_KEY)) { setPacing(loadPacing()); setPacingConflict(loadPacingConflict()); }
      if (keys.includes('spendSheetColOrder')) {
        try { const v = localStorage.getItem('spendSheetColOrder'); setColOrder(v ? JSON.parse(v) : null); } catch { setColOrder(null); }
      }
      if (keys.includes('spendSheetView')) setView(loadView());
      if (keys.includes('spendSheetExpanded')) setExpandedRows(loadExpanded());
    };
    window.addEventListener(SETTINGS_EVENT, onRemote);
    return () => window.removeEventListener(SETTINGS_EVENT, onRemote);
  }, []);

  // Push-to-Sheet state
  const [pushing, setPushing]       = useState(false);
  const [pushNote, setPushNote]     = useState('');
  const [pushError, setPushError]   = useState('');
  const [tabName, setTabName]       = useState('');

  // Column order: persisted to localStorage
  const [colOrder, setColOrder] = useState(() => {
    try { const s = localStorage.getItem('spendSheetColOrder'); return s ? JSON.parse(s) : null; }
    catch { return null; }
  });
  const dragSrc = useRef(null);

  function loadFromDB() {
    return dbGetAll('fbDailyInsights').then(setInsights);
  }

  async function fetchAdsets(force = false) {
    setLoadingBudget(true);
    setBudgetError('');
    try {
      // metadata_only skips the insights fetch on the server — we only need budget,
      // status, and campaign name for the Live Daily Budget cards. Full-insights
      // fetch (with actions[] and cost_per_result) was timing out on large accounts.
      const qs = new URLSearchParams({ metadata_only: 'true', include_ad_delivery: 'true' });
      if (force) qs.set('force', 'true');
      const res  = await fetch(`${BASE}/api/facebook/adsets?${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      const age = res.headers.get('X-Stale-Minutes');
      if (age !== null) {
        setBudgetError(`Showing the last complete budget from ${age} min ago. Meta refresh pending.`);
      } else if (res.headers.get('X-FB-Failed-Accounts')) {
        setBudgetError('Some Meta accounts did not load. Partial totals hidden. Retrying automatically.');
        return;
      }
      setAdsets(data);
      setAdsetsLoaded(true);
    } catch (e) {
      console.warn('Adset budget fetch failed:', e.message);
      setBudgetError(`Budget refresh failed. ${e.message}`);
    } finally {
      setLoadingBudget(false);
    }
  }

  useEffect(() => {
    loadFromDB().finally(() => setLoading(false));
    fetchAdsets();
  }, []);

  useEffect(() => {
    if (!budgetError || loadingBudget) return;
    const timer = setTimeout(() => fetchAdsets(), 5 * 60_000);
    return () => clearTimeout(timer);
  }, [budgetError, loadingBudget]);

  // ── Pacing functions ────────────────────────────────────────────────────────
  function updatePacing(st, field, value) {
    setPacing(() => {
      const prev = loadPacing();
      const next = { ...prev, [st]: { ...prev[st], [field]: value } };
      lsSet(PACING_KEY, JSON.stringify(next));
      return next;
    });
  }

  function addPacingRow() {
    const key = `${newPacingBrand} ${newPacingState}`;
    if (pacingStates.includes(key)) {
      setAddRowNote(`${key} already has a row. Its settings have been kept.`);
      return;
    }
    updatePacing(key, 'enabled', true);
    setAddRowNote(`Added ${key}. Incoming spend will use this row.`);
  }

  function updateMonthBudget(st, ym, value) {
    setPacing(() => {
      const prev = loadPacing();
      const next = {
        ...prev,
        [st]: {
          ...prev[st],
          monthlyBudgets: { ...(prev[st]?.monthlyBudgets || {}), [ym]: value },
        },
      };
      lsSet(PACING_KEY, JSON.stringify(next));
      return next;
    });
  }

  function toggleExpand(st) {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(st)) next.delete(st); else next.add(st);
      lsSet('spendSheetExpanded', JSON.stringify([...next]));
      return next;
    });
  }

  function copyDatesToAll(st) {
    const { startDate, endDate } = pacing[st] || {};
    setPacing(() => {
      const next = { ...loadPacing() };
      for (const s of pacingStates) {
        next[s] = { ...next[s], startDate: startDate || '', endDate: endDate || '' };
      }
      lsSet(PACING_KEY, JSON.stringify(next));
      return next;
    });
  }

  // Only spend-window changes trigger a request; editing monthly budgets
  // recalculates locally without spending additional Facebook quota.
  const pacingSpendKey = JSON.stringify(Object.entries(pacing)
    .filter(([, cfg]) => cfg?.enabled !== false && cfg?.startDate)
    .map(([st, cfg]) => [st, cfg.startDate, cfg.endDate, Object.entries(cfg.monthlyBudgets || {}).filter(([, amount]) => amount != null && String(amount).trim() !== '').map(([ym]) => ym).sort()]).sort());
  useEffect(() => {
    setPacingSpend({});
    setPacingSpendDetail({});
    setPacingError('');
    setPacingLoading(false);
    if (pacingSpendKey === '[]') return;
    const timer = setTimeout(() => { void fetchPacingSpend(); }, 800);
    return () => { clearTimeout(timer); pacingRequest.current++; };
  }, [pacingSpendKey]);

  async function fetchPacingSpend() {
    const entries = Object.entries(pacing).filter(([, cfg]) => cfg?.enabled !== false && cfg?.startDate);
    if (!entries.length) { setPacingError('Enable a row and enter its start date first.'); return; }

    const request = ++pacingRequest.current;
    setPacingLoading(true);
    setPacingError('');
    try {
      const today = new Date().toISOString().slice(0, 10);
      const byStart = {};
      for (const [st, cfg] of entries) {
        for (const window of pacingWindows(cfg, today)) {
          const key = `${window.since}:${window.until}`;
          if (!byStart[key]) byStart[key] = { ...window, states: new Set() };
          byStart[key].states.add(st);
        }
      }

      const spendMap = {};
      const detailMap = {};
      await Promise.all(Object.values(byStart).map(async ({ since, until, states }) => {
        const r = await fetch(`${BASE}/api/facebook/campaign-spend?since=${since}&until=${until}`);
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Fetch failed');
        if (r.headers?.get('X-FB-Failed-Accounts') || r.headers?.has('X-Stale-Minutes')) {
          throw new Error('Facebook spend is incomplete or stale. Try Fetch Spend after the cooldown; missing spend has not been treated as zero.');
        }
        for (const c of data) {
          const st = extractGroup(c.campaign_name);
          if (!st || !states.has(st)) continue;
          spendMap[st] = (spendMap[st] || 0) + (Number(c.spend) || 0);
          if (!detailMap[st]) detailMap[st] = [];
          detailMap[st].push({ name: c.campaign_name, spend: c.spend });
        }
      }));
      // Sort each state's campaigns by spend descending
      for (const st of Object.keys(detailMap)) {
        detailMap[st].sort((a, b) => b.spend - a.spend);
      }
      // A configured state with NO spend rows means $0 spent, not "unknown" —
      // otherwise a fully-budgeted state with nothing live never shows a shortfall
      for (const [st] of entries) if (spendMap[st] == null) spendMap[st] = 0;
      if (request !== pacingRequest.current) return;
      setPacingSpend(spendMap);
      setPacingSpendDetail(detailMap);
    } catch (e) {
      if (request === pacingRequest.current) setPacingError(e.message);
    } finally {
      if (request === pacingRequest.current) setPacingLoading(false);
    }
  }

  // ── Live daily budget ───────────────────────────────────────────────────────
  const budgetByState = useMemo(() => {
    const map = {};
    const countedCampaigns = new Set(); // avoid double-counting CBO campaign budgets
    for (const a of adsets) {
      if (a.effectiveStatus !== 'ACTIVE') continue;
      const state = extractGroup(a.campaignName);
      if (!state) continue;
      const adsetBudget = parseFloat(a.dailyBudget) / 100 || 0;
      if (adsetBudget > 0) {
        // Adset-level budget (non-CBO)
        map[state] = (map[state] || 0) + adsetBudget;
      } else {
        // CBO: budget is at campaign level — count once per campaign
        const campBudget = parseFloat(a.campaignDailyBudget) / 100 || 0;
        if (campBudget > 0 && !countedCampaigns.has(a.campaignId)) {
          countedCampaigns.add(a.campaignId);
          map[state] = (map[state] || 0) + campBudget;
        }
      }
    }
    return map;
  }, [adsets]);

  const liveAdsets = countLiveAdsetsByType(adsets, extractGroup);
  const countsReady = !loadingBudget && !budgetError && adsetsLoaded;

  const budgetStates     = useMemo(() => Object.keys(budgetByState).sort(), [budgetByState]);
  const totalDailyBudget = useMemo(() => Object.values(budgetByState).reduce((s, v) => s + v, 0), [budgetByState]);

  // ── Pacing table rows ───────────────────────────────────────────────────────
  const pacingStates = useMemo(() => {
    const detected = insights.map(r => extractGroup(r.campaign_name)).filter(Boolean);
    const all = new Set([...budgetStates, ...detected, ...Object.keys(pacing)]);
    return [...all].sort();
  }, [budgetStates, pacing, insights]);

  const pacingRows = useMemo(() => {
    return pacingStates.map(st => {
      const cfg       = pacing[st] || {};
      const startDate = cfg.startDate || '';
      const endDate   = cfg.endDate   || '';
      const months    = monthsBetween(startDate, endDate);
      if (cfg.enabled === false) return {
        st, enabled: false, startDate, endDate, months,
        totalBudget: null, daysLeft: null, spentToDate: null, remaining: null,
        dailyNeeded: null, liveBudget: null, shortfall: null,
      };
      const totalBudget = months.length > 0
        ? months.reduce((s, ym) => s + (parseFloat(cfg.monthlyBudgets?.[ym]) || 0), 0)
        : null;
      const dl          = endDate ? daysLeft(endDate, cfg.timezone || 'America/New_York') : null;
      const spentToDate = pacingSpend[st] ?? null;
      const remaining   = (totalBudget != null && totalBudget > 0 && spentToDate != null) ? Math.max(0, totalBudget - spentToDate) : null;
      const dailyNeeded = (remaining != null && dl != null && dl > 0) ? remaining / dl : (dl === 0 && remaining != null ? remaining : null);
      const liveBudget  = budgetByState[st] || null;
      // No live budget = $0/day live, so the whole daily need is the shortfall —
      // a budgeted state with nothing running must show as underspending
      const shortfall   = dailyNeeded != null ? dailyNeeded - (liveBudget || 0) : null;
      return { st, enabled: true, totalBudget, startDate, endDate, months, daysLeft: dl, spentToDate, remaining, dailyNeeded, liveBudget, shortfall };
    });
  }, [pacingStates, pacing, pacingSpend, budgetByState]);

  // Default the tab name to "<lowercase month> <year>" for the currently-viewed month.
  // The user can override before pushing — handy when next month's tab uses a different format.
  useEffect(() => {
    const m = MONTH_NAMES[viewMonth].toLowerCase();
    setTabName(`${m} ${viewYear}`);
  }, [viewMonth, viewYear]);

  async function pushToSheet(preview = false) {
    setPushing(true);
    setPushNote('');
    setPushError('');
    try {
      const r = await fetch(`${BASE}/api/sheets/push-spend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year: viewYear, month: viewMonth + 1, tabName: tabName.trim() || undefined, preview }),
      });
      const data = await r.json();
      if (!r.ok || !data.ok) throw new Error(data.error || `HTTP ${r.status}`);
      console.log('[push-spend response]', data);
      const skipped = data.skippedStates?.length
        ? ` · skipped (not in sheet): ${data.skippedStates.join(', ')}`
        : '';
      if (preview) {
        setPushNote(`Preview "${data.tab}": ${data.statesMatched} states × ${data.daysMatched} days · ${data.nonZeroWrites} non-zero · sample ${(data.sample || []).join(' ; ')}${skipped}`);
      } else {
        setPushNote(`✓ Pushed to "${data.tab}" — ${data.updated} cells (${data.nonZeroWrites} non-zero, ${data.statesMatched}×${data.daysMatched}) · sample ${(data.sample || []).slice(0, 2).join(' ; ')}${skipped}`);
      }
    } catch (e) {
      setPushError(e.message);
    } finally {
      setPushing(false);
    }
  }

  // ── Monthly grid ────────────────────────────────────────────────────────────
  async function syncMonth() {
    setSyncing(true);
    setSyncError('');
    try {
      const y = viewYear, m = viewMonth + 1;
      const since = `${y}-${String(m).padStart(2,'0')}-01`;
      const lastDay = new Date(y, m, 0).getDate();
      const until   = `${y}-${String(m).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;
      const res  = await fetch(`${BASE}/api/facebook/daily?start=${since}&end=${until}&full=true`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      const records = data.map(r => ({
        ...r,
        id: `${r.date_start}|${r.campaign_id || r.adset_id || r.ad_id || 'agg'}`,
      }));
      await dbUpsert('fbDailyInsights', records);
      await loadFromDB();
    } catch (err) {
      setSyncError(err.message);
    } finally {
      setSyncing(false);
    }
  }

  const { dataStates, days, grid, rowTotals, colTotals, grandTotal } = useMemo(() => {
    const monthStr    = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}`;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const grid        = {};
    const stateSet    = new Set();

    for (const row of insights) {
      if (!row.date_start?.startsWith(monthStr)) continue;
      const state = extractGroup(row.campaign_name);
      if (!state) continue;
      const day   = parseInt(row.date_start.slice(8), 10);
      const spend = parseFloat(row.spend) || 0;
      if (!grid[day]) grid[day] = {};
      grid[day][state] = (grid[day][state] || 0) + spend;
      stateSet.add(state);
    }

    const dataStates = [...stateSet].sort();
    const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);

    const rowTotals = {};
    for (const day of days)
      rowTotals[day] = dataStates.reduce((s, st) => s + (grid[day]?.[st] || 0), 0);

    const colTotals = {};
    for (const st of dataStates)
      colTotals[st] = days.reduce((s, day) => s + (grid[day]?.[st] || 0), 0);

    const grandTotal = dataStates.reduce((s, st) => s + colTotals[st], 0);

    return { dataStates, days, grid, rowTotals, colTotals, grandTotal };
  }, [insights, viewYear, viewMonth]);

  const states = useMemo(() => {
    if (!colOrder) return dataStates;
    const ordered = colOrder.filter(s => dataStates.includes(s));
    const added   = dataStates.filter(s => !colOrder.includes(s));
    return [...ordered, ...added];
  }, [dataStates, colOrder]);

  // Grid columns bucketed per client — each client gets its own block + total column
  const gridBrandGroups = useMemo(() => groupByBrand(states), [states]);

  function onDragStart(st) { dragSrc.current = st; }
  function onDragOver(e) { e.preventDefault(); }
  function onDrop(targetSt) {
    if (!dragSrc.current || dragSrc.current === targetSt) return;
    // Columns only reorder within the same client's block
    if (brandOf(dragSrc.current) !== brandOf(targetSt)) { dragSrc.current = null; return; }
    const next = [...states];
    const from = next.indexOf(dragSrc.current);
    const to   = next.indexOf(targetSt);
    next.splice(from, 1);
    next.splice(to, 0, dragSrc.current);
    setColOrder(next);
    lsSet('spendSheetColOrder', JSON.stringify(next));
    dragSrc.current = null;
  }
  function resetOrder() {
    setColOrder(null);
    lsRemove('spendSheetColOrder');
  }
  function prevMonth() {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1); }
    else setViewMonth(m => m - 1);
  }
  function nextMonth() {
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1); }
    else setViewMonth(m => m + 1);
  }

  // ── Styles ──────────────────────────────────────────────────────────────────
  const thBase = {
    position: 'sticky', top: 0, zIndex: 2,
    background: 'var(--surface)', borderBottom: '2px solid var(--border)',
    padding: '8px 10px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase',
    letterSpacing: '0.05em', color: 'var(--text-muted)', textAlign: 'right',
    whiteSpace: 'nowrap', cursor: 'grab', userSelect: 'none',
  };
  const dayTh  = { ...thBase, textAlign: 'left', position: 'sticky', left: 0, zIndex: 3, cursor: 'default', minWidth: 64 };
  const totTh  = { ...thBase, color: 'var(--text)', borderLeft: '2px solid var(--border)', cursor: 'default' };
  const td     = { padding: '6px 10px', fontSize: 12, textAlign: 'right', borderBottom: '1px solid var(--border)' };
  const dayTd  = { ...td, textAlign: 'left', position: 'sticky', left: 0, zIndex: 1, background: 'var(--surface)', fontWeight: 600, color: 'var(--text-muted)' };
  const totTd  = { ...td, fontWeight: 700, background: 'var(--bg)', borderTop: '2px solid var(--border)' };
  const totDay = { ...dayTd, fontWeight: 700, background: 'var(--bg)', borderTop: '2px solid var(--border)' };

  const pacingInput = {
    background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 4,
    color: 'var(--text)', padding: '4px 7px', fontSize: 12, outline: 'none',
    width: '100%', boxSizing: 'border-box',
  };
  const pTh = {
    padding: '8px 12px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase',
    letterSpacing: '0.05em', color: 'var(--text-muted)', textAlign: 'right',
    whiteSpace: 'nowrap', background: 'var(--surface)', borderBottom: '2px solid var(--border)',
  };
  const pThL = { ...pTh, textAlign: 'left', position: 'sticky', left: 0, zIndex: 3, minWidth: 60 };
  const pTd = { padding: '8px 12px', fontSize: 12, textAlign: 'right', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
  const pTdL = { ...pTd, textAlign: 'left', position: 'sticky', left: 0, background: 'var(--surface)', fontWeight: 700, zIndex: 1 };
  const pTdEdit = { ...pTd, padding: '4px 8px', minWidth: 110 };

  return (
    <div style={{ padding: mobile ? '0 0 16px' : '24px 28px' }}>
      {pacingConflict && (
        <div style={{ margin: mobile ? '8px 12px' : '0 0 16px', padding: '12px 14px', border: '1px solid #f59e0b', borderRadius: 10, background: 'rgba(245,158,11,.08)', fontSize: 13 }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>This device had different pacing budgets than the other devices</div>
          <div style={{ color: 'var(--text-muted)', marginBottom: 8 }}>
            The page now shows the shared copy. This device's own numbers were kept aside. Differences:
            <ul style={{ margin: '6px 0 0 18px', padding: 0, maxHeight: 160, overflowY: 'auto' }}>{pacingConflict.diffs.map(d => <li key={d}>{d}</li>)}</ul>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn--sm" style={{ fontWeight: 700 }} onClick={() => resolveConflict(true)}>Use this device's numbers on every device</button>
            <button className="btn btn--sm" onClick={() => resolveConflict(false)}>Keep the shared numbers</button>
          </div>
        </div>
      )}
      {mobile ? (
        <MobileSpendTop monthLabel={`${MONTH_NAMES[viewMonth].slice(0, 3)} ${viewYear}`} onPrev={prevMonth} onNext={nextMonth}
          onRefresh={() => { loadFromDB(); fetchAdsets(true); }}
          budgetGroups={groupByBrand(budgetStates)} budgetByState={budgetByState} totalDaily={totalDailyBudget}
          budgetLoading={loadingBudget} budgetError={budgetError}
          pacingGroups={groupByBrand(pacingRows.map(r => r.st)).map(([brand]) => [brand, pacingRows.filter(r => brandOf(r.st) === brand)])}
          liveAdsets={liveAdsets} countsReady={countsReady} pacingLoading={pacingLoading} onFetchSpend={fetchPacingSpend} stateLabel={stateLabel} />
      ) : (<>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 20, flexWrap: 'wrap' }}>
        <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--text)' }}>Spend Sheet</div>

        {colOrder && (
          <button className="btn btn--sm" onClick={resetOrder} style={{ color: 'var(--text-muted)' }}>
            Reset column order
          </button>
        )}

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {syncError && <span style={{ fontSize: 11, color: '#fb9292' }} title={syncError}>Sync error</span>}
          {pushError && <span style={{ fontSize: 11, color: '#fb9292' }} title={pushError}>Push error</span>}
          {pushNote && !pushError && <span style={{ fontSize: 11, color: 'var(--green, #16a34a)' }}>{pushNote}</span>}
          <input
            type="text"
            value={tabName}
            onChange={e => setTabName(e.target.value)}
            placeholder="tab name"
            title="Target tab in the spend Google Sheet (e.g. 'june 2026'). Created if missing."
            style={{ fontSize: 12, padding: '4px 8px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg)', color: 'var(--text)', width: 130 }}
          />
          <button className="btn btn--sm" onClick={() => pushToSheet(true)} disabled={pushing} title="Preview — runs discovery and returns what cells WOULD be written, without changing the sheet.">
            {pushing ? '…' : 'Preview'}
          </button>
          <button className="btn btn--sm btn--primary" onClick={() => pushToSheet(false)} disabled={pushing} title="Pushes the displayed month grid to Google Sheets. Daily auto-push runs at 06:15 ET.">
            {pushing ? 'Pushing…' : '↑ Push to Sheet'}
          </button>
          <button className="btn btn--sm" onClick={syncMonth} disabled={syncing}>
            {syncing ? 'Syncing…' : 'Sync Month'}
          </button>
          <button className="btn btn--sm" onClick={() => loadFromDB()} disabled={loading}>
            Refresh
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 8 }}>
            <button className="btn btn--sm" onClick={prevMonth}>‹</button>
            <span style={{ fontSize: 14, fontWeight: 600, minWidth: 130, textAlign: 'center' }}>
              {MONTH_NAMES[viewMonth]} {viewYear}
            </span>
            <button className="btn btn--sm" onClick={nextMonth}>›</button>
          </div>
        </div>
      </div>

      {/* ── Live Daily Budget ─────────────────────────────────────────────── */}
      <div style={{ marginBottom: 28 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 10, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 10 }}>
          Live Daily Budget
          <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
            sum of active adset/campaign daily budgets
          </span>
          <button onClick={() => fetchAdsets(true)} disabled={loadingBudget} style={{ fontSize: 11, padding: '2px 8px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', color: 'var(--text-muted)' }}>
            {loadingBudget ? 'Refreshing…' : '↺ Refresh'}
          </button>
          <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 8 }}>
            {adsets.length} adsets fetched · {adsets.filter(a => a.effectiveStatus === 'ACTIVE').length} active
          </span>
        </div>
        {loadingBudget && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading live budgets…</div>
        )}
        {budgetError && (
          <div style={{ fontSize: 12, color: '#fb9292', padding: '8px 12px', background: 'rgba(220,38,38,0.06)', border: '1px solid #dc2626', borderRadius: 6 }}>
            {budgetError}
          </div>
        )}
        {!loadingBudget && !budgetError && budgetStates.length === 0 && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '8px 12px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 6 }}>
            No active adsets with a daily budget tied to a state campaign. Hit Refresh, or check that adsets are ACTIVE and their campaigns end in a US state code.
          </div>
        )}
        {!loadingBudget && budgetStates.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {groupByBrand(budgetStates).map(([brand, sts]) => {
              const brandTotal = sts.reduce((s, st) => s + (budgetByState[st] || 0), 0);
              return (
                <div key={brand}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 6, paddingBottom: 3, borderBottom: '1px solid var(--border)' }}>{brand}</div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
                    {sts.map(st => (
                      <div key={st} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 16px', minWidth: 90 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>{stateLabel(st, brand)}</div>
                        <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>{fmt(budgetByState[st])}</div>
                      </div>
                    ))}
                    <div style={{ background: 'var(--green-light)', border: '1px solid var(--green)', borderRadius: 8, padding: '10px 16px', minWidth: 90 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--green-dark)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>{brand} / day</div>
                      <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--green-dark)' }}>{fmt(brandTotal)}</div>
                    </div>
                  </div>
                </div>
              );
            })}
            {groupByBrand(budgetStates).length > 1 && (
              <div style={{ display: 'flex' }}>
                <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 16px', minWidth: 90 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 4 }}>All clients / day</div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>{fmt(totalDailyBudget)}</div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ── Budget Pacing ─────────────────────────────────────────────────── */}
      <div style={{ marginBottom: 32 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
              Budget Pacing
              <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
                daily spend needed to hit budget within timeframe
              </span>
            </div>
            <button className="btn btn--sm" onClick={fetchPacingSpend} disabled={pacingLoading} style={{ marginLeft: 'auto' }}>
              {pacingLoading ? 'Fetching…' : 'Fetch Spend'}
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
            <label>Client <select aria-label="New pacing row client" value={newPacingBrand} onChange={e => setNewPacingBrand(e.target.value)}>
              {['LSS', 'Halo', 'Bulktide'].map(brand => <option key={brand}>{brand}</option>)}
            </select></label>
            <label>State <select aria-label="New pacing row state" value={newPacingState} onChange={e => setNewPacingState(e.target.value)}>
              {[...US_STATES].sort().map(state => <option key={state}>{state}</option>)}
            </select></label>
            <button className="btn btn--sm" onClick={addPacingRow}>Add Row</button>
            {addRowNote && <span role="status" style={{ fontSize: 12, color: 'var(--text-muted)' }}>{addRowNote}</span>}
          </div>
          {pacingError && <div style={{ fontSize: 12, color: '#fb9292', marginBottom: 8 }}>{pacingError}</div>}

          <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 10 }}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={pThL}>State</th>
                  <th style={{ ...pTh, textAlign: 'left', minWidth: 160 }}>Total Budget</th>
                  <th style={{ ...pTh, textAlign: 'left', minWidth: 150 }}>Start Date</th>
                  <th style={{ ...pTh, textAlign: 'left', minWidth: 130 }}>End Date</th>
                  <th style={{ ...pTh, textAlign: 'left', minWidth: 70 }}>TZ</th>
                  <th style={pTh}>Days Left</th>
                  <th style={pTh}>Spent to Date</th>
                  <th style={pTh}>Remaining</th>
                  <th style={pTh}>Daily Needed</th>
                  <th style={pTh}>Live Daily</th>
                  <th style={{ ...pTh, borderLeft: '2px solid var(--border)' }}>Shortfall</th>
                  <th style={pTh} title="Live ad sets in CBO campaigns (budget set on the campaign). Excludes inactive, deleted, completed and off delivery; must contain an enabled ad.">Active Adsets<div style={{ fontWeight: 400, textTransform: 'none' }}>CBO</div></th>
                  <th style={pTh} title="Live ad sets in normal campaigns (budget set on each ad set). Excludes inactive, deleted, completed and off delivery; must contain an enabled ad.">Active Adsets<div style={{ fontWeight: 400, textTransform: 'none' }}>Normal</div></th>
                </tr>
              </thead>
              <tbody>
                {groupByBrand(pacingRows.map(r => r.st)).map(([brand]) => {
                  const rows = pacingRows.filter(r => brandOf(r.st) === brand);
                  const sum = f => (rows.some(r => r[f] != null) ? rows.reduce((s, r) => s + (r[f] || 0), 0) : null);
                  const sub = { totalBudget: sum('totalBudget'), spentToDate: sum('spentToDate'), remaining: sum('remaining'), dailyNeeded: sum('dailyNeeded'), liveBudget: sum('liveBudget') };
                  const subShortfall = (sub.dailyNeeded != null && sub.liveBudget != null) ? sub.dailyNeeded - sub.liveBudget : null;
                  const subColor = subShortfall == null ? 'var(--text-muted)' : subShortfall > 0 ? '#dc2626' : '#16a34a';
                  return (
                    <Fragment key={brand}>
                      <tr>
                        <td colSpan={13} style={{ padding: '7px 12px', fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--text)', background: 'var(--bg)', borderBottom: '1px solid var(--border)' }}>{brand}</td>
                      </tr>
                      {rows.map(r => {
                  const shortfallColor = r.shortfall == null ? 'var(--text-muted)'
                    : r.shortfall > 0 ? '#dc2626' : '#16a34a';
                  const isExpanded = expandedRows.has(r.st);
                  return (
                    <Fragment key={r.st}>
                      <tr>
                        <td style={pTdL}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <input type="checkbox" role="switch" aria-label={`Enable pacing for ${r.st}`}
                              checked={r.enabled} onChange={e => updatePacing(r.st, 'enabled', e.target.checked)}
                              style={{ accentColor: 'var(--green)' }} />
                            {stateLabel(r.st, brand)}
                            {!r.enabled && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Off</span>}
                          </label>
                        </td>

                        {/* Total Budget — computed from monthly breakdown */}
                        <td style={{ ...pTdEdit, minWidth: 160 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ flex: 1, fontWeight: 600, color: r.totalBudget ? 'var(--text)' : 'var(--text-muted)' }}>
                              {r.totalBudget ? fmt(r.totalBudget) : '—'}
                            </span>
                            <button
                              title={isExpanded ? 'Collapse monthly budgets' : 'Enter monthly budgets'}
                              onClick={() => toggleExpand(r.st)}
                              style={{ background: isExpanded ? 'var(--green-light)' : 'none', border: '1px solid var(--border)', borderRadius: 4, color: isExpanded ? 'var(--green-dark)' : 'var(--text-muted)', cursor: 'pointer', fontSize: 10, padding: '2px 6px', whiteSpace: 'nowrap', flexShrink: 0 }}
                            >
                              {isExpanded ? '▲' : '▼'} monthly
                            </button>
                          </div>
                        </td>

                        {/* Start Date */}
                        <td style={pTdEdit}>
                          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                            <input
                              style={{ ...pacingInput, flex: 1 }}
                              type="date"
                              value={pacing[r.st]?.startDate || ''}
                              onChange={e => updatePacing(r.st, 'startDate', e.target.value)}
                            />
                            <button
                              title="Copy these dates to all rows"
                              onClick={() => copyDatesToAll(r.st)}
                              style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-muted)', cursor: 'pointer', fontSize: 11, padding: '3px 5px', whiteSpace: 'nowrap', flexShrink: 0 }}
                            >⬇ all</button>
                          </div>
                        </td>

                        {/* End Date */}
                        <td style={pTdEdit}>
                          <input
                            style={pacingInput}
                            type="date"
                            value={pacing[r.st]?.endDate || ''}
                            onChange={e => updatePacing(r.st, 'endDate', e.target.value)}
                          />
                        </td>

                        {/* Timezone */}
                        <td style={{ ...pTdEdit, minWidth: 70 }}>
                          <select
                            style={{ ...pacingInput, padding: '4px 6px' }}
                            value={pacing[r.st]?.timezone || 'America/New_York'}
                            onChange={e => updatePacing(r.st, 'timezone', e.target.value)}
                          >
                            {TZ_OPTIONS.map(tz => (
                              <option key={tz.value} value={tz.value}>{tz.label}</option>
                            ))}
                          </select>
                        </td>

                        {/* Days Left */}
                        <td style={pTd}>
                          {r.daysLeft == null ? '—' : r.daysLeft === 0
                            ? <span style={{ color: '#fb9292', fontWeight: 700 }}>0</span>
                            : r.daysLeft.toFixed(1)}
                        </td>

                        {/* Spent to Date */}
                        <td style={pTd}>
                          {pacingLoading && r.enabled ? (
                            <span style={{ color: 'var(--text-muted)' }}>…</span>
                          ) : r.spentToDate != null ? (
                            <span
                              onClick={() => setSpendDetailModal(r.st)}
                              style={{ cursor: 'pointer', textDecoration: 'underline dotted', textUnderlineOffset: 3 }}
                              title="Click to see breakdown"
                            >
                              {fmt(r.spentToDate)}
                            </span>
                          ) : r.enabled && r.startDate ? <span style={{ fontSize: 11 }}>Awaiting spend</span> : '—'}
                        </td>

                        {/* Remaining */}
                        <td style={pTd}>{fmtOrDash(r.remaining)}</td>

                        {/* Daily Needed */}
                        <td style={{ ...pTd, fontWeight: 600 }}>{fmtOrDash(r.dailyNeeded)}</td>

                        {/* Live Daily Budget */}
                        <td style={pTd}>{fmtOrDash(r.liveBudget)}</td>

                        {/* Shortfall */}
                        <td style={{ ...pTd, fontWeight: 700, color: shortfallColor, borderLeft: '2px solid var(--border)' }}>
                          {r.shortfall == null ? '—' : `${r.shortfall >= 0 ? '+' : ''}${fmt(r.shortfall)}`}
                        </td>
                        <td style={{ ...pTd, fontWeight: 600 }}>{countsReady ? (liveAdsets[r.st]?.cbo || 0) : "\u2014"}</td>
                        <td style={{ ...pTd, fontWeight: 600 }}>{countsReady ? (liveAdsets[r.st]?.normal || 0) : "\u2014"}</td>
                      </tr>

                      {/* Expandable monthly budget inputs */}
                      {isExpanded && (
                        <tr>
                          <td colSpan={13} style={{ padding: '14px 20px', background: 'var(--bg)', borderBottom: '2px solid var(--border)' }}>
                            {r.months.length === 0 ? (
                              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                Set start and end dates to define monthly budget periods.
                              </span>
                            ) : (
                              <div>
                                <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 10 }}>
                                  Monthly Budgets — {r.st}
                                </div>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                                  {r.months.map(ym => (
                                    <div key={ym} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                      <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>{monthLabel(ym)}</label>
                                      <input
                                        style={{ ...pacingInput, width: 120 }}
                                        type="number"
                                        min="0"
                                        placeholder="0"
                                        value={pacing[r.st]?.monthlyBudgets?.[ym] || ''}
                                        onChange={e => updateMonthBudget(r.st, ym, e.target.value)}
                                      />
                                    </div>
                                  ))}
                                </div>
                                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text-muted)' }}>
                                  Total: <strong style={{ color: 'var(--text)' }}>{r.enabled ? fmt(r.totalBudget || 0) : 'Off'}</strong>
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                      {/* Per-client subtotal */}
                      <tr>
                        <td style={{ ...pTdL, background: 'var(--bg)' }}>{brand} Total</td>
                        <td style={{ ...pTd, fontWeight: 700, textAlign: 'left', background: 'var(--bg)' }}>{fmtOrDash(sub.totalBudget)}</td>
                        <td style={{ ...pTd, background: 'var(--bg)' }} colSpan={4}></td>
                        <td style={{ ...pTd, fontWeight: 700, background: 'var(--bg)' }}>{fmtOrDash(sub.spentToDate)}</td>
                        <td style={{ ...pTd, fontWeight: 700, background: 'var(--bg)' }}>{fmtOrDash(sub.remaining)}</td>
                        <td style={{ ...pTd, fontWeight: 700, background: 'var(--bg)' }}>{fmtOrDash(sub.dailyNeeded)}</td>
                        <td style={{ ...pTd, fontWeight: 700, background: 'var(--bg)' }}>{fmtOrDash(sub.liveBudget)}</td>
                        <td style={{ ...pTd, fontWeight: 700, color: subColor, borderLeft: '2px solid var(--border)', background: 'var(--bg)' }}>
                          {subShortfall == null ? '—' : `${subShortfall >= 0 ? '+' : ''}${fmt(subShortfall)}`}
                        </td>
                        {['cbo', 'normal'].map(k => (
                          <td key={k} style={{ ...pTd, fontWeight: 700, background: "var(--bg)" }}>{countsReady ? rows.reduce((total, row) => total + (liveAdsets[row.st]?.[k] || 0), 0) : "\u2014"}</td>
                        ))}
                      </tr>
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: 8, fontSize: 11, color: 'var(--text-muted)' }}>
            Shortfall = Daily Needed − Live Daily Budget · Red = underpacing · Green = on track · Click <strong>▼ monthly</strong> to enter per-month budgets · <strong>Fetch Spend</strong> pulls spend only for months with a budget; blank months are excluded (enter 0 to include a zero-budget month)
          </div>
        </div>


      </>)}

      {/* ── Daily spend grid ─────────────────────────────────────────────── */}
      <div style={mobile ? { padding: '0 12px' } : undefined}>
      {loading ? (
        <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>Loading…</div>
      ) : states.length === 0 ? (
        <div style={{ color: 'var(--text-muted)', fontSize: 13 }}>
          No spend data for this month. Click <strong>Sync Month</strong> to fetch it, or run Sync Now on the Ads Tracking tab.
        </div>
      ) : (
        <>
          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8 }}>
            {mobile ? <strong style={{ fontSize: 13, color: 'var(--text)' }}>Daily spend</strong> : 'Drag column headers to reorder · order saves automatically'}
          </div>
          <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(100vh - 200px)', border: '1px solid var(--border)', borderRadius: 10 }}>
            <table style={{ borderCollapse: 'collapse', width: '100%' }}>
              <thead>
                <tr>
                  <th style={dayTh}>Day</th>
                  {gridBrandGroups.map(([brand, sts]) => (
                    <Fragment key={brand}>
                      {sts.map((st, i) => (
                        <th
                          key={st}
                          style={{ ...thBase, ...(i === 0 ? { borderLeft: '2px solid var(--border)' } : {}) }}
                          draggable
                          onDragStart={() => onDragStart(st)}
                          onDragOver={onDragOver}
                          onDrop={() => onDrop(st)}
                          title="Drag to reorder (within client)"
                        >
                          {st}
                        </th>
                      ))}
                      <th style={totTh}>{brand} Total</th>
                    </Fragment>
                  ))}
                  {gridBrandGroups.length > 1 && <th style={totTh}>All Total</th>}
                </tr>
              </thead>
              <tbody>
                {days.map(day => (
                  <tr key={day}>
                    <td style={dayTd}>Day {day}</td>
                    {gridBrandGroups.map(([brand, sts]) => {
                      const bTotal = sts.reduce((s, st) => s + (grid[day]?.[st] || 0), 0);
                      return (
                        <Fragment key={brand}>
                          {sts.map((st, i) => {
                            const v = grid[day]?.[st] || 0;
                            return (
                              <td key={st} style={{ ...td, color: v ? 'var(--text)' : 'var(--text-muted)', ...(i === 0 ? { borderLeft: '2px solid var(--border)' } : {}) }}>
                                {v ? fmt(v) : ''}
                              </td>
                            );
                          })}
                          <td style={{ ...td, fontWeight: 600, borderLeft: '2px solid var(--border)', background: 'var(--bg)' }}>
                            {bTotal ? fmt(bTotal) : ''}
                          </td>
                        </Fragment>
                      );
                    })}
                    {gridBrandGroups.length > 1 && (
                      <td style={{ ...td, fontWeight: 700, borderLeft: '2px solid var(--border)' }}>
                        {rowTotals[day] ? fmt(rowTotals[day]) : ''}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td style={totDay}>Total</td>
                  {gridBrandGroups.map(([brand, sts]) => (
                    <Fragment key={brand}>
                      {sts.map((st, i) => (
                        <td key={st} style={{ ...totTd, ...(i === 0 ? { borderLeft: '2px solid var(--border)' } : {}) }}>{fmt(colTotals[st])}</td>
                      ))}
                      <td style={{ ...totTd, borderLeft: '2px solid var(--border)', color: 'var(--green)' }}>
                        {fmt(sts.reduce((s, st) => s + (colTotals[st] || 0), 0))}
                      </td>
                    </Fragment>
                  ))}
                  {gridBrandGroups.length > 1 && (
                    <td style={{ ...totTd, borderLeft: '2px solid var(--border)', color: 'var(--green)', fontSize: 13 }}>
                      {fmt(grandTotal)}
                    </td>
                  )}
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
      </div>

      {/* ── Spend detail modal ───────────────────────────────────────────── */}
      {spendDetailModal && (() => {
        const st       = spendDetailModal;
        const rows     = pacingSpendDetail[st] || [];
        const total    = rows.reduce((s, c) => s + c.spend, 0);
        return (
          <div
            onClick={() => setSpendDetailModal(null)}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 24, minWidth: 400, maxWidth: 600, maxHeight: '80vh', display: 'flex', flexDirection: 'column', gap: 16 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>
                  Spend breakdown — {st}
                </div>
                <button onClick={() => setSpendDetailModal(null)} style={{ background: 'none', border: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--text-muted)', lineHeight: 1 }}>×</button>
              </div>
              <div style={{ overflowY: 'auto', flex: 1 }}>
                <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)', fontWeight: 700, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Campaign</th>
                      <th style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)', fontWeight: 700, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Spend</th>
                      <th style={{ textAlign: 'right', padding: '6px 8px', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)', fontWeight: 700, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>%</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((c, i) => (
                      <tr key={i} style={{ background: i % 2 === 0 ? 'transparent' : 'var(--bg)' }}>
                        <td style={{ padding: '7px 8px', borderBottom: '1px solid var(--border)', color: 'var(--text)' }}>{c.name}</td>
                        <td style={{ padding: '7px 8px', borderBottom: '1px solid var(--border)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{fmt(c.spend)}</td>
                        <td style={{ padding: '7px 8px', borderBottom: '1px solid var(--border)', textAlign: 'right', color: 'var(--text-muted)' }}>
                          {total > 0 ? `${((c.spend / total) * 100).toFixed(1)}%` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td style={{ padding: '8px 8px', borderTop: '2px solid var(--border)', fontWeight: 700, color: 'var(--text)' }}>Total</td>
                      <td style={{ padding: '8px 8px', borderTop: '2px solid var(--border)', textAlign: 'right', fontWeight: 700, color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>{fmt(total)}</td>
                      <td style={{ padding: '8px 8px', borderTop: '2px solid var(--border)', textAlign: 'right', color: 'var(--text-muted)' }}>100%</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {rows.length} campaign{rows.length !== 1 ? 's' : ''} · Click outside to close
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
