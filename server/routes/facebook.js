import { inScope, isMixed, scopedRows } from '../campaignScope.js';
import { enabledAdsetIds, deliveryFilter } from '../adDelivery.js';
import { countCampaignSets } from '../campaignCount.js';
import { isLaw } from '../niche.js';
import { Router } from 'express';
import fetch from 'node-fetch';
import fs from 'fs';
import path from 'path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { whopDailyCampaignRows, whopCampaignSpend, whopLiveBudgetAdsets, whopDebug } from './whop.js';

// Optional dedicated-egress proxy for ALL FB API traffic. Render's shared
// outbound IPs are pooled across thousands of customers, and Meta throttles
// by source IP at the infrastructure level — the leading explanation for
// code-4 "Application request limit reached" with every published usage
// gauge at 0%. Set FB_PROXY_URL (http://user:pass@host:port) to route FB
// calls through a clean static IP without touching code.
const FB_PROXY_AGENT = process.env.FB_PROXY_URL ? new HttpsProxyAgent(process.env.FB_PROXY_URL) : null;
if (FB_PROXY_AGENT) console.log('[fb] routing FB API traffic through FB_PROXY_URL');

const router = Router();
const FB_API = 'https://graph.facebook.com/v19.0';

// ── Date blacklist — these dates are excluded from all insights except the spend tracker ──
const BLACKLIST_DATES = new Set(isLaw ? ['2026-03-28'] : []);   // a law-account data problem

function isoDateOffset(dateStr, days) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function presetToRange(preset) {
  const today = new Date().toISOString().slice(0, 10);
  const ago = n => isoDateOffset(today, -n);
  switch (preset) {
    case 'today':      return { since: today, until: today };
    case 'yesterday':  return { since: ago(1), until: ago(1) };
    case 'last_7d':    return { since: ago(6), until: today };
    case 'last_14d':   return { since: ago(13), until: today };
    case 'last_30d':   return { since: ago(29), until: today };
    case 'this_month': {
      const d = new Date();
      return { since: `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-01`, until: today };
    }
    case 'maximum':    return { since: isoDateOffset(today, -(36 * 30)), until: today };
    default:           return { since: ago(29), until: today };
  }
}

// ── Blacklist deduction cache ────────────────────────────────────────────────
// Stores per-entity deductions for each blacklisted date. Populated lazily and
// kept for the lifetime of the server process — blacklisted dates are fixed past
// dates whose FB data will never change.
const ADDITIVE_FIELDS = ['spend','impressions','reach','clicks','unique_inline_link_clicks'];
const _blacklistDeductions = {}; // level:filtersKey → { entityId: { field: num, actions: [...] } }

async function getBlacklistDeductions(level, filters = {}) {
  const key = `${level}:${JSON.stringify(filters)}`;
  if (_blacklistDeductions[key]) return _blacklistDeductions[key];

  const deductions = {};
  for (const date of BLACKLIST_DATES) {
    const rows = await fetchInsightsRaw(level, null, filters, { since: date, until: date });
    for (const row of rows) {
      const id = row.campaign_id || row.adset_id || row.ad_id;
      if (!id) continue;
      if (!deductions[id]) deductions[id] = { actions: [] };
      for (const f of ADDITIVE_FIELDS) {
        deductions[id][f] = (deductions[id][f] || 0) + (parseFloat(row[f]) || 0);
      }
      for (const a of (row.actions || [])) {
        const ex = deductions[id].actions.find(x => x.action_type === a.action_type);
        if (ex) ex.value = String(parseFloat(ex.value || 0) + parseFloat(a.value || 0));
        else deductions[id].actions.push({ ...a });
      }
    }
  }
  _blacklistDeductions[key] = deductions;
  return deductions;
}

// Subtracts blacklist deductions from a raw insights array.
function applyBlacklistDeductions(rows, deductions) {
  return rows.map(row => {
    const id  = row.campaign_id || row.adset_id || row.ad_id;
    const ded = deductions[id];
    if (!ded) return row;
    const out = { ...row };
    // clear rate fields — values will be wrong after subtraction anyway; recomputed downstream
    delete out.cpm; delete out.ctr; delete out.unique_ctr;
    delete out.frequency; delete out.cost_per_unique_inline_link_click; delete out.cost_per_result;
    for (const f of ADDITIVE_FIELDS) {
      if (out[f] != null) out[f] = String(Math.max(0, parseFloat(out[f] || 0) - (ded[f] || 0)));
    }
    if (ded.actions.length && out.actions) {
      out.actions = out.actions.map(a => {
        const d = ded.actions.find(x => x.action_type === a.action_type);
        if (!d) return a;
        return { ...a, value: String(Math.max(0, parseFloat(a.value || 0) - parseFloat(d.value || 0))) };
      });
    }
    // Recompute ratio metrics from the adjusted additive fields
    const spend   = parseFloat(out.spend)   || 0;
    const impr    = parseFloat(out.impressions) || 0;
    const reach   = parseFloat(out.reach)   || 0;
    const uclicks = parseFloat(out.unique_inline_link_clicks) || 0;
    if (impr  > 0) out.cpm       = String(((spend / impr)  * 1000).toFixed(4));
    if (impr  > 0 && reach > 0) out.frequency  = String((impr / reach).toFixed(4));
    if (reach > 0) out.unique_ctr = String(((uclicks / reach) * 100).toFixed(4));
    if (uclicks > 0) out.cost_per_unique_inline_link_click = String((spend / uclicks).toFixed(4));
    return out;
  });
}

// Returns true if the given date range contains any blacklisted date.
function rangeContainsBlacklist(since, until) {
  for (const d of BLACKLIST_DATES) if (d >= since && d <= until) return true;
  return false;
}

// ── Server-side cache for FB API responses ──────────────────────────────────
// Keyed by request path+params. TTL: 2 hours. Survives across client reloads
// AND server restarts (persisted to DATA_DIR) — every deploy used to wipe the
// cache, turning the next tab load into a cold ~20-call burst that tripped
// FB's throttle. Warm cache across restarts is the single biggest call saver.
const _cache = new Map();
const CACHE_TTL = 2 * 60 * 60 * 1000;
const CACHE_FILE = path.join(process.env.DATA_DIR || './data', adAccounts().some(isMixed) ? 'fb-cache-lss-v1.json' : 'fb-cache.json');

try {
  const saved = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  for (const [k, v] of Object.entries(saved)) {
    if (Date.now() - v.ts < 48 * 60 * 60 * 1000) _cache.set(k, v);
  }
  console.log(`[fb-cache] restored ${_cache.size} entries from disk`);
} catch { /* first boot or no persistent disk — start cold */ }

let _cacheSaveTimer = null;
function scheduleCacheSave() {
  if (_cacheSaveTimer) return;
  _cacheSaveTimer = setTimeout(() => {
    _cacheSaveTimer = null;
    try {
      fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
      fs.writeFileSync(CACHE_FILE, JSON.stringify(Object.fromEntries(_cache)));
    } catch (e) { console.warn('[fb-cache] save failed:', e.message); }
  }, 30_000); // debounced — at most one disk write per 30s
}

function cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  // Expired entries are kept (not deleted) so routes can fall back to stale
  // data when FB is rate-limited — a stale number beats an error page.
  if (Date.now() - entry.ts > (entry.ttl ?? CACHE_TTL)) return null;
  _stats.cacheHits++;
  if (entry.partial && Array.isArray(entry.data)) {
    const partial = [...entry.data];
    partial.failedAccounts = entry.failedAccounts || adAccounts();
    return partial;
  }
  return entry.data;
}
function cacheGetStale(key) {
  const entry = _cache.get(key);
  if (!entry) return null;
  return { data: entry.data, ageMinutes: Math.round((Date.now() - entry.ts) / 60000) };
}
function cacheSet(key, data, ttl) {
  _cache.set(key, { data, ts: Date.now(), ttl });
  // Bound memory now that expired entries linger for stale-serving
  if (_cache.size > 400) {
    for (const [k, v] of _cache) {
      if (Date.now() - v.ts > 48 * 60 * 60 * 1000) _cache.delete(k);
    }
  }
  scheduleCacheSave();
}

function sendCachedPayload(res, payload) {
  if (payload.failedAccounts?.length) res.set('X-FB-Failed-Accounts', payload.failedAccounts.join(','));
  if (payload.staleAgeMinutes != null) res.set('X-Stale-Minutes', String(payload.staleAgeMinutes));
  return res.json(payload);
}

// Matches both real FB throttle errors and our own breaker's "call skipped"
// errors — the cases where serving stale cached data is the right response.
const THROTTLED_RE = /request limit|too many calls|rate.?limit|call skipped/i;
function isThrottled(e) { return THROTTLED_RE.test(e?.message || ''); }

// Rate-limited accounts don't throw at the route level — they're skipped and
// the payload comes back PARTIAL (whole accounts missing). Detect that via the
// accountErrors timestamps, and never let a partial payload replace or hide a
// fuller cached one: stale-but-complete beats fresh-but-missing-an-account.
function errStamp() { return JSON.stringify(Object.values(_stats.accountErrors).map(e => e?.ts)); }

// ── Background cache rewarm ──────────────────────────────────────────────────
// When a payload comes back partial because accounts were rate-limited, the
// data used to stay stale until the user happened to reload after the cooldown
// — the user was the retry mechanism. Instead, automatically re-run the fetch
// once cooldowns clear so fresh data lands in cache before the next view.
// Max 3 attempts per key; a successful full fetch resets the counter.
const _rewarms = new Map(); // cacheKey → { timer, tries }
function scheduleRewarm(cacheKey, fn) {
  const entry = _rewarms.get(cacheKey) || { timer: null, tries: 0 };
  if (entry.timer || entry.tries >= 3) return;
  const active = Object.values(_cooldowns).filter(t => t > Date.now());
  const until = active.length ? Math.max(...active) : Date.now();
  const delay = Math.min(75 * 60_000, Math.max(3 * 60_000, until - Date.now() + 2 * 60_000));
  entry.tries++;
  entry.timer = setTimeout(async () => {
    entry.timer = null;
    try {
      console.log(`[rewarm] refetching ${cacheKey} (attempt ${entry.tries})`);
      await dedupInflight(cacheKey, fn);
    } catch (e) { console.warn(`[rewarm] ${cacheKey} failed:`, e.message); }
  }, delay);
  _rewarms.set(cacheKey, entry);
  console.log(`[rewarm] ${cacheKey} scheduled in ${Math.round(delay / 60000)}m (attempt ${entry.tries})`);
}

function cachePartialAware(key, data, failedDuringFetch, ttl) {
  if (!failedDuringFetch) {
    cacheSet(key, data, ttl);
    const rewarm = _rewarms.get(key);
    if (rewarm?.timer) clearTimeout(rewarm.timer);
    _rewarms.delete(key);
    return data;
  }
  const stale = cacheGetStale(key);
  // Equal row counts do not imply complete metrics: metadata can succeed
  // while an entire account's insights fail. Keep the last good snapshot.
  if (stale && !_cache.get(key)?.partial && Array.isArray(stale.data) && Array.isArray(data)) {
    const fallback = [...stale.data];
    fallback.failedAccounts = data.failedAccounts || adAccounts();
    fallback.staleAgeMinutes = stale.ageMinutes;
    return fallback;
  }
  cacheSet(key, data, 10 * 60 * 1000);
  _cache.get(key).partial = true;
  _cache.get(key).failedAccounts = data.failedAccounts || adAccounts();
  data.failedAccounts = _cache.get(key).failedAccounts;
  return data;
}

// Coalesce concurrent identical fetches — two tabs (or a double-mount) asking
// for the same uncached payload must cost ONE set of FB calls, not two.
const _inflight = new Map();
function dedupInflight(key, fn) {
  const existing = _inflight.get(key);
  if (existing) return existing;
  const p = Promise.resolve().then(fn).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

// ── Serialized FB request queue ─────────────────────────────────────────────
// All FB API page fetches run through this queue one at a time with a gap
// between calls. This prevents simultaneous multi-account bursts from tripping
// the per-user rate limit.
// Tunable from Render env without a code push (FB's burst detector is opaque).
// Clamped to ≥250ms — a mis-set env var (e.g. "10" meaning 10s) must never
// machine-gun FB at 100 calls/sec (happened 2026-07-25, instant trip).
const FB_CALL_GAP_MS = Math.max(250, parseInt(process.env.FB_CALL_GAP_MS, 10) || 1000); // ms between consecutive FB API calls
// Page size for insights queries. The Jul-Aug 2026 experiment settled it:
// trips continued unchanged at 250 rows/page for a month, so FB's code-4
// throttle keys on CALL COUNT in a burst window, not per-call weight. Bigger
// pages = fewer calls = smaller bursts, so 500 (FB's max) is optimal.
const FB_INSIGHTS_PAGE_SIZE = Math.min(500, Math.max(25, parseInt(process.env.FB_INSIGHTS_PAGE_SIZE, 10) || 500));
const _fbQueue = [];
let _fbRunning = false;
let _fbNextCallAt = 0;

function liveCampaignCount(accountId, campaignId) {
  const account = 'act_' + String(accountId).replace(/^act_/, '');
  if (!/^\d+$/.test(campaignId) || !adAccounts().includes(account)) throw Error('Unknown Meta campaign account');
  return dedupInflight('capacity:' + account + ':' + campaignId, () =>
    withAltRetry(account, pickSource(getReadTokenSource()), src =>
      countCampaignSets(account, campaignId, async after => {
        assertAccountAvailable(account, src);
        const params = new URLSearchParams({fields:'id,account_id,campaign_id,status', limit:500, access_token:tokenFor(src)});
        if (after) params.set('after', after);
        const r = await fbFetch(FB_API + '/' + campaignId + '/adsets?' + params, account, src);
        captureRateLimit(account, r.headers, src);
        const page = await r.json();
        if (page.error) throw fbError(account, page.error);
        if (!r.ok) throw Error('Meta ad set request failed');
        return page;
      })));
}

function fbFetch(url, account, source) {
  return new Promise((resolve, reject) => {
    _fbQueue.push({ url, account, source, resolve, reject });
    _drainFbQueue();
  });
}

async function _drainFbQueue() {
  if (_fbRunning) return;
  _fbRunning = true;
  try {
    while (_fbQueue.length > 0) {
      const { url, account, source, resolve, reject } = _fbQueue.shift();
      try {
        assertAccountAvailable(account, source);
        const delay = _fbNextCallAt - Date.now();
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        assertAccountAvailable(account, source);
        _stats.callCount++;
        try {
          const response = await fetch(url, FB_PROXY_AGENT ? { agent: FB_PROXY_AGENT } : {});
          captureRateLimit(account, response.headers, source);
          // Process errors before advancing the queue, so queued pages cannot
          // slip through while the caller is still decoding the response.
          const body = await response.json();
          response.json = async () => body;
          if (body?.error) {
            _stats.errors++;
            const error = fbError(account, body.error);
            noteAccountError(account, error.message, source);
            error.noted = true;
            throw error;
          }
          resolve(response);
        } finally {
          // Retain the deadline across idle periods, including pagination gaps.
          _fbNextCallAt = Date.now() + FB_CALL_GAP_MS;
        }
      } catch (error) { reject(error); }
    }
  } finally { _fbRunning = false; }
}

const _stats = {
  callCount: 0,     // total real FB API calls (not cache hits)
  cacheHits: 0,     // served from cache
  errors: 0,        // failed calls
  accountErrors: {}, // account → last error message
  rateLimits: {},   // account → { call_count, total_time, total_cputime } (percentages 0–100)
  appUsage: {},     // token source → latest x-app-usage {call_count,total_time,total_cputime,ts} — FB's own app-quota gauge
  recentCalls: [],  // last 100 calls
  sessionStart: Date.now(),
};

function recordCall(account, path, pages) {
  const entry = { ts: Date.now(), account, path, pages };
  _stats.recentCalls.unshift(entry);
  if (_stats.recentCalls.length > 100) _stats.recentCalls.length = 100;
}

function captureRateLimit(account, headers, src) {
  try {
    const appUsage = headers.get('x-app-usage');
    if (appUsage) {
      const parsed = JSON.parse(appUsage);
      _stats.rateLimits[account] = { ...(_stats.rateLimits[account] || {}), ...parsed };
      if (src) _stats.appUsage[src] = { ...parsed, ts: Date.now() };
    }
    const acctUsage = headers.get('x-ad-account-usage');
    if (acctUsage) {
      const parsed = JSON.parse(acctUsage);
      _stats.rateLimits[account] = { ...(_stats.rateLimits[account] || {}), acc_id_util_pct: parsed.acc_id_util_pct };
    }
    const bizUsage = headers.get('x-business-use-case-usage');
    if (bizUsage) {
      const parsed = JSON.parse(bizUsage);
      const first = Object.values(parsed)[0]?.[0];
      if (first) _stats.rateLimits[account] = { ...(_stats.rateLimits[account] || {}), biz_call_count: first.call_count, biz_total_cputime: first.total_cputime, biz_total_time: first.total_time };
    }
  } catch { /* ignore malformed headers */ }
}

const INSIGHTS_FIELDS = [
  'spend',
  'impressions',
  'reach',
  'clicks',
  'unique_inline_link_clicks',
  'cpm',
  'ctr',
  'unique_ctr',
  'frequency',
  'cost_per_unique_inline_link_click',
  'cost_per_result',
  'actions',                 // re-added — gives the canonical result count via extractResults()
].join(',');

// Extract lead/result count.
// Primary: spend ÷ cost_per_result — FB computes CPR against the campaign's configured
// result type with the configured attribution window, so this matches what FB Ads Manager
// reports under "Results". Distribution is consistent across pixel-based and lead-form ads.
// Fallback: actions[] (raw event count, can include view-through pixel fires and over-counts
// some states). Only used when CPR is unavailable.
function extractResults(insightRow) {
  const actions = insightRow.actions || [];

  // When cost_per_result names the campaign's configured result type (e.g.
  // "conversions:offsite_conversion.fb_pixel_custom.sc" — a per-state custom
  // conversion), count exactly that action. Zero fires means zero results —
  // matching Ads Manager — NOT a fallback to generic pixel leads, which
  // over-counts (fires for other states, dupes).
  const indicator = Array.isArray(insightRow.cost_per_result)
    ? insightRow.cost_per_result[0]?.indicator
    : null;
  if (indicator) {
    const actionType = indicator.replace(/^(conversions|actions):/, '');
    const act = actions.find(a => a.action_type === actionType);
    if (act) return { results: parseInt(act.value, 10) || 0, resultType: 'Results' };
    const cprStr = parseCpr(insightRow.cost_per_result);
    const spend = parseFloat(insightRow.spend);
    if (cprStr && spend > 0) return { results: Math.round(spend / parseFloat(cprStr)), resultType: 'Results' };
    return { results: 0, resultType: 'Results' };
  }

  const cprStr = parseCpr(insightRow.cost_per_result);
  const cpr = parseFloat(cprStr);
  const spend = parseFloat(insightRow.spend);
  if (cpr > 0 && spend > 0) {
    return { results: Math.round(spend / cpr), resultType: 'Results' };
  }

  const leadTypes = [
    'offsite_conversion.fb_pixel_lead',
    'onsite_conversion.lead_grouped',
    'contact',
    'schedule',
    'submit_application',
  ];
  for (const type of leadTypes) {
    const action = actions.find(a => a.action_type === type);
    if (action) return { results: parseInt(action.value, 10) || 0, resultType: 'Leads' };
  }

  const broadLead = actions.find(a => a.action_type !== 'lead' && a.action_type.includes('lead'));
  if (broadLead) return { results: parseInt(broadLead.value, 10) || 0, resultType: 'Leads' };

  return { results: 0, resultType: 'Leads' };
}

// Compute CPL from spend ÷ leads when FB doesn't return cost_per_result
// cost_per_result from FB can be a scalar string OR an array [{indicator, values:[{value}]}]
function parseCpr(raw) {
  if (!raw) return null;
  if (!Array.isArray(raw)) {
    const v = parseFloat(raw);
    return (!isNaN(v) && v > 0) ? raw : null;
  }
  if (raw.length > 0) {
    const v = parseFloat(raw[0]?.values?.[0]?.value ?? raw[0]?.value);
    return (!isNaN(v) && v > 0) ? v.toFixed(2) : null;
  }
  return null;
}

function computedCpl(ins, extracted) {
  const fromFb = parseCpr(ins.cost_per_result);
  if (fromFb) return fromFb;
  const spend = parseFloat(ins.spend);
  if (extracted.results > 0 && spend > 0) return (spend / extracted.results).toFixed(2);
  return null;
}

function computedCpc(ins) {
  if (ins.cost_per_unique_inline_link_click) return ins.cost_per_unique_inline_link_click;
  const spend = parseFloat(ins.spend);
  const clicks = parseFloat(ins.unique_inline_link_clicks);
  if (clicks > 0 && spend > 0) return (spend / clicks).toFixed(2);
  return null;
}

// Website/primary reads normally use the published app's token; "switch app"
// (via the Telegram bot) flips them onto the backup app's separate rate-limit
// bucket until switched back (or the server redeploys).
let _readTokenSource = 'primary';
function setReadTokenSource(src) { _readTokenSource = src === 'bot' ? 'bot' : 'primary'; }
function getReadTokenSource() { return _readTokenSource; }

function tokenFor(src) {
  if (src === 'bot' && process.env.FB_WRITE_TOKEN) return process.env.FB_WRITE_TOKEN;
  return process.env.FB_ACCESS_TOKEN;
}

// Automatic failover: when the preferred app is in an app-wide rate-limit
// cooldown but the other app's bucket is healthy, use the other app. This is
// what keeps cheap reads (Spend Sheet budgets, adset metadata) working while
// one app cools down, without the user having to text "switch".
function appCooling(src) {
  const until = _cooldowns[`app:${src}`];
  return !!(until && Date.now() < until);
}
function pickSource(preferred) {
  if (!process.env.FB_WRITE_TOKEN) return preferred; // only one bucket exists
  const alt = preferred === 'primary' ? 'bot' : 'primary';
  if (appCooling(preferred) && !appCooling(alt)) return alt;
  return preferred;
}

// Multi-account fetches alternate accounts between the two apps. FB's code-4
// throttle fires on per-app call BURSTS even with x-app-usage at 0% (proven
// 2026-07-22), so halving each app's share of a burst prevents trips in a way
// raw quota headroom can't.
function spreadSource(preferred, i) {
  if (!process.env.FB_WRITE_TOKEN) return preferred;
  const alt = preferred === 'primary' ? 'bot' : 'primary';
  return pickSource(i % 2 === 0 ? preferred : alt);
}

function token() {
  return tokenFor(pickSource(_readTokenSource));
}

// The bot/digest reads go through the second (unpublished) app's token when
// available — Meta rate-limits per app+account, so this is a separate quota
// bucket from the website's published-app reads.
function botToken() {
  return process.env.FB_WRITE_TOKEN || process.env.FB_ACCESS_TOKEN;
}

function getRateLimitInfo() {
  const cooldowns = {}, appCooldowns = {};
  for (const [k, v] of Object.entries(_cooldowns)) {
    if (k.startsWith('acct:')) {
      // Key shape is acct:<source>:<account id> — collapse to per-account
      // (max remaining) for display; digest looks entries up by plain id
      const id = k.slice(5).replace(/^(primary|bot):/, '');
      cooldowns[id] = Math.max(cooldowns[id] || 0, v);
    } else if (k.startsWith('app:')) appCooldowns[k.slice(4)] = v;
  }
  return { rateLimits: _stats.rateLimits, accountErrors: _stats.accountErrors, cooldowns, appCooldowns, lastTrip: _stats.lastTrip || null, appUsage: _stats.appUsage };
}

// Which FB app each token belongs to — if primary and backup resolve to the
// SAME app id, there is no second quota bucket and switching does nothing.
let _tokenApps = null;
async function tokenAppInfo() {
  if (_tokenApps) return _tokenApps;
  const out = {};
  for (const [label, tok] of [['primary', process.env.FB_ACCESS_TOKEN], ['backup', process.env.FB_WRITE_TOKEN]]) {
    if (!tok) { out[label] = null; continue; }
    try {
      const r = await fetch(`${FB_API}/app?fields=id,name&access_token=${tok}`);
      const j = await r.json();
      out[label] = j.error ? { error: (j.error.message || '').slice(0, 80) } : { id: j.id, name: j.name };
    } catch (e) { out[label] = { error: e.message }; }
  }
  _tokenApps = out;
  return out;
}

// ── Rate-limit circuit breaker ───────────────────────────────────────────────
// When FB throttles, STOP calling — the bucket only drains while we stay
// quiet. "Application request limit reached" is APP-level, so it trips the
// breaker for the whole token source, not just the account that reported it.
// Repeat strikes escalate 15m → 60m (a rolling hourly window can't recover
// in 15-minute gaps).
const RATE_LIMIT_RE = /request limit|too many calls|rate.?limit|call skipped/i;
const _cooldowns = {};  // 'acct:<id>' | 'app:primary' | 'app:bot' → until-ts
const _strikes = {};    // same keys → { count, last }

function tripCooldown(key) {
  const s = _strikes[key] = _strikes[key] || { count: 0, last: 0 };
  if (Date.now() - s.last > 90 * 60 * 1000) s.count = 0;
  // Trips within the same 2-minute burst are ONE event — two accounts hitting
  // the same app seconds apart must not escalate straight to a 60m lockout
  if (s.count === 0 || Date.now() - s.last > 2 * 60 * 1000) s.count++;
  s.last = Date.now();
  const mins = s.count >= 2 ? 60 : 15;
  _cooldowns[key] = Date.now() + mins * 60 * 1000;
  console.warn(`[cooldown] ${key} — no calls for ${mins}m (strike ${s.count})`);
}

function noteAccountError(account, message, source) {
  const isSkip = /call skipped/.test(message);
  // A breaker "call skipped" message must never clobber the real FB error
  // that tripped the cooldown — that's the message the user needs to see.
  const prev = _stats.accountErrors[account];
  if (!isSkip || !prev || !RATE_LIMIT_RE.test(prev.message || '')) {
    _stats.accountErrors[account] = { message, ts: Date.now() };
  }
  if (isSkip || !RATE_LIMIT_RE.test(message)) return;
  // Freeze FB's own app-quota gauge (x-app-usage from the failing response) into the
  // trip record — call_count near 100 proves the app bucket was genuinely full
  // (something else is burning quota); near 0 means FB burst-throttled a light call.
  _stats.lastTrip = { account, source: source || null, message, ts: Date.now(), appUsage: _stats.appUsage[source || 'primary'] || null };
  // Account throttles are per app+account, so the cooldown is keyed with the
  // source — the same account stays callable through the OTHER app's bucket.
  tripCooldown(`acct:${source || 'primary'}:${account}`);
  if (source && /application request limit/i.test(message)) tripCooldown(`app:${source}`);
}

function assertAccountAvailable(account, source) {
  const src = source || 'primary';
  for (const key of [`acct:${src}:${account}`, `app:${src}`]) {
    const until = _cooldowns[key];
    if (until && Date.now() < until) {
      throw new Error(`[${account}] ${key.startsWith('app:') ? 'APP-WIDE ' : ''}rate-limit cooldown (${Math.ceil((until - Date.now()) / 60000)}m left) — call skipped`);
    }
  }
}
function isRateLimitError(e) { return RATE_LIMIT_RE.test(e?.message || ''); }

// One immediate retry through the OTHER app when an account hits a rate limit —
// the failing app's breaker still trips, but the account's data arrives in THIS
// response instead of leaving a hole in the payload until the next reload.
// Errors noted here are marked .noted so callers don't double-record them.
// GATED to one rescue per 90s: when several parallel account fetchers all trip
// one app, letting every one of them refetch through the other app dumps the
// combined burst there and trips BOTH apps (happened 2026-07-25). The rest
// fall back to stale cache instead.
let _lastAltRetry = 0;
async function withAltRetry(account, src, fn) {
  try {
    return await fn(src);
  } catch (e) {
    const alt = src === 'primary' ? 'bot' : 'primary';
    const throttled = isRateLimitError(e) || /call skipped/.test(e?.message || '');
    if (!throttled || !process.env.FB_WRITE_TOKEN || appCooling(alt)) throw e;
    if (!e.noted) noteAccountError(account, e.message, src);
    if (Date.now() - _lastAltRetry < 90_000) {
      console.warn(`[alt-retry] ${account} hit limit on ${src} app — rescue gate closed, serving stale instead`);
      e.noted = true;
      throw e;
    }
    _lastAltRetry = Date.now();
    console.warn(`[alt-retry] ${account} hit limit on ${src} app — retrying via ${alt}`);
    try {
      return await fn(alt);
    } catch (e2) {
      if (!e2.noted) noteAccountError(account, e2.message, alt);
      e2.noted = true;
      throw e2;
    }
  }
}

// Support multiple ad accounts: FB_AD_ACCOUNTS=act_111,act_222 (act_ prefix optional)
function adAccounts() {
  return (process.env.FB_AD_ACCOUNTS || '')
    .split(',')
    .map(a => {
      const id = a.trim();
      return id.startsWith('act_') ? id : `act_${id}`;
    })
    .filter(id => id !== 'act_');
}

// Keep FB's error code/subcode/trace id in thrown messages — distinguishes
// app-level (code 4), account-level (17/80004) and insights-specific
// (subcode 1504022) throttles, and gives Meta support a trace id to look up.
function fbError(account, error) {
  const bits = [`code ${error.code ?? '?'}`];
  if (error.error_subcode) bits.push(`subcode ${error.error_subcode}`);
  if (error.fbtrace_id) bits.push(`trace ${error.fbtrace_id}`);
  return new Error(`[${account}] ${error.message} (${bits.join(', ')})`);
}

// Fetch insights for one account
async function fetchInsightsForAccount(account, level, datePreset, filters = {}, timeRange = null, src = null) {
  src = src || pickSource(getReadTokenSource());
  assertAccountAvailable(account, src);
  const params = new URLSearchParams({
    level,
    fields: `${level}_id,${level}_name,${INSIGHTS_FIELDS}`,
    access_token: tokenFor(src),
    limit: FB_INSIGHTS_PAGE_SIZE,
  });

  if (timeRange) {
    params.set('time_range', JSON.stringify(timeRange));
  } else {
    params.set('date_preset', datePreset || 'last_30d');
  }

  if (isMixed(account) && level !== 'campaign') params.set('fields', params.get('fields') + ',campaign_name');
  if (filters.campaign_id) params.set('filtering', JSON.stringify([{ field: 'campaign.id', operator: 'EQUAL', value: filters.campaign_id }]));
  if (filters.adset_id) params.set('filtering', JSON.stringify([{ field: 'adset.id', operator: 'EQUAL', value: filters.adset_id }]));

  // Retry transient failures ("An unknown error occurred") — one hiccup must
  // not drop the whole account from the tabs. Rate limits are never retried
  // here; withAltRetry handles those through the other app.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const all = [];
    try {
      let url = `${FB_API}/${account}/insights?${params}`;
      let pages = 0;
      while (url) {
        const res = await fbFetch(url, account, src);
        pages++;
        captureRateLimit(account, res.headers, src);
        const json = await res.json();
        if (json.error) { _stats.errors++; throw fbError(account, json.error); }
        all.push(...scopedRows(account, json.data || []));
        url = json.paging?.next || null;
      }
      recordCall(account, 'insights', pages);
      return all;
    } catch (e) {
      if (attempt === 3 || isRateLimitError(e)) throw e;
      console.warn(`FB insights ${account} attempt ${attempt} failed, retrying:`, e.message);
      await new Promise(r => setTimeout(r, attempt * 5000));
    }
  }
}

// Fetch insights from all accounts and merge — skips accounts that error (raw, no blacklist)
async function fetchInsightsRaw(level, datePreset, filters = {}, timeRange = null) {
  const accounts = adAccounts();
  // Resolve each account's token source ONCE up front — recomputing after a
  // parallel account already tripped a cooldown would mis-attribute errors
  const srcs = accounts.map((a, i) => spreadSource(getReadTokenSource(), i));
  const settled = await Promise.allSettled(accounts.map((a, i) =>
    withAltRetry(a, srcs[i], s => fetchInsightsForAccount(a, level, datePreset, filters, timeRange, s))));
  const failedAccounts = [];
  const rows = settled.flatMap((r, i) => {
    if (r.status === 'rejected') {
      const msg = r.reason?.message || 'unknown error';
      const acct = accounts[i];
      console.warn('FB insights skipped account:', msg);
      if (!r.reason?.noted) noteAccountError(acct, msg, srcs[i]);
      failedAccounts.push(acct);
      return [];
    }
    return r.value;
  });
  rows.failedAccounts = failedAccounts; // per-fetch signal (never JSON-serialized)
  return rows;
}

// Fetch insights with automatic blacklist date exclusion.
// Fetches the full range once, then subtracts cached per-entity deductions for blacklisted dates.
// Pass full=true to bypass blacklist (spend tracker).
async function fetchInsights(level, datePreset, filters = {}, timeRange = null, full = false) {
  if (full) return fetchInsightsRaw(level, datePreset, filters, timeRange);

  // Check if the effective range overlaps any blacklisted date
  const checkRange = timeRange || presetToRange(datePreset || 'last_30d');
  if (!rangeContainsBlacklist(checkRange.since, checkRange.until)) {
    return fetchInsightsRaw(level, datePreset, filters, timeRange);
  }

  // Fetch full range + cached deductions in parallel, then subtract
  const [rows, deductions] = await Promise.all([
    fetchInsightsRaw(level, datePreset, filters, timeRange),
    getBlacklistDeductions(level, filters),
  ]);
  const adjusted = applyBlacklistDeductions(rows, deductions);
  adjusted.failedAccounts = rows.failedAccounts;
  return adjusted;
}

// Fetch a list endpoint (campaigns/adsets/ads) from all accounts and merge — skips accounts that error
async function fetchFromAllAccounts(path, queryParams) {
  const accounts = adAccounts();
  const srcs = accounts.map((a, i) => spreadSource(getReadTokenSource(), i));
  const settled = await Promise.allSettled(accounts.map((account, idx) => withAltRetry(account, srcs[idx], async src => {
    assertAccountAvailable(account, src);
    // "Please reduce the amount of data" → the page size is too heavy for
    // this account; retry once with small pages (more calls, but succeeds)
    for (const limit of [500, 100]) {
      const all = [];
      try {
        let url = `${FB_API}/${account}/${path}?${new URLSearchParams({ ...queryParams, access_token: tokenFor(src), limit })}`;
        let pages = 0;
        while (url) {
          const res = await fbFetch(url, account, src);
          pages++;
          captureRateLimit(account, res.headers, src);
          const json = await res.json();
          if (json.error) { _stats.errors++; throw fbError(account, json.error); }
          all.push(...scopedRows(account, json.data || [], path));
          url = json.paging?.next || null;
        }
        recordCall(account, path, pages);
        return all;
      } catch (e) {
        if (limit === 500 && /reduce the amount/i.test(e.message)) {
          console.warn(`FB list ${account}: too much data at limit=500, retrying at limit=100`);
          continue;
        }
        throw e;
      }
    }
  })));
  const failedAccounts = [];
  const rows = settled.flatMap((r, i) => {
    if (r.status === 'rejected') {
      const msg = r.reason?.message || 'unknown error';
      const acct = accounts[i];
      console.warn('FB list skipped account:', msg);
      if (!r.reason?.noted) noteAccountError(acct, msg, srcs[i]);
      failedAccounts.push(acct);
      return [];
    }
    return r.value;
  });
  rows.failedAccounts = failedAccounts; // per-fetch signal (never JSON-serialized)
  return rows;
}

// GET /api/facebook/whop-debug — raw view of the Whop beta endpoints
// Keep observed rejections even when later status changes hide them.
let reviewCache;
router.get('/rejections', async (_req, res) => {
  if (!isLaw) return res.sendStatus(404);
  try {
    if (reviewCache && Date.now() < reviewCache.until) return res.json(reviewCache.data);
    const data = await dedupInflight('review-history', async () => {
      const file = path.join(path.dirname(CACHE_FILE), 'meta-rejections.json');
      let history = {};
      try { history = JSON.parse(fs.readFileSync(file,'utf8')); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      const rows = await fetchFromAllAccounts('ads', {
        fields: 'id,name,effective_status,campaign{name},account_id',
        filtering: JSON.stringify([{field:'effective_status',operator:'IN',value:['DISAPPROVED']}]),
      });
      const checked = Date.now();
      for (const row of rows) {
        if (row.effective_status !== 'DISAPPROVED' || !row.id || !row.name) continue;
        history[row.id] = { id:row.id, name:row.name, campaign:row.campaign?.name,
          account:row.account_id, seen:checked };
      }
      fs.mkdirSync(path.dirname(file), {recursive:true});
      fs.writeFileSync(file+'.tmp',JSON.stringify(history));
      fs.renameSync(file+'.tmp',file);
      const failed = rows.failedAccounts || [];
      const result = { checked, failed, ads:Object.values(history) };
      reviewCache = { data:result, until:checked + (failed.length ? 3 : 15)*60000 };
      return result;
    });
    res.json(data);
  } catch (e) {
    console.warn('Meta rejection check failed', e.message);
    res.status(503).json({error:'Meta rejection history unavailable'});
  }
});

router.get('/whop-debug', async (req, res) => {
  res.json(await whopDebug());
});

// GET /api/facebook/campaigns
router.get('/campaigns', async (req, res) => {
  const { date_preset, start, end } = req.query;
  const cacheKey = `campaigns:${date_preset||''}:${start||''}:${end||''}`;
  try {
    const cached = req.query.force ? null : cacheGet(cacheKey);
    if (cached) return sendCachedPayload(res, cached);

    const timeRange = start && end ? { since: start, until: end } : null;

    const payload = await dedupInflight(cacheKey, async () => {
    const stampBefore = errStamp();
    const [campaigns, insights] = await Promise.all([
      fetchFromAllAccounts('campaigns', {
        fields: 'id,name,status,effective_status,objective,created_time,daily_budget,lifetime_budget',
      }),
      fetchInsights('campaign', date_preset, {}, timeRange),
    ]);

    const insightsMap = Object.fromEntries(insights.map(i => [i.campaign_id, i]));

    // Deduplicate campaigns by id (same campaign may appear from multiple accounts)
    const seenCampaigns = new Set();
    const uniqueCampaigns = campaigns.filter(c => { if (seenCampaigns.has(c.id)) return false; seenCampaigns.add(c.id); return true; });

    const merged = uniqueCampaigns.map(c => {
      const ins = insightsMap[c.id] || {};
      const ext = extractResults(ins);
      return {
        id: c.id,
        name: c.name,
        status: c.status,
        effectiveStatus: c.effective_status,
        objective: c.objective,
        createdTime: c.created_time,
        dailyBudget: c.daily_budget,
        lifetimeBudget: c.lifetime_budget,
        ...ins,
        ...ext,
        cost_per_result: computedCpl(ins, ext),
        unique_clicks: ins.unique_inline_link_clicks,
        cost_per_unique_click: computedCpc(ins),
      };
    });

    return cachePartialAware(cacheKey, merged, errStamp() !== stampBefore);
    });
    sendCachedPayload(res, payload);
  } catch (err) {
    const stale = isThrottled(err) ? cacheGetStale(cacheKey) : null;
    if (stale) {
      console.warn(`FB campaigns: rate-limited, serving stale cache (${stale.ageMinutes}m old)`);
      res.set('X-Stale-Minutes', String(stale.ageMinutes));
      return res.json(stale.data);
    }
    console.error('FB campaigns error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/facebook/campaign-insights?campaign_id=xxx
// Returns lifetime (all-time) insights for a single campaign — used to seed default KPIs.
router.get('/campaign-insights', async (req, res) => {
  try {
    const { campaign_id } = req.query;
    if (!campaign_id) return res.status(400).json({ error: 'campaign_id required' });
    const insights = await fetchInsights('campaign', 'maximum', { campaign_id });
    const ins = insights.find(i => i.campaign_id === campaign_id) || {};
    res.json({ ...ins, ...extractResults(ins) });
  } catch (err) {
    console.error('FB campaign-insights error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/facebook/adsets?campaign_id=&metadata_only=true
router.get('/adsets', async (req, res) => {
  const { date_preset, campaign_id, start, end, metadata_only } = req.query;
  const wantMetadataOnly = metadata_only === 'true';
  const includeAdDelivery = wantMetadataOnly && req.query.include_ad_delivery === 'true';
  const cacheKey = wantMetadataOnly
    ? `adsets:meta:v2:${campaign_id||''}${includeAdDelivery ? ':ad-delivery' : ''}`
    : `adsets:${campaign_id||''}:${date_preset||''}:${start||''}:${end||''}`;
  try {
    const cached = req.query.force ? null : cacheGet(cacheKey);
    if (cached) return sendCachedPayload(res, cached);
    const timeRange = start && end ? { since: start, until: end } : null;

    const listParams = { fields: 'id,name,status,effective_status,campaign_id,campaign{name,daily_budget,lifetime_budget},created_time,end_time,daily_budget,lifetime_budget,optimization_goal' };
    if (campaign_id) listParams.filtering = JSON.stringify([{ field: 'campaign.id', operator: 'EQUAL', value: campaign_id }]);

    // Fast path: budget / status data only — no insights fetch, no per-row extractResults.
    // Used by the Spend Sheet Live Daily Budget cards which don't need spend/CPM/etc.
    if (wantMetadataOnly) {
      if (includeAdDelivery) listParams.filtering = deliveryFilter('adsets', campaign_id);
      const payload = await dedupInflight(cacheKey, async function refreshMetadata() {
      const adsets = await fetchFromAllAccounts('adsets', listParams);
      const childAds = includeAdDelivery && adsets.length ? await fetchFromAllAccounts('ads', {
        fields: 'id,adset_id,status,effective_status,campaign{name}', filtering: deliveryFilter('ads', campaign_id),
      }) : [];
      const enabledIds = enabledAdsetIds(childAds);
      const seen = new Set();
      const mapped = adsets.filter(a => { if (seen.has(a.id)) return false; seen.add(a.id); return true; })
        .map(a => ({
          id: a.id,
          name: a.name,
          status: a.status,
          effectiveStatus: a.effective_status,
          endTime: a.end_time || null,
          ...(includeAdDelivery ? { hasEnabledAds: enabledIds.has(a.id) } : {}),
          campaignId: a.campaign_id,
          campaignName: a.campaign?.name || '',
          createdTime: a.created_time,
          dailyBudget: a.daily_budget,
          lifetimeBudget: a.lifetime_budget,
          campaignDailyBudget: a.campaign?.daily_budget,
          campaignLifetimeBudget: a.campaign?.lifetime_budget,
          optimizationGoal: a.optimization_goal,
        }));
      // Whop campaigns' real budgets (beta ad_campaigns/ad_groups endpoints)
      mapped.push(...await whopLiveBudgetAdsets());
      const failed = [...new Set([...(adsets.failedAccounts || []), ...(childAds.failedAccounts || [])])];
      if (failed.length) {
        mapped.failedAccounts = failed;
        if (includeAdDelivery) scheduleRewarm(cacheKey, refreshMetadata);
      }
      return cachePartialAware(cacheKey, mapped, failed.length > 0);
      });
      return sendCachedPayload(res, payload);
    }

    const payload = await dedupInflight(cacheKey, async () => {
    const stampBefore = errStamp();
    const [adsets, insights] = await Promise.all([
      fetchFromAllAccounts('adsets', listParams),
      fetchInsights('adset', date_preset, campaign_id ? { campaign_id } : {}, timeRange),
    ]);

    const insightsMap = Object.fromEntries(insights.map(i => [i.adset_id, i]));

    // Deduplicate adsets by id
    const seenAdsets = new Set();
    const uniqueAdsets = adsets.filter(a => { if (seenAdsets.has(a.id)) return false; seenAdsets.add(a.id); return true; });

    const merged = uniqueAdsets.map(a => {
      const ins = insightsMap[a.id] || {};
      const ext = extractResults(ins);
      return {
        id: a.id,
        name: a.name,
        status: a.status,
        campaignId: a.campaign_id,
        campaignName: a.campaign?.name || '',
        createdTime: a.created_time,
        dailyBudget: a.daily_budget,
        lifetimeBudget: a.lifetime_budget,
        campaignDailyBudget: a.campaign?.daily_budget,
        campaignLifetimeBudget: a.campaign?.lifetime_budget,
        optimizationGoal: a.optimization_goal,
        effectiveStatus: a.effective_status,
        ...ins,
        ...ext,
        cost_per_result: computedCpl(ins, ext),
        unique_clicks: ins.unique_inline_link_clicks,
        cost_per_unique_click: computedCpc(ins),
      };
    });

    // Ranges ended 7+ days ago are past FB's attribution window — cache 24h
    const attribSafe = isoDateOffset(new Date().toISOString().slice(0, 10), -7);
    const ttl = end && end <= attribSafe ? 24 * 60 * 60 * 1000 : undefined;
    return cachePartialAware(cacheKey, merged, errStamp() !== stampBefore, ttl);
    });
    sendCachedPayload(res, payload);
  } catch (err) {
    const stale = isThrottled(err) ? cacheGetStale(cacheKey) : null;
    if (stale) {
      console.warn(`FB adsets: rate-limited, serving stale cache (${stale.ageMinutes}m old)`);
      res.set('X-Stale-Minutes', String(stale.ageMinutes));
      return res.json(stale.data);
    }
    console.error('FB adsets error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/facebook/ads?adset_id=&date_preset=&start=YYYY-MM-DD&end=YYYY-MM-DD
router.get('/ads', async (req, res) => {
  const { date_preset, adset_id, start, end } = req.query;
  const wantMetadataOnly = req.query.metadata_only === 'true';
  const cacheKey = wantMetadataOnly
    ? 'ads:metadata'
    : `ads:${date_preset}:${adset_id||''}:${start||''}:${end||''}`;
  try {
    const cached = (!wantMetadataOnly && req.query.force) ? null : cacheGet(cacheKey);
    if (cached) return sendCachedPayload(res, cached);

    // Fast path: metadata only (no insights)
    if (wantMetadataOnly) {
      const payload = await dedupInflight(cacheKey, async () => {
      const stampBefore = errStamp();
      const listParams = { fields: 'id,name,status,effective_status,adset_id,adset{name,status,effective_status},campaign_id,campaign{name},creative{id,name,thumbnail_url},created_time,updated_time,daily_budget,lifetime_budget' };
      const ads = await fetchFromAllAccounts('ads', listParams);
      const mapped = ads.map(a => ({
        id: a.id, name: a.name, status: a.status, effectiveStatus: a.effective_status,
        adsetId: a.adset_id, adsetName: a.adset?.name || '',
        adsetStatus: a.adset?.effective_status || a.adset?.status || '',
        campaignId: a.campaign_id, campaignName: a.campaign?.name || '',
        creative: a.creative, createdTime: a.created_time, updatedTime: a.updated_time,
        daily_budget: a.daily_budget, lifetime_budget: a.lifetime_budget,
      }));
      return cachePartialAware(cacheKey, mapped, errStamp() !== stampBefore);
      });
      return sendCachedPayload(res, payload);
    }

    const timeRange = start && end ? { since: start, until: end } : null;
    const listParams = { fields: 'id,name,status,effective_status,adset_id,adset{name,status,effective_status},campaign_id,campaign{name},creative{id,name,thumbnail_url},created_time,updated_time' };
    if (adset_id) listParams.filtering = JSON.stringify([{ field: 'adset.id', operator: 'EQUAL', value: adset_id }]);

    const buildAdsPayload = async (force) => {
    // The ads LIST (~16 pages, the heaviest part of this route) is identical
    // regardless of the insights date range, but it used to ride every cache
    // key — the lead-cutoff fetch has end=today in its key, so the full list
    // was re-downloaded twice a day. Cache the list on its own 12h key so
    // range changes only refetch insights (~half the burst). Force bypasses.
    // Partial detection is per-fetch (each fetcher reports which accounts IT
    // dropped) — the old global errStamp() marked a complete list "partial"
    // whenever the parallel insights fetch tripped, short-caching the list and
    // re-downloading all 16 pages every load. That loop kept bursts big.
    const listCacheKey = `adslist:${adset_id || 'all'}`;
    const fetchAdsList = async () => {
      const cachedList = force ? null : cacheGet(listCacheKey);
      if (cachedList) return cachedList;
      return dedupInflight(listCacheKey, async () => {
        const list = await fetchFromAllAccounts('ads', listParams);
        return cachePartialAware(listCacheKey, list, (list.failedAccounts || []).length > 0, 12 * 60 * 60 * 1000);
      });
    };

    const [ads, insights] = await Promise.all([
      fetchAdsList(),
      fetchInsights('ad', date_preset, adset_id ? { adset_id } : {}, timeRange),
    ]);
    const accountFailedDuringFetch =
      (ads.failedAccounts || []).length > 0 || (insights.failedAccounts || []).length > 0;
    // Rate-limited mid-fetch → auto-refetch once cooldowns clear so the cache
    // heals itself instead of waiting for the user to reload
    if (accountFailedDuringFetch) scheduleRewarm(cacheKey, () => buildAdsPayload(false));

    const insightsMap = Object.fromEntries(insights.map(i => [i.ad_id, i]));

    // Deduplicate ads by id
    const seenAds = new Set();
    const uniqueAds = ads.filter(a => { if (seenAds.has(a.id)) return false; seenAds.add(a.id); return true; });

    const merged = uniqueAds.map(a => {
      const ins = insightsMap[a.id] || {};
      const ext = extractResults(ins);
      return {
        id: a.id,
        name: a.name,
        status: a.status,
        effectiveStatus: a.effective_status,
        adsetId: a.adset_id,
        adsetName: a.adset?.name || '',
        adsetStatus: a.adset?.effective_status || a.adset?.status || '',
        campaignId: a.campaign_id,
        campaignName: a.campaign?.name || '',
        creative: a.creative,
        createdTime: a.created_time,
        updatedTime: a.updated_time,
        ...ins,
        ...ext,
        cost_per_result: computedCpl(ins, ext),
        unique_clicks: ins.unique_inline_link_clicks,
        cost_per_unique_click: computedCpc(ins),
      };
    });

    merged.failedAccounts = [...new Set([...(ads.failedAccounts || []), ...(insights.failedAccounts || [])])];

    // Insights that came back with spend but zero results anywhere look
    // rate-limited — don't cache that, and prefer a stale full payload.
    const hasSpend   = merged.some(a => parseFloat(a.spend)   > 0);
    const hasResults = merged.some(a => (a.results || 0)       > 0);
    if (hasSpend && !hasResults) {
      scheduleRewarm(cacheKey, () => buildAdsPayload(false));
      const stale = cacheGetStale(cacheKey);
      if (stale && Array.isArray(stale.data)) {
        console.warn(`FB ads: insights look throttled, serving stale cache (${stale.ageMinutes}m old)`);
        const fallback = [...stale.data];
        fallback.staleAgeMinutes = stale.ageMinutes;
        return fallback;
      }
      return merged;
    }
    // Lifetime totals barely move hour-to-hour and this is the heaviest FB
    // query — hold it 24h; the bot's "refresh" command rewarms it on demand
    const ttl = date_preset === 'maximum' && !adset_id && !start ? 24 * 60 * 60 * 1000 : undefined;
    return cachePartialAware(cacheKey, merged, accountFailedDuringFetch, ttl);
    };
    const payload = await dedupInflight(cacheKey, () => buildAdsPayload(req.query.force));

    sendCachedPayload(res, payload);
  } catch (err) {
    const stale = isThrottled(err) ? cacheGetStale(cacheKey) : null;
    if (stale) {
      console.warn(`FB ads: rate-limited, serving stale cache (${stale.ageMinutes}m old)`);
      res.set('X-Stale-Minutes', String(stale.ageMinutes));
      return res.json(stale.data);
    }
    console.error('FB ads error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Shared daily-insights fetcher (used by /daily endpoint + prefetch) ───────
// Pulls cost_per_result + actions so every daily row gets a per-day `results` count via
// extractResults (matches Ads Manager — spend÷CPR first, raw event count as fallback).
async function fetchDailyInsights({ level, datePreset, start, end, date, adIdList, adsetIdList, full, bot = false, spendOnly = false }) {
  const fields = spendOnly ? 'ad_id,date_start,spend' : level === 'ad'
    ? `ad_id,ad_name,campaign_name,spend,impressions,unique_inline_link_clicks,cpm,date_start,date_stop,cost_per_result,actions`
    : level === 'adset'
    ? `adset_id,adset_name,campaign_name,spend,impressions,unique_inline_link_clicks,cpm,date_start,date_stop,cost_per_result,actions`
    : `campaign_id,campaign_name,spend,impressions,cpm,date_start,date_stop,cost_per_result,actions`;

  const accounts = adAccounts();
  const all = [];
  const failedAccounts = [];
  const dailySources = accounts.map((a, i) => spreadSource(bot ? 'bot' : getReadTokenSource(), i));
  const settled = await Promise.allSettled(accounts.map((account, idx) => withAltRetry(account, dailySources[idx], async dailySource => {
    assertAccountAvailable(account, dailySource);
    const params = new URLSearchParams({ level, fields: spendOnly && isMixed(account) ? fields + ',campaign_name' : fields, time_increment: 1, access_token: tokenFor(dailySource), limit: FB_INSIGHTS_PAGE_SIZE });
    if (start && end)   params.set('time_range', JSON.stringify({ since: start, until: end }));
    else if (date)      params.set('time_range', JSON.stringify({ since: date, until: date }));
    else                params.set('date_preset', datePreset || 'last_30d');
    if (adIdList?.length)    params.set('filtering', JSON.stringify([{ field: 'ad.id',    operator: 'IN', value: adIdList }]));
    else if (adsetIdList?.length) params.set('filtering', JSON.stringify([{ field: 'adset.id', operator: 'IN', value: adsetIdList }]));

    // Retry the whole account on failure — a transient error must not silently
    // drop an entire account from the result (kill decisions depend on it)
    for (let attempt = 1; attempt <= 3; attempt++) {
      const rows = [];
      try {
        let url = `${FB_API}/${account}/insights?${params}`;
        let pages = 0;
        while (url) {
          const r = await fbFetch(url, account, dailySource);
          pages++;
          captureRateLimit(account, r.headers, dailySource);
          const json = await r.json();
          if (json.error) { _stats.errors++; throw fbError(account, json.error); }
          rows.push(...scopedRows(account, json.data || []).map(x => ({ ...x, account })));
          url = json.paging?.next || null;
        }
        recordCall(account, `daily/${level}`, pages);
        all.push(...rows);
        return;
      } catch (e) {
        // Never retry a rate limit — it burns quota and extends the throttle
        if (attempt === 3 || isRateLimitError(e)) throw e;
        console.warn(`FB daily ${account} attempt ${attempt} failed, retrying:`, e.message);
        await new Promise(res => setTimeout(res, attempt * 15_000));
      }
    }
  })));
  settled.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.warn('FB daily skipped account:', r.reason?.message);
      if (!r.reason?.noted) noteAccountError(accounts[i], r.reason?.message || 'unknown error', dailySources[i]);
      failedAccounts.push(accounts[i]);
    }
  });

  const idKey = level === 'ad' ? 'ad_id' : level === 'adset' ? 'adset_id' : 'campaign_id';
  const deduped = [...new Map(all.map(r => [`${r[idKey]}:${r.date_start}`, r])).values()];
  const enriched = spendOnly ? deduped.map(({ad_id,date_start,spend})=>({ad_id,date_start,spend})) : deduped.map(r => ({ ...r, ...extractResults(r) }));
  const isSpendTracker = level === 'campaign' && start && end && !adIdList && !adsetIdList;
  const result = (full || isSpendTracker) ? enriched : enriched.filter(r => !BLACKLIST_DATES.has(r.date_start));
  result.failedAccounts = failedAccounts;
  return result;
}

// GET /api/facebook/daily?date_preset=&level=campaign&ad_ids=id1,id2&date=YYYY-MM-DD
router.get('/daily', async (req, res) => {
  const { date_preset, ad_ids, adset_ids, date, start, end } = req.query;
  const adIdList    = ad_ids    ? ad_ids.split(',').filter(Boolean)    : null;
  const adsetIdList = adset_ids ? adset_ids.split(',').filter(Boolean) : null;
  const level = (adIdList?.length || date) ? 'ad'
              : adsetIdList?.length         ? 'adset'
              : (req.query.level || 'campaign');
  const full = req.query.full === 'true';
  const spendOnly = level === 'ad' && req.query.spendOnly === 'true';
  const cacheKey = (spendOnly ? 'spend-only:' : '') + `daily:${level}:${date_preset||''}:${ad_ids||''}:${adset_ids||''}:${date||''}:${start||''}:${end||''}:${full}`;
  try {
    const cached = cacheGet(cacheKey);
    if (cached) return sendCachedPayload(res, cached);

    const buildDailyPayload = async () => {
      const result = await fetchDailyInsights({ level, datePreset: date_preset, start, end, date, adIdList, adsetIdList, full, spendOnly });
      const failed = result.failedAccounts || [];
      if (failed.length && failed.length >= adAccounts().length) {
        throw new Error(`all ad accounts are rate-limit cooling — daily fetch skipped (${failed.length} accounts)`);
      }
      // Spend Sheet path (full campaign-level range) also counts Whop-run
      // campaigns — spend lives in Whop's agency account, invisible to FB tokens
      if (full && level === 'campaign' && start && end) {
        result.push(...await whopDailyCampaignRows(start, end));
      }
      if (failed.length) scheduleRewarm(cacheKey, buildDailyPayload);
      // Ranges that end before the current month are immutable — cache for 24h
      const curMonthStart = new Date().toISOString().slice(0, 8) + '01';
      const ttl = end && end < curMonthStart ? 24 * 60 * 60 * 1000 : undefined;
      return cachePartialAware(cacheKey, result, failed.length > 0, ttl);
    };
    const payload = await dedupInflight(cacheKey, buildDailyPayload);
    sendCachedPayload(res, payload);
  } catch (err) {
    const stale = isThrottled(err) ? cacheGetStale(cacheKey) : null;
    if (stale) {
      console.warn(`FB daily: rate-limited, serving stale cache (${stale.ageMinutes}m old)`);
      res.set('X-Stale-Minutes', String(stale.ageMinutes));
      return res.json(stale.data);
    }
    console.error('FB daily error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/facebook/ad/:id/preview — opens an HTML page with the FB ad preview iframe
router.get('/ad/:id/preview', async (req, res) => {
  try {
    const { id } = req.params;
    const r = await fetch(
      `${FB_API}/${id}/previews?ad_format=MOBILE_FEED_STANDARD&access_token=${token()}`
    );
    const json = await r.json();
    if (json.error) throw new Error(json.error.message);
    const iframeBody = json.data?.[0]?.body;
    if (!iframeBody) throw new Error('No preview available for this ad');
    res.send(`<!DOCTYPE html><html><head><title>Ad Preview</title>
<style>body{margin:0;display:flex;justify-content:center;align-items:flex-start;padding:32px;background:#f0f2f5;min-height:100vh;box-sizing:border-box;}
</style></head><body>${iframeBody}</body></html>`);
  } catch (err) {
    res.status(500).send(`<h3 style="font-family:sans-serif;color:#dc2626;padding:32px">Preview unavailable: ${err.message}</h3>`);
  }
});

// Metadata-only inventory plus campaign CPL for the last 30 complete days.
// Local filenames/media never enter this endpoint.
router.get('/creative-evidence', async (_req, res) => {
  try {
    if (!adAccounts().length) return res.status(503).json({ error: 'No Facebook accounts configured' });
    const today = new Date().toISOString().slice(0, 10);
    const since = isoDateOffset(today, -30), until = isoDateOffset(today, -1);
    const inventoryKey = 'creative-inventory:v1';
    const campaignKey = `creative-campaigns:${since}:${until}`;
    const [inventory, campaigns, history] = await Promise.all([
      dedupInflight(inventoryKey, async () => {
        const cached = cacheGet(inventoryKey);
        if (cached) return cached;
        const ads = await fetchFromAllAccounts('ads', { fields: 'id,name,status,created_time,updated_time,campaign{id,name}' });
        const failed = ads.failedAccounts || [];
        const previous = cacheGetStale(inventoryKey)?.data;
        const seen = new Map((previous?.ads || []).map(a => [JSON.stringify([a.id, a.name]), a]));
        for (const a of ads) seen.set(JSON.stringify([a.id, a.name]), { id: a.id, name: a.name, campaignName: a.campaign?.name || '' });
        const result = { ads: [...seen.values()], complete: failed.length === 0, failedAccounts: failed, checkedAt: new Date().toISOString() };
        cacheSet(inventoryKey, result, failed.length ? 10 * 60_000 : 12 * 60 * 60_000);
        return result;
      }),
      dedupInflight(campaignKey, async () => {
        const cached = cacheGet(campaignKey);
        if (cached) return cached;
        const rows = await fetchInsightsRaw('campaign', null, {}, { since, until });
        const failed = rows.failedAccounts || [];
        const result = { complete: failed.length === 0, failedAccounts: failed, rows: rows.map(r => ({
          id: r.campaign_id, name: r.campaign_name, spend: Number(r.spend) || 0, results: extractResults(r).results,
        })) };
        cacheSet(campaignKey, result, failed.length ? 10 * 60_000 : CACHE_TTL);
        return result;
      }),
      dedupInflight('creative-history:v1', async () => {
        const cached = cacheGet('creative-history:v1');
        if (cached) return cached;
        const rows = await fetchInsightsRaw('ad', 'maximum');
        const failed = rows.failedAccounts || [];
        const seen = new Map((cacheGetStale('creative-history:v1')?.data?.ads || []).map(a => [JSON.stringify([a.id, a.name]), a]));
        for (const row of rows) if (row.ad_name) seen.set(JSON.stringify([row.ad_id, row.ad_name]), { id: row.ad_id, name: row.ad_name });
        const result = { ads: [...seen.values()], complete: failed.length === 0, failedAccounts: failed };
        cacheSet('creative-history:v1', result, failed.length ? 10 * 60_000 : 24 * 60 * 60_000);
        return result;
      }),
    ]);
    res.json({ inventory: {
      ...inventory, ads: [...inventory.ads, ...history.ads],
      complete: inventory.complete && history.complete,
      historyComplete: history.complete,
      failedAccounts: [...inventory.failedAccounts, ...history.failedAccounts],
    }, campaigns, since, until });
  } catch (error) { res.status(503).json({ error: error.message }); }
});

// GET /api/facebook/campaign-spend?since=YYYY-MM-DD&until=YYYY-MM-DD
// Returns total spend per campaign for a custom date range (for pacing calculations)
router.get('/campaign-spend', async (req, res) => {
  const { since, until } = req.query;
  const cacheKey = `campaign-spend:${since}:${until}`;
  try {
    if (!since || !until) return res.status(400).json({ error: 'since and until required' });
    const cached = req.query.force ? null : cacheGet(cacheKey);
    if (cached) return sendCachedPayload(res, cached);

    const buildSpendPayload = async () => {
      // Spend tracker always gets full accurate data — blacklist bypass intentional
      const insights = await fetchInsights('campaign', null, {}, { since, until }, true);
      const failed = insights.failedAccounts || [];
      // Every FB account skipped → the payload would be just the Whop row and
      // pacing would silently blank out. Throw (throttle-flavored) so the
      // route serves stale or returns an HONEST error the UI can show.
      if (failed.length && failed.length >= adAccounts().length) {
        throw new Error(`all ad accounts are rate-limit cooling — spend fetch skipped (${failed.length} accounts)`);
      }
      const result = insights.map(i => ({
        campaign_id: i.campaign_id,
        campaign_name: i.campaign_name,
        spend: parseFloat(i.spend) || 0,
      }));
      result.push(...await whopCampaignSpend(since, until));
      if (failed.length) scheduleRewarm(cacheKey, buildSpendPayload);
      return cachePartialAware(cacheKey, result, failed.length > 0);
    };
    const payload = await dedupInflight(cacheKey, buildSpendPayload);
    sendCachedPayload(res, payload);
  } catch (err) {
    const stale = isThrottled(err) ? cacheGetStale(cacheKey) : null;
    if (stale) {
      console.warn(`FB campaign-spend: rate-limited, serving stale cache (${stale.ageMinutes}m old)`);
      res.set('X-Stale-Minutes', String(stale.ageMinutes));
      return res.json(stale.data);
    }
    console.error('FB campaign-spend error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Manual pre-fetch ─────────────────────────────────────────────────────────
// Warms the cache entries the client actually consumes. No automatic schedule —
// runs only via POST /api/facebook/prefetch; all other data loads on demand
// through the 2h response cache.
const _prefetch = { running: false, lastRun: null, lastSuccess: null, lastError: null, durationMs: null };

const PREFETCH_MIN_INTERVAL_MS = 20 * 60 * 1000; // don't re-run within 20 min of last success
let _prevMonthWarmedFor = null; // 'YYYY-MM' whose previous-month daily data is already cached

async function runPrefetch(force = false) {
  if (_prefetch.running) { console.log('[prefetch] already running, skipping'); return; }
  if (!force && _prefetch.lastSuccess && (Date.now() - _prefetch.lastSuccess) < PREFETCH_MIN_INTERVAL_MS) {
    console.log('[prefetch] skipping — last success was recent');
    return;
  }
  _prefetch.running = true;
  _prefetch.lastRun = Date.now();
  const t0 = Date.now();
  console.log('[prefetch] starting…');

  try {
    const today = new Date().toISOString().slice(0, 10);
    const now   = new Date();
    const curY  = now.getFullYear();
    const curM  = now.getMonth() + 1;
    const curMonthStart = `${curY}-${String(curM).padStart(2,'0')}-01`;
    const curMonthEnd   = `${curY}-${String(curM).padStart(2,'0')}-${String(new Date(curY, curM, 0).getDate()).padStart(2,'0')}`;
    const prevDate = new Date(curY, curM - 2, 1);
    const prevY = prevDate.getFullYear(), prevM = prevDate.getMonth() + 1;
    const prevMonthStart = `${prevY}-${String(prevM).padStart(2,'0')}-01`;
    const prevMonthEnd   = `${prevY}-${String(prevM).padStart(2,'0')}-${String(new Date(prevY, prevM, 0).getDate()).padStart(2,'0')}`;

    // ── 1. Entity lists (ads for the tracking grid, adsets for SpendSheet) ──
    const [adsetList, adList] = await Promise.all([
      fetchFromAllAccounts('adsets', {
        fields: 'id,name,status,effective_status,campaign_id,campaign{name,daily_budget,lifetime_budget},created_time,end_time,daily_budget,lifetime_budget,optimization_goal',
      }),
      fetchFromAllAccounts('ads', {
        fields: 'id,name,status,effective_status,adset_id,adset{name,status,effective_status},campaign_id,campaign{name},creative{id,name,thumbnail_url},created_time,updated_time,daily_budget,lifetime_budget',
      }),
    ]);

    // Deduplicate entity lists
    const dedup = (list, key = 'id') => [...new Map(list.map(x => [x[key], x])).values()];
    const adsets = dedup(adsetList);
    const ads    = dedup(adList);

    // Cache ad metadata immediately (no insights needed)
    {
      const mapped = ads.map(a => ({
        id: a.id, name: a.name, status: a.status, effectiveStatus: a.effective_status,
        adsetId: a.adset_id, adsetName: a.adset?.name || '',
        adsetStatus: a.adset?.effective_status || a.adset?.status || '',
        campaignId: a.campaign_id, campaignName: a.campaign?.name || '',
        creative: a.creative, createdTime: a.created_time, updatedTime: a.updated_time,
        daily_budget: a.daily_budget, lifetime_budget: a.lifetime_budget,
      }));
      cacheSet('ads:metadata', mapped);
    }

    // Adset metadata for the SpendSheet Live Daily Budget cards (metadata_only path)
    {
      const mapped = adsets.map(a => ({
        id: a.id,
        name: a.name,
        status: a.status,
        effectiveStatus: a.effective_status,
        campaignId: a.campaign_id,
        campaignName: a.campaign?.name || '',
        createdTime: a.created_time,
        dailyBudget: a.daily_budget,
        lifetimeBudget: a.lifetime_budget,
        campaignDailyBudget: a.campaign?.daily_budget,
        campaignLifetimeBudget: a.campaign?.lifetime_budget,
        optimizationGoal: a.optimization_goal,
      }));
      cacheSet('adsets:meta:', mapped);
    }

    // ── 2. Ad-level lifetime insights (AdsTracking grid) ─────────────────────
    {
      const errStampBefore = JSON.stringify(Object.values(_stats.accountErrors).map(e => e?.ts));
      const adInsights = await fetchInsights('ad', 'maximum', {}, null);
      const partial = JSON.stringify(Object.values(_stats.accountErrors).map(e => e?.ts)) !== errStampBefore;
      const adMap = Object.fromEntries(adInsights.map(i => [i.ad_id, i]));
      const adMerged = ads.map(a => {
        const ins = adMap[a.id] || {};
        const ext = extractResults(ins);
        return {
          id: a.id, name: a.name, status: a.status, effectiveStatus: a.effective_status,
          adsetId: a.adset_id, adsetName: a.adset?.name || '',
          adsetStatus: a.adset?.effective_status || a.adset?.status || '',
          campaignId: a.campaign_id, campaignName: a.campaign?.name || '',
          creative: a.creative, createdTime: a.created_time, updatedTime: a.updated_time,
          ...ins, ...ext,
          cost_per_result: computedCpl(ins, ext),
          unique_clicks: ins.unique_inline_link_clicks,
          cost_per_unique_click: computedCpc(ins),
        };
      });
      // A partial payload (an account failed mid-fetch) must not overwrite a
      // possibly-complete cached copy
      if (!partial) cacheSet(`ads:maximum:::`, adMerged, 24 * 60 * 60 * 1000);
      else console.warn('[prefetch] ads:maximum NOT cached — an account failed during fetch');
    }

    // ── 3. Daily campaign data for SpendSheet ────────────────────────────────
    const curDaily  = await fetchDailyInsights({ level: 'campaign', start: curMonthStart,  end: curMonthEnd,  full: true });
    cacheSet(`daily:campaign:::::${curMonthStart}:${curMonthEnd}:true`, curDaily);

    // Previous month is over — its data never changes, so fetch it once per
    // month per server process and keep it for a week
    if (_prevMonthWarmedFor !== curMonthStart) {
      const prevDaily = await fetchDailyInsights({ level: 'campaign', start: prevMonthStart, end: prevMonthEnd, full: true });
      cacheSet(`daily:campaign:::::${prevMonthStart}:${prevMonthEnd}:true`, prevDaily, 7 * 24 * 60 * 60 * 1000);
      _prevMonthWarmedFor = curMonthStart;
    }

    // ── 4. Campaign-level spend for current month (pacing) ───────────────────
    const spendInsights = await fetchInsights('campaign', null, {}, { since: curMonthStart, until: today }, true);
    const spendResult = spendInsights.map(i => ({
      campaign_id: i.campaign_id,
      campaign_name: i.campaign_name,
      spend: parseFloat(i.spend) || 0,
    }));
    cacheSet(`campaign-spend:${curMonthStart}:${today}`, spendResult);

    _prefetch.lastSuccess = Date.now();
    _prefetch.lastError   = null;
    _prefetch.durationMs  = Date.now() - t0;
    console.log(`[prefetch] complete in ${(_prefetch.durationMs / 1000).toFixed(1)}s`);
  } catch (err) {
    _prefetch.lastError = err.message;
    console.error('[prefetch] failed:', err.message);
  } finally {
    _prefetch.running = false;
  }
}

// POST /api/facebook/prefetch — trigger a manual prefetch immediately
router.post('/prefetch', async (req, res) => {
  if (_prefetch.running) return res.json({ ok: false, message: 'already running' });
  runPrefetch(); // fire-and-forget
  res.json({ ok: true, message: 'prefetch started' });
});

// GET /api/facebook/structure
// Fetches ONLY ad structure (no insights) from all accounts sequentially.
// Retries rate-limited accounts up to 2 more times with increasing delays.
// Returns { ads, accountStatus } — ads have no spend/results fields.
// Costs 1 API call per page per account (typically 1 page = 1 call per account).
router.get('/structure', async (req, res) => {
  const accounts = adAccounts();
  const accountStatus = {};
  const allAds = [];

  const FIELDS = 'id,name,status,effective_status,adset_id,adset{name,status,effective_status},campaign_id,campaign{name},created_time,updated_time';

  for (const [acctIdx, account] of accounts.entries()) {
    const src = spreadSource(getReadTokenSource(), acctIdx);
    let succeeded = false;
    for (let attempt = 1; attempt <= 3 && !succeeded; attempt++) {
      try {
        assertAccountAvailable(account, src);
        const ads = [];
        let url = `${FB_API}/${account}/ads?${new URLSearchParams({
          fields: FIELDS, limit: 500, access_token: tokenFor(src),
        })}`;
        while (url) {
          const r = await fbFetch(url, account, src);
          captureRateLimit(account, r.headers, src);
          const json = await r.json();
          if (json.error) throw new Error(json.error.message);
          ads.push(...scopedRows(account, json.data || []));
          url = json.paging?.next || null;
        }
        allAds.push(...ads);
        accountStatus[account] = 'ok';
        succeeded = true;
      } catch (err) {
        const isLimit = /rate.?limit|Application request limit|reduce the amount|too many calls/i.test(err.message);
        // Rate limits are never retried — waiting 15-30s doesn't drain the
        // bucket, it just doubles the burn
        if (isLimit) {
          noteAccountError(account, err.message, src);
          console.warn(`[structure] ${account} rate limited — skipping`);
          accountStatus[account] = 'rate_limited';
          break;
        }
        console.warn(`[structure] ${account} failed: ${err.message}`);
        accountStatus[account] = `error: ${err.message.slice(0, 80)}`;
      }
    }
    if (!accountStatus[account]) accountStatus[account] = 'error: unknown';
  }

  // Deduplicate by id
  const seen = new Set();
  const mapped = allAds
    .filter(a => { if (seen.has(a.id)) return false; seen.add(a.id); return true; })
    .map(a => ({
      id: a.id, name: a.name, status: a.status, effectiveStatus: a.effective_status,
      adsetId: a.adset_id, adsetName: a.adset?.name || '',
      adsetStatus: a.adset?.effective_status || a.adset?.status || '',
      campaignId: a.campaign_id, campaignName: a.campaign?.name || '',
      createdTime: a.created_time, updatedTime: a.updated_time,
    }));

  res.json({ ads: mapped, accountStatus });
});

// GET /api/facebook/stats — API usage metrics for this server session
router.get('/stats', async (req, res) => {
  const apps = await tokenAppInfo().catch(() => null);
  const cacheSize = _cache.size;
  const cacheKeys = [..._cache.entries()].map(([key, v]) => ({
    key,
    age: Math.round((Date.now() - v.ts) / 1000),
    expiresIn: Math.round(((v.ttl ?? CACHE_TTL) - (Date.now() - v.ts)) / 1000),
  }));
  res.json({
    configuredAccounts: adAccounts(),
    tokenApps: apps,
    readTokenSource: getReadTokenSource(),
    effectiveReadSource: pickSource(getReadTokenSource()),
    lastTrip: _stats.lastTrip || null,
    appUsage: _stats.appUsage,
    sessionStart: _stats.sessionStart,
    uptimeSeconds: Math.round((Date.now() - _stats.sessionStart) / 1000),
    callCount: _stats.callCount,
    cacheHits: _stats.cacheHits,
    errors: _stats.errors,
    accountErrors: _stats.accountErrors || {},
    rateLimits: _stats.rateLimits,
    queueDepth: _fbQueue.length,
    queueRunning: _fbRunning,
    callGapMs: FB_CALL_GAP_MS,
    insightsPageSize: FB_INSIGHTS_PAGE_SIZE,
    cacheSize,
    cacheKeys,
    recentCalls: _stats.recentCalls,
    prefetch: {
      running:     _prefetch.running,
      lastRun:     _prefetch.lastRun,
      lastSuccess: _prefetch.lastSuccess,
      lastError:   _prefetch.lastError,
      durationMs:  _prefetch.durationMs,
    },
  });
});

// ─── Debug: deep dive for a single state's campaigns ─────────────────────────
// GET /api/facebook/debug/state-deep?state=TX&preset=last_30d
// Returns enriched insights at campaign/adset/ad level for one state, with kill flags.
router.get('/debug/state-deep', async (req, res) => {
  try {
    const state = (req.query.state || 'TX').toUpperCase();
    const preset = req.query.preset || 'last_30d';

    const enrichedFields = [
      'spend','impressions','reach','frequency',
      'clicks','inline_link_clicks','unique_inline_link_clicks','outbound_clicks',
      'ctr','unique_ctr','cpm','cpp','cost_per_unique_inline_link_click','cost_per_result',
      'quality_ranking','engagement_rate_ranking','conversion_rate_ranking',
      'video_play_actions','video_thruplay_watched_actions',
      'video_p25_watched_actions','video_p50_watched_actions','video_p75_watched_actions','video_p100_watched_actions',
      'video_avg_time_watched_actions','actions',
    ].join(',');

    // Find campaigns whose name ends with a token === state
    const allCampaigns = await fetchFromAllAccounts('campaigns', {
      fields: 'id,name,status,effective_status,objective,daily_budget,lifetime_budget,created_time',
    });
    const stateCampaigns = allCampaigns.filter(c => {
      const tokens = (c.name || '').trim().split(/[-–—\s_/|]+/);
      for (let i = tokens.length - 1; i >= 0; i--) {
        if (tokens[i].toUpperCase() === state) return true;
      }
      return false;
    });
    const idSet = new Set(stateCampaigns.map(c => c.id));

    // Pull enriched insights at all 3 levels
    const accounts = adAccounts();
    async function fetchLevel(level) {
      const out = [];
      const idFields = level === 'campaign'
        ? 'campaign_id,campaign_name'
        : level === 'adset'
        ? 'adset_id,adset_name,campaign_id,campaign_name'
        : 'ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name';
      for (const account of accounts) {
        const levelSource = pickSource(getReadTokenSource());
        const params = new URLSearchParams({
          level,
          fields: `${idFields},${enrichedFields}`,
          date_preset: preset,
          access_token: tokenFor(levelSource),
          limit: FB_INSIGHTS_PAGE_SIZE,
        });
        let url = `${FB_API}/${account}/insights?${params}`;
        while (url) {
          const r = await fbFetch(url, account, levelSource);
          captureRateLimit(account, r.headers, levelSource);
          const j = await r.json();
          if (j.error) throw new Error(`[${account}] ${j.error.message}`);
          out.push(...scopedRows(account, j.data || []));
          url = j.paging?.next || null;
        }
      }
      return out.filter(r => idSet.has(r.campaign_id));
    }

    const [campaignInsights, adsetInsights, adInsights] = await Promise.all([
      fetchLevel('campaign'),
      fetchLevel('adset'),
      fetchLevel('ad'),
    ]);

    const BELOW = v => typeof v === 'string' && v.startsWith('BELOW_AVERAGE');
    function flagsFor(ins) {
      const flags = [];
      const spend = parseFloat(ins.spend) || 0;
      const freq  = parseFloat(ins.frequency) || 0;
      const ctr   = parseFloat(ins.ctr) || 0;
      const uctr  = parseFloat(ins.unique_ctr) || 0;
      if (freq > 3)                              flags.push('HIGH_FREQ');
      if (spend > 50 && ctr  < 1.0)              flags.push('LOW_CTR');
      if (spend > 50 && uctr < 0.8)              flags.push('LOW_UNIQUE_CTR');
      if (BELOW(ins.quality_ranking))            flags.push('LOW_QUALITY');
      if (BELOW(ins.engagement_rate_ranking))    flags.push('LOW_ENGAGEMENT');
      if (BELOW(ins.conversion_rate_ranking))    flags.push('LOW_CONVERSION');
      const tp = ins.video_thruplay_watched_actions?.[0]?.value;
      const pl = ins.video_play_actions?.[0]?.value;
      if (tp && pl && parseInt(pl) > 0) {
        const thruRate = parseInt(tp) / parseInt(pl);
        if (thruRate < 0.15 && spend > 50) flags.push('LOW_THRUPLAY');
      }
      return flags;
    }

    res.json({
      state,
      preset,
      campaigns: stateCampaigns,
      counts: { campaigns: campaignInsights.length, adsets: adsetInsights.length, ads: adInsights.length },
      campaignInsights: campaignInsights.map(r => ({ ...r, flags: flagsFor(r) })),
      adsetInsights:    adsetInsights.map(r => ({ ...r, flags: flagsFor(r) })),
      adInsights:       adInsights.map(r => ({ ...r, flags: flagsFor(r) })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Aggregated adset insights over a date window with unified attribution —
// matches what Ads Manager displays for the same range, unlike summing daily
// rows (per-day CPR rounding + actions[] fallback double-counts CAPI events).
// Per-account retries; failures listed on result.failedAccounts. Rows carry
// their ad account id.
async function fetchWindowAdsetInsights({ start, end }) {
  const accounts = adAccounts();
  const all = [];
  const failedAccounts = [];
  const windowSources = accounts.map((a, i) => spreadSource('bot', i));
  const settled = await Promise.allSettled(accounts.map((account, idx) => withAltRetry(account, windowSources[idx], async windowSource => {
    assertAccountAvailable(account, windowSource);
    const params = new URLSearchParams({
      level: 'adset',
      fields: 'adset_id,adset_name,campaign_id,campaign_name,spend,impressions,unique_inline_link_clicks,cost_per_result,actions',
      time_range: JSON.stringify({ since: start, until: end }),
      use_unified_attribution_setting: 'true',
      // Ads Manager books conversions on the impression date; the API default
      // ('mixed') books them on conversion date, pulling leads across window
      // edges and mismatching what the user sees for the same range
      action_report_time: 'impression',
      access_token: tokenFor(windowSource),
      limit: FB_INSIGHTS_PAGE_SIZE,
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const rows = [];
      try {
        let url = `${FB_API}/${account}/insights?${params}`;
        let pages = 0;
        while (url) {
          const r = await fbFetch(url, account, windowSource);
          pages++;
          captureRateLimit(account, r.headers, windowSource);
          const json = await r.json();
          if (json.error) { _stats.errors++; throw fbError(account, json.error); }
          rows.push(...scopedRows(account, json.data || []).map(x => ({ ...x, account })));
          url = json.paging?.next || null;
        }
        recordCall(account, 'window/adset', pages);
        all.push(...rows);
        return;
      } catch (e) {
        // Never retry a rate limit — it burns quota and extends the throttle
        if (attempt === 3 || isRateLimitError(e)) throw e;
        console.warn(`FB window ${account} attempt ${attempt} failed, retrying:`, e.message);
        await new Promise(res => setTimeout(res, attempt * 15_000));
      }
    }
  })));
  settled.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.warn('FB window skipped account:', r.reason?.message);
      if (!r.reason?.noted) noteAccountError(accounts[i], r.reason?.message || 'unknown error', windowSources[i]);
      failedAccounts.push(accounts[i]);
    }
  });
  const deduped  = [...new Map(all.map(r => [r.adset_id, r])).values()];
  const enriched = deduped.map(r => ({ ...r, ...extractResults(r) }));
  enriched.failedAccounts = failedAccounts;
  return enriched;
}

function getPrefetchStatus() { return { ..._prefetch }; }

export {
  liveCampaignCount, fetchDailyInsights, fetchWindowAdsetInsights,
  setReadTokenSource, getReadTokenSource, getRateLimitInfo, tokenAppInfo,
  runPrefetch, getPrefetchStatus,
};
export default router;
