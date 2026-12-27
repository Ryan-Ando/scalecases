import { hyrosState } from './mvaHyros.js';

const TZ = 'America/Los_Angeles';
const AMBER_MS = (2 * 60 + 15) * 60 * 1000;
const RED_MS = 4 * 60 * 60 * 1000;

const ACCOUNT_NAMES = {
  '1125965718442560': 'B2C PPL',
  '29300658139571561': 'LSS Test',
  '398928359758242': 'Acc Con',
  '758516163121709': 'Zemsky',
};

export function accountLabel(id) {
  const digits = String(id || '').replace(/^act_/, '');
  const name = ACCOUNT_NAMES[digits];
  const tail = digits.slice(-4) || String(id || '');
  return name ? `${name} ${tail}` : tail;
}

export function pulledAt(status, dashboard) {
  return dashboard?.generatedAt || dashboard?.pulledAt || status?.schedule?.lastSuccessAt || null;
}

export function formatPt(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  return `${formatted} PT`;
}

export function relativeAge(iso, now) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  const minutes = Math.floor((now.getTime() - date.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 48) return rest ? `${hours}h ${rest}m ago` : `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function freshnessTone(iso, now, lastError) {
  if (lastError) return 'red';
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return 'neutral';
  const age = now.getTime() - date.getTime();
  if (age > RED_MS) return 'red';
  if (age > AMBER_MS) return 'amber';
  return 'neutral';
}

export function hyrosLine(dashboard) {
  const byAccount = dashboard?.hyros?.byAccount;
  if (!byAccount || typeof byAccount !== 'object') return '';
  // The '*' row is leads Hyros has not tied to an account yet. They are missing from the counts too.
  const rows = Object.entries(byAccount);
  if (!rows.length) return '';
  const state = hyrosState(dashboard);
  const through = state.leadsThrough ? ` · leads through ${formatPt(state.leadsThrough)}` : '';
  if (!state.partial) return `Hyros complete${through}`;
  const noun = state.pending === 1 ? 'lead' : 'leads';
  const list = state.listComplete === false ? ', lead list incomplete' : '';
  return `Hyros partial, ${state.pending} ${noun} pending${list}${through}`;
}

export function accountLine(dashboard) {
  const adsets = Array.isArray(dashboard?.adsets) ? dashboard.adsets.length : null;
  const counts = dashboard?.accountCounts && typeof dashboard.accountCounts === 'object'
    ? dashboard.accountCounts : null;
  const ids = counts ? Object.keys(counts) : [];
  if (adsets == null && !ids.length) return '';
  const total = adsets == null ? '' : `${adsets} ad set${adsets === 1 ? '' : 's'}`;
  if (!ids.length) return total;
  const parts = ids
    .slice()
    .sort((a, b) => (Number(counts[b]) || 0) - (Number(counts[a]) || 0) || accountLabel(a).localeCompare(accountLabel(b)))
    .map(id => `${accountLabel(id)}: ${Number(counts[id]) || 0}`);
  const accounts = `${ids.length} account${ids.length === 1 ? '' : 's'}`;
  return [total, accounts, parts.join(', ')].filter(Boolean).join(' · ');
}

function pacificHour(now) {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', hourCycle: 'h23',
  }).format(now);
  return Number(hour);
}

function clockLabel(hour) {
  const h = hour % 12 || 12;
  return `${h}:00 ${hour < 12 ? 'AM' : 'PM'} PT`;
}

export function nextSlotLine(status, now) {
  const slots = String(status?.schedule?.slots || '')
    .split(',')
    .filter(item => item.trim())
    .map(item => Number(item.trim()))
    .filter(hour => hour >= 0 && hour <= 23);
  if (!slots.length) return '';
  const hour = pacificHour(now);
  const upcoming = slots.find(slot => slot > hour);
  const text = upcoming == null ? `${clockLabel(slots[0])} tomorrow` : clockLabel(upcoming);
  return `Next slot ${text}`;
}

export function lastErrorText(status) {
  const scheduled = status?.schedule?.lastError;
  if (scheduled) return String(scheduled);
  if (status?.ok === false && status?.error) return String(status.error);
  return '';
}

export function describeFreshness({ status, dashboard, now = new Date() } = {}) {
  const at = pulledAt(status, dashboard);
  const showing = accountLine(dashboard);
  const hyros = hyrosLine(dashboard);
  const hasSnapshot = dashboard && dashboard.ready !== false && (showing || hyros);
  if (!at && !hasSnapshot) {
    return { empty: true, tone: 'neutral', headline: 'No data pulled yet', lines: [], error: '' };
  }
  const error = lastErrorText(status);
  const lines = [];
  if (showing) lines.push(showing);
  if (hyros) lines.push(hyros);
  if (at) lines.push(`Last pulled ${formatPt(at)} · ${relativeAge(at, now)}`);
  const next = nextSlotLine(status, now);
  if (next) lines.push(next);
  return {
    empty: false,
    tone: freshnessTone(at, now, error),
    headline: '',
    lines,
    error: error ? error.slice(0, 180) : '',
  };
}
