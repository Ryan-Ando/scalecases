// Hypotheses: unverified guesses about changes made in Meta without a feedback note ("silent"
// changes: an ad set or ad turned off or on, a budget cut or raised, a campaign paused, an
// archive or delete).
//
// HARD RULE: hypotheses never change a Kill/Watch/Scale/Keep call. Nothing in actions.js,
// metrics.js or the refresh's decision path reads this module or its files; detection only reads
// the dashboard after every call has been made. Explicit feedback notes (feedback.js) always win:
// a change with a note within ±24h is not a hypothesis, and an open hypothesis that later gets a
// note within ±24h is closed as "explained by note".
//
// Storage (DATA_DIR/mva-bot/hypotheses/):
//   state.json     last seen status and budgets, keyed by Meta ID (never by name)
//   open.json      { entries: [...] } open hypotheses, newest first
//   resolved.json  { entries: [...] } Levi's Approve / Correct outcomes (the knowledge base)
// hypotheses-seed.json (next to this file) is loaded once into open.json when open.json does not
// exist yet (the first batch, built from the last 7 days of refresh snapshots).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Router } from 'express';
import { extractState } from './creatives.js';
import { createFileStore } from './feedback.js';
import { lookupIds } from './metaRead.js';
import { mvaRoot, readJson, writeJson } from './store.js';

export const DEFAULT_GOAL = 300;   // Levi: the CPL target for any state without its own goal is $300
export const NOTE_WINDOW_MS = 24 * 3600 * 1000;
export const KEEP_OFF_MS = 14 * 24 * 3600 * 1000;
export const DEDUPE_MS = 48 * 3600 * 1000;
export const MAX_REASON = 500;
export const MAX_LOOKUP_PER_ACCOUNT = 100;   // 2 Graph ?ids= calls of 50
export const UI_NOTE = 'Unverified guesses about changes made without a note. They never change a Kill/Watch/Keep call, and feedback notes always win.';
export const SEED_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'hypotheses-seed.json');

export const CATEGORY = {
  turned_off: 'turned off',
  budget_cut: 'budget cut',
  budget_raised: 'budget raised',
  turned_on: 'other',
  campaign_paused: 'other',
  campaign_on: 'other',
  archived: 'other',
  deleted: 'other',
  status_other: 'other',
};

const LABEL = {
  turned_off: 'Turned off',
  turned_on: 'Turned back on',
  budget_cut: 'Budget cut',
  budget_raised: 'Budget raised',
  campaign_paused: 'Campaign paused',
  campaign_on: 'Campaign turned back on',
  archived: 'Archived',
  deleted: 'Deleted',
  status_other: 'Status changed',
};

export function hypothesesDir(root = mvaRoot()) {
  return path.join(root, 'hypotheses');
}

function files(root) {
  const dir = hypothesesDir(root);
  return { state: path.join(dir, 'state.json'), open: path.join(dir, 'open.json'), resolved: path.join(dir, 'resolved.json') };
}

export function formatPt(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const text = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(date);
  return `${text} PT`;
}

function money(value) {
  return `$${Math.round(Number(value) || 0).toLocaleString('en-US')}`;
}

function ratio(value) {
  return `${(Math.round(value * 100) / 100).toFixed(2)}x`;
}

function finite(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) ? n : null;
}

// "0511-iles how to-2-neck pain- 2/2 - Copy 3" -> "0511-iles how to-2-neck pain"
export function baseName(name) {
  return String(name || '').toLowerCase()
    .replace(/\s*-\s*copy(\s*\d+)?/g, '')
    .replace(/\s*-?\s*\d+\/\d+/g, '')
    .replace(/\s*-\s*(d|c)\s*$/g, '')
    .replace(/\s*-\s*lss\s+[a-z]{2}\b/g, '')
    .replace(/[\s-]+$/g, '')
    .trim();
}

function statusKind(level, before, after) {
  const a = String(before || '').toUpperCase();
  const b = String(after || '').toUpperCase();
  if (b === 'ARCHIVED') return 'archived';
  if (b === 'DELETED') return 'deleted';
  if (level === 'campaign') {
    if (a === 'ACTIVE' && b === 'PAUSED') return 'campaign_paused';
    if (a === 'PAUSED' && b === 'ACTIVE') return 'campaign_on';
    return 'status_other';
  }
  if (a === 'ACTIVE' && b === 'PAUSED') return 'turned_off';
  if (b === 'ACTIVE' && a !== 'ACTIVE') return 'turned_on';
  return 'status_other';
}

const LEVELS = [['campaign', 'campaigns'], ['adset', 'adsets'], ['ad', 'ads']];

// Changes between two state snapshots, by ID. Entities only in one snapshot are not changes
// (a brand-new launch, or one we could not look up this run).
export function diffStates(prev, next) {
  const out = [];
  if (!prev || !next) return out;
  for (const [level, key] of LEVELS) {
    for (const [id, now] of Object.entries(next[key] || {})) {
      const was = prev[key]?.[id];
      if (!was) continue;
      if (was.status && now.status && was.status !== now.status) {
        // An ad's own flip only counts when its ad set stayed on; otherwise the ad set change covers it.
        if (level === 'ad') {
          const parentNow = next.adsets?.[now.adsetId || was.adsetId];
          const parentWas = prev.adsets?.[now.adsetId || was.adsetId];
          if (!parentNow || !parentWas || parentNow.status !== 'ACTIVE' || parentWas.status !== 'ACTIVE') continue;
        }
        out.push({ level, id, kind: statusKind(level, was.status, now.status), field: 'status', before: was.status, after: now.status });
      }
      if (level === 'ad') continue;
      for (const field of ['dailyBudget', 'lifetimeBudget']) {
        const a = finite(was[field]);
        const b = finite(now[field]);
        if (!(a > 0) || !(b > 0)) continue;
        const delta = b - a;
        if (Math.abs(delta) < 1 || Math.abs(delta) / a < 0.01) continue;
        out.push({ level, id, kind: delta < 0 ? 'budget_cut' : 'budget_raised', field, before: a, after: b, pct: delta / a });
      }
    }
  }
  return out;
}

export function changeText(change) {
  if (change.field === 'status') {
    const what = change.level === 'campaign' ? 'Campaign' : change.level === 'ad' ? 'Ad' : 'Ad set';
    return `${what} ${change.before} → ${change.after}`;
  }
  const label = change.field === 'lifetimeBudget' ? 'lifetime budget' : 'daily budget';
  const scope = change.level === 'campaign' ? `CBO campaign ${label}` : `Ad set ${label}`;
  const pct = Math.round((change.pct || 0) * 100);
  return `${scope} ${money(change.before)} → ${money(change.after)} (${pct > 0 ? '+' : ''}${pct}%)`;
}

// Normalizes a dashboard ad set row (what the page showed at that moment) for the guess rules.
export function rowFromDashboard(row, goals = {}) {
  if (!row) return null;
  const w = row.windows || {};
  const state = row.state || null;
  const spend3d = finite(w.d3?.spend) || 0;
  const velocity = finite(row.velocity);
  return {
    action: row.action || null,
    reason: row.reason || null,
    state,
    goal: finite(row.goal) ?? finite(goals[state]) ?? DEFAULT_GOAL,
    spend3d,
    leads3d: finite(w.d3?.hyrosLeads) || 0,
    cpl3d: finite(w.d3?.cpl),
    leads5d: finite(w.d5?.hyrosLeads),
    cpl5d: finite(w.d5?.cpl),
    leads30d: finite(w.d30?.hyrosLeads),
    cpl30d: finite(w.d30?.cpl),
    ctr3d: finite(w.d3?.ctr),
    ctr30d: finite(w.d30?.ctr),
    spendToday: velocity == null ? null : velocity * 24,
    dayAvg3d: spend3d / 3,
  };
}

function aggregate(rows, goal) {
  const spend3d = rows.reduce((sum, row) => sum + (row.spend3d || 0), 0);
  const leads3d = rows.reduce((sum, row) => sum + (row.leads3d || 0), 0);
  const kills = rows.filter(row => row.action === 'Kill').length;
  return { spend3d, leads3d, cpl3d: leads3d > 0 ? spend3d / leads3d : null, goal, kills, count: rows.length, state: rows[0]?.state || null };
}

// Rule-based guess at why the change was made, from the metrics at that moment. Always "unverified".
export function guessReason(change, { row = null, ad = null, campaignRows = [], copyName = null, botSource = 'site rules' } = {}) {
  const reasons = [];
  const m = change.level === 'campaign'
    ? aggregate(campaignRows, campaignRows[0]?.goal ?? DEFAULT_GOAL)
    : (change.level === 'ad' && ad ? { ...ad, goal: row?.goal ?? DEFAULT_GOAL, state: row?.state } : row);
  const goal = m?.goal ?? DEFAULT_GOAL;
  const st = m?.state ? `${m.state} ` : '';
  const down = ['turned_off', 'budget_cut', 'campaign_paused', 'archived', 'deleted'].includes(change.kind);
  const up = ['turned_on', 'budget_raised', 'campaign_on'].includes(change.kind);
  if (m) {
    const multiple = m.cpl3d != null && goal ? m.cpl3d / goal : null;
    if (down) {
      if (m.leads3d > 0 && multiple != null && multiple > 1) {
        reasons.push(`3D Hyros CPL ${money(m.cpl3d)} = ${ratio(multiple)} the ${money(goal)} ${st}goal; likely cut for cost`);
      } else if (!m.leads3d && m.spend3d >= 50) {
        reasons.push(`0 Hyros leads on ${money(m.spend3d)} 3D spend (${money(goal)} ${st}goal); likely cut for no leads`);
      }
      if (m.cpl30d != null && goal && m.cpl30d > goal && !(multiple > 1)) {
        reasons.push(`30D Hyros CPL ${money(m.cpl30d)} = ${ratio(m.cpl30d / goal)} the goal`);
      }
    }
    if (up && multiple != null && multiple <= 0.75 && m.leads3d >= 2) {
      reasons.push(`3D Hyros CPL ${money(m.cpl3d)} = ${ratio(multiple)} the ${money(goal)} ${st}goal; likely scaling a winner`);
    }
    if (up && change.kind !== 'budget_raised' && m.cpl30d != null && goal && m.cpl30d <= goal && (m.leads30d || 0) >= 3) {
      reasons.push(`30D Hyros CPL ${money(m.cpl30d)} under the goal; likely bringing back a past winner`);
    }
    if (m.ctr3d != null && m.ctr30d > 0 && m.ctr3d < 0.8 * m.ctr30d && down) {
      reasons.push(`creative fatigue: CTR down ${Math.round((1 - m.ctr3d / m.ctr30d) * 100)}% (3D vs 30D)`);
    }
    if (m.spendToday != null && m.dayAvg3d >= 30 && m.spendToday >= 1.3 * m.dayAvg3d) {
      reasons.push(`spend surge: today about ${money(m.spendToday)} vs ${money(m.dayAvg3d)}/day 3D average`);
    }
  }
  if (copyName && down) reasons.push(`a fresh copy ("${copyName}") went live within 24h; likely relaunched as a copy`);
  if (change.level === 'campaign' && m?.kills) reasons.push(`bot had ${m.kills} of ${m.count} live ad sets as Kill`);
  const action = change.level === 'campaign' ? null : row?.action;
  if (action && ((down && ['Kill', 'Watch'].includes(action)) || (up && /Scale/.test(action)))) {
    reasons.push(`bot had it as ${action} (${botSource})`);
  }
  if (!reasons.length) {
    if (m?.cpl3d != null && m.cpl3d <= goal) reasons.push(`unclear — 3D Hyros CPL ${money(m.cpl3d)} is at or under the ${money(goal)} goal`);
    else if (!m) reasons.push('unclear — no metrics for it at that time');
    else reasons.push('unclear — metrics near goal');
  }
  return { text: reasons.slice(0, 3).join('; '), reasons, tag: 'unverified' };
}

function noteTime(note) {
  const t = Date.parse(note?.createdAt);
  return Number.isNaN(t) ? null : t;
}

// The feedback note that explains a change (same ad set, or same campaign for a campaign-level
// change, created within ±24h), or null when the change is silent.
export function noteFor(notes, entry, atMs) {
  for (const note of notes || []) {
    const t = noteTime(note);
    if (t == null || Math.abs(t - atMs) > NOTE_WINDOW_MS) continue;
    if (entry.level === 'campaign' ? note.campaignId && note.campaignId === entry.campaignId : note.adsetId && note.adsetId === entry.adsetId) return note;
  }
  return null;
}

function hashId(parts) {
  return `hyp_${crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16)}`;
}

export function signature(entry) {
  return `${entry.level}:${entry.entityId}:${entry.kind}:${entry.change?.after}`;
}

// Turns changes into hypothesis entries. names: { campaigns, adsets, ads } from the newer state.
// rows: Map adsetId -> normalized row; adRows: Map adId -> normalized ad metrics.
export function makeHypotheses(changes, {
  prev, next, rows = new Map(), adRows = new Map(), notes = [], at, windowStart = null,
  source = 'refresh', botSource = 'site rules', accountNames = {},
}) {
  const atMs = Date.parse(at);
  const entries = [];
  const explained = [];
  for (const change of changes) {
    const key = change.level === 'campaign' ? 'campaigns' : change.level === 'ad' ? 'ads' : 'adsets';
    const now = next?.[key]?.[change.id] || {};
    const was = prev?.[key]?.[change.id] || {};
    const adsetId = change.level === 'adset' ? change.id : (change.level === 'ad' ? now.adsetId || was.adsetId : null);
    const adset = adsetId ? (next?.adsets?.[adsetId] || prev?.adsets?.[adsetId] || {}) : {};
    const campaignId = change.level === 'campaign' ? change.id : now.campaignId || was.campaignId || adset.campaignId || null;
    const campaign = campaignId ? (next?.campaigns?.[campaignId] || prev?.campaigns?.[campaignId] || {}) : {};
    const accountId = now.accountId || was.accountId || adset.accountId || campaign.accountId || null;
    const row = adsetId ? rows.get(adsetId) || null : null;
    const campaignRows = change.level === 'campaign'
      ? Object.entries(prev?.adsets || {}).filter(([, item]) => item.campaignId === campaignId).map(([id]) => rows.get(id)).filter(Boolean)
      : [];
    let copyName = null;
    if (change.level !== 'campaign' && ['turned_off', 'archived', 'deleted'].includes(change.kind)) {
      const base = baseName(now.name || was.name);
      const pool = change.level === 'ad' ? next?.ads : next?.adsets;
      for (const [otherId, other] of Object.entries(pool || {})) {
        if (otherId === change.id || other.status !== 'ACTIVE' || !other.firstSeen) continue;
        if (Math.abs(Date.parse(other.firstSeen) - atMs) > NOTE_WINDOW_MS) continue;
        if (base && baseName(other.name) === base) { copyName = other.name; break; }
      }
    }
    const guess = guessReason(change, { row, ad: change.level === 'ad' ? adRows.get(change.id) || null : null, campaignRows, copyName, botSource });
    const entry = {
      id: hashId([change.level, change.id, change.kind, change.field, String(change.before), String(change.after), at]),
      level: change.level,
      entityId: change.id,
      kind: change.kind,
      category: CATEGORY[change.kind] || 'other',
      label: LABEL[change.kind] || 'Changed',
      adsetId,
      adsetName: adset.name || (change.level === 'adset' ? now.name || was.name : null) || null,
      adId: change.level === 'ad' ? change.id : null,
      adName: change.level === 'ad' ? now.name || was.name || null : null,
      campaignId,
      campaignName: campaign.name || null,
      accountId,
      accountName: accountNames[accountId] || null,
      state: row?.state || campaign.state || null,
      change: { field: change.field, before: change.before, after: change.after, pct: change.pct ?? null },
      changeText: changeText(change),
      detectedAt: at,
      detectedAtPt: formatPt(at),
      windowStart,
      windowStartPt: windowStart ? formatPt(windowStart) : null,
      guess,
      botAction: change.level === 'campaign' ? null : (row ? { action: row.action, reason: row.reason, source: botSource } : null),
      metrics: change.level === 'campaign'
        ? (campaignRows.length ? (({ spend3d, leads3d, cpl3d, goal }) => ({ spend3d, leads3d, cpl3d, goal }))(aggregate(campaignRows, campaignRows[0]?.goal ?? DEFAULT_GOAL)) : null)
        : (row ? { spend3d: row.spend3d, leads3d: row.leads3d, cpl3d: row.cpl3d, cpl5d: row.cpl5d, cpl30d: row.cpl30d, goal: row.goal } : null),
      silent: true,
      noteCheck: 'No feedback note for this ad set within ±24h of the change.',
      source,
      status: 'open',
    };
    if (!entry.state && entry.campaignName) entry.state = extractState(entry.campaignName);
    const note = noteFor(notes, entry, atMs);
    if (note) { explained.push({ ...entry, silent: false, noteId: note.id }); continue; }
    entries.push(entry);
  }
  return { entries, explained };
}

// Adds new entries to open, skipping ids already seen and the same change (entity, kind, new
// value) already logged within 48h, open or resolved.
export function mergeEntries(open, resolved, entries) {
  const ids = new Set([...open, ...resolved].map(item => item.id));
  const recent = [...open, ...resolved];
  const added = [];
  for (const entry of entries) {
    if (ids.has(entry.id)) continue;
    const sig = signature(entry);
    const at = Date.parse(entry.detectedAt);
    if (recent.some(item => signature(item) === sig && Math.abs(Date.parse(item.detectedAt) - at) <= DEDUPE_MS)) continue;
    ids.add(entry.id);
    recent.push(entry);
    added.push(entry);
  }
  return { open: sortNewest([...added, ...open]), added };
}

function sortNewest(list) {
  return list.slice().sort((a, b) => String(b.detectedAt).localeCompare(String(a.detectedAt)) || String(a.id).localeCompare(String(b.id)));
}

// Notes always win: an open hypothesis with a note within ±24h is closed as explained by that note.
export function reconcileNotes(open, resolved, notes, now = new Date()) {
  const keep = [];
  const moved = [];
  for (const entry of open) {
    const note = noteFor(notes, entry, Date.parse(entry.detectedAt));
    if (!note) { keep.push(entry); continue; }
    moved.push({
      ...entry,
      status: 'resolved',
      resolution: { outcome: 'explained-by-note', reason: String(note.text || '').slice(0, MAX_REASON), noteId: note.id || null, by: 'feedback note', at: now.toISOString(), atPt: formatPt(now.toISOString()) },
    });
  }
  return { open: keep, resolved: [...moved, ...resolved], moved };
}

// ── Storage ───────────────────────────────────────────────────────────────────────────────────
export function readList(file) {
  const doc = readJson(file, null);
  return Array.isArray(doc?.entries) ? doc.entries : [];
}

export function writeList(file, entries) {
  writeJson(file, { updatedAt: new Date().toISOString(), entries });
}

// Loads the seed into open.json once, when open.json does not exist yet. Idempotent and keyed by id.
export function ensureSeeded(root = mvaRoot(), seedPath = SEED_PATH) {
  const f = files(root);
  if (fs.existsSync(f.open)) return { seeded: 0 };
  const seed = readJson(seedPath, { entries: [] });
  const resolvedIds = new Set(readList(f.resolved).map(item => item.id));
  const seen = new Set();
  const entries = [];
  for (const entry of Array.isArray(seed?.entries) ? seed.entries : []) {
    if (!entry?.id || seen.has(entry.id) || resolvedIds.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push({ ...entry, status: 'open' });
  }
  writeList(f.open, sortNewest(entries));
  return { seeded: entries.length };
}

// ── Server-side detection (runs inside the main refresh, after the dashboard is published) ─────
function entityFromMeta(item, at, extra = {}) {
  return {
    name: item.name || '',
    accountId: item.accountId || null,
    status: item.configuredStatus || 'ACTIVE',
    effectiveStatus: 'ACTIVE',
    firstSeen: at,
    lastSeen: at,
    ...extra,
  };
}

// The IDs that were live last time and are not in this run's active pull, per account.
export function missingIds(prev, meta, okAccounts) {
  const active = {
    campaigns: new Set((meta.campaigns || []).map(item => item.id)),
    adsets: new Set((meta.adsets || []).map(item => item.id)),
    ads: new Set((meta.ads || []).map(item => item.id)),
  };
  const byAccount = {};
  const add = (accountId, id) => {
    if (!accountId || !okAccounts.has(accountId)) return;
    (byAccount[accountId] = byAccount[accountId] || []).push(id);
  };
  for (const [, key] of LEVELS) {
    for (const [id, item] of Object.entries(prev?.[key] || {})) {
      if (item.effectiveStatus !== 'ACTIVE' || active[key].has(id)) continue;
      // An ad whose ad set also left the active set is covered by the ad set's own change.
      if (key === 'ads' && !active.adsets.has(item.adsetId)) continue;
      add(item.accountId, id);
    }
  }
  return byAccount;
}

export async function lookupMissing({ client, token, byAccount }) {
  const found = new Map();
  const failed = [];
  for (const [account, ids] of Object.entries(byAccount)) {
    try {
      const rows = await lookupIds(client, account, token, ids.slice(0, MAX_LOOKUP_PER_ACCOUNT), 'id,name,status,effective_status');
      for (const row of rows) found.set(row.id, { status: row.status || null, effectiveStatus: row.effective_status || null, name: row.name || null });
    } catch (error) {
      failed.push({ account, reason: String(error.message || error).slice(0, 200) });
    }
  }
  return { found, failed };
}

export function stateFromMeta(meta, prev, { at, lookups = new Map(), okAccounts = new Set() }) {
  const nowMs = Date.parse(at);
  const next = { at, campaigns: {}, adsets: {}, ads: {} };
  for (const [, key] of LEVELS) {
    for (const [id, item] of Object.entries(prev?.[key] || {})) {
      if (item.effectiveStatus !== 'ACTIVE' && nowMs - Date.parse(item.lastSeen || at) > KEEP_OFF_MS) continue;
      next[key][id] = { ...item };
    }
  }
  const campaignState = new Map();
  for (const item of meta.campaigns || []) {
    const was = next.campaigns[item.id];
    next.campaigns[item.id] = {
      ...entityFromMeta(item, at), firstSeen: was?.firstSeen || at,
      dailyBudget: finite(item.dailyBudget), lifetimeBudget: finite(item.lifetimeBudget),
    };
    campaignState.set(item.id, item.name);
  }
  for (const item of meta.adsets || []) {
    const was = next.adsets[item.id];
    next.adsets[item.id] = {
      ...entityFromMeta(item, at), firstSeen: was?.firstSeen || at, campaignId: item.campaignId || null,
      dailyBudget: finite(item.dailyBudget), lifetimeBudget: finite(item.lifetimeBudget),
    };
  }
  for (const item of meta.ads || []) {
    const was = next.ads[item.id];
    next.ads[item.id] = { ...entityFromMeta(item, at), firstSeen: was?.firstSeen || at, adsetId: item.adsetId || null, campaignId: item.campaignId || null };
  }
  const active = { campaigns: campaignState, adsets: new Set((meta.adsets || []).map(item => item.id)), ads: new Set((meta.ads || []).map(item => item.id)) };
  for (const [, key] of LEVELS) {
    for (const [id, item] of Object.entries(next[key])) {
      if (item.effectiveStatus !== 'ACTIVE' || (key === 'campaigns' ? active.campaigns.has(id) : active[key].has(id))) continue;
      if (!okAccounts.has(item.accountId)) continue;   // account unavailable this run: keep as is
      const hit = lookups.get(id);
      if (hit) {
        // Still ACTIVE but out of the active pull (no live ads under it): park it so it is not looked up every run.
        const effective = hit.effectiveStatus === 'ACTIVE' ? 'NO_ACTIVE_CHILDREN' : (hit.effectiveStatus || 'UNKNOWN');
        next[key][id] = { ...item, status: hit.status || item.status, effectiveStatus: effective, lastSeen: at };
      } else if (key === 'ads' && !active.adsets.has(item.adsetId)) {
        next[key][id] = { ...item, effectiveStatus: 'PARENT_INACTIVE', lastSeen: at };
      }
      // Otherwise the lookup failed or was capped: keep the old record and retry next run.
    }
  }
  return next;
}

function adRowsFromDashboard(dash) {
  const out = new Map();
  for (const row of dash?.adsets || []) {
    for (const ad of row.ads || []) {
      const w = ad.windows || {};
      out.set(ad.id, {
        spend3d: finite(w.d3?.spend) || 0, leads3d: finite(w.d3?.hyrosLeads) || 0, cpl3d: finite(w.d3?.cpl),
        cpl30d: finite(w.d30?.cpl), leads30d: finite(w.d30?.hyrosLeads), ctr3d: finite(w.d3?.ctr), ctr30d: finite(w.d30?.ctr),
      });
    }
  }
  return out;
}

const ACCOUNT_NAMES = { act_1125965718442560: 'B2C PPL', act_758516163121709: 'Zemsky', act_398928359758242: 'Accident Connect' };

// Called by refresh.js after the dashboard is published. Reads the dashboard only (never writes it),
// so it cannot change any call. Errors are the caller's to swallow.
export async function detectHypotheses({
  root = mvaRoot(), meta, previousDash = null, dashboard = null, client, token, now = new Date(),
  notes = null, goals = {}, lookup = lookupMissing,
}) {
  const f = files(root);
  ensureSeeded(root);
  const at = now.toISOString();
  const prev = readJson(f.state, null);
  const okAccounts = new Set(Object.keys(meta?.accountCounts || {}));
  if (!prev) {
    writeJson(f.state, stateFromMeta(meta, null, { at, okAccounts }));
    return { initialized: true, added: 0, changes: 0, lookups: 0 };
  }
  const byAccount = missingIds(prev, meta, okAccounts);
  const wanted = Object.values(byAccount).reduce((sum, ids) => sum + ids.length, 0);
  const { found, failed } = wanted ? await lookup({ client, token, byAccount }) : { found: new Map(), failed: [] };
  const next = stateFromMeta(meta, prev, { at, lookups: found, okAccounts });
  const changes = diffStates(prev, next);
  // What the page showed when the change was made: the previous dashboard, else this one.
  const rows = new Map();
  for (const row of dashboard?.adsets || []) rows.set(row.id, rowFromDashboard(row, goals));
  for (const row of previousDash?.adsets || []) rows.set(row.id, rowFromDashboard(row, goals));
  const adRows = new Map([...adRowsFromDashboard(dashboard), ...adRowsFromDashboard(previousDash)]);
  const feedback = notes || createFileStore(() => path.join(root, 'feedback.jsonl')).list();
  const { entries, explained } = makeHypotheses(changes, {
    prev, next, rows, adRows, notes: feedback, at, windowStart: prev.at || null, source: 'refresh', botSource: 'site rules', accountNames: ACCOUNT_NAMES,
  });
  // Noise filter: a change is only flagged once it has persisted across 2 consecutive refreshes.
  // New changes wait in state.pending; a reverted one (off -> on flip-flop, budget put back) is dropped.
  const settled = settlePending(prev.pending || [], next, now);
  next.pending = [...settled.waiting, ...entries.map(entry => ({ ...entry, pendingSince: at }))];
  const merged = mergeEntries(readList(f.open), readList(f.resolved), settled.confirmed);
  const reconciled = reconcileNotes(merged.open, readList(f.resolved), feedback, now);
  writeList(f.open, reconciled.open);
  if (reconciled.moved.length) writeList(f.resolved, reconciled.resolved);
  writeJson(f.state, next);
  return {
    initialized: false, added: merged.added.length, pending: next.pending.length, reverted: settled.reverted.length,
    observedChanges: changes, explained: explained.length, changes: changes.length, lookups: found.size, lookupFailed: failed,
  };
}

const STATE_KEY = { campaign: 'campaigns', adset: 'adsets', ad: 'ads' };
export const PENDING_MAX_MS = 24 * 3600 * 1000;

// Pending changes from the previous refresh: confirmed when the entity still shows the new value,
// dropped as noise when it went back, kept waiting (up to 24h) when the entity was not seen.
export function settlePending(pending, next, now = new Date()) {
  const confirmed = [];
  const reverted = [];
  const waiting = [];
  for (const entry of pending || []) {
    const current = next?.[STATE_KEY[entry.level]]?.[entry.entityId];
    const value = current ? current[entry.change?.field] : undefined;
    if (value === undefined || value === null) {
      if (now.getTime() - Date.parse(entry.pendingSince || entry.detectedAt) <= PENDING_MAX_MS) waiting.push(entry);
      continue;
    }
    if (String(value) === String(entry.change.after)) {
      const { pendingSince, ...rest } = entry;
      confirmed.push({ ...rest, confirmedAt: now.toISOString(), confirmedAtPt: formatPt(now.toISOString()) });
    } else {
      reverted.push(entry);
    }
  }
  return { confirmed, reverted, waiting };
}

// ── Router: GET list, POST approve / correct (Levi's controls, behind the same requireLogin) ────
function cleanBy(value) {
  const text = typeof value === 'string' ? value.trim().slice(0, 80) : '';
  return text || 'Levi';
}

function counts(open, resolved) {
  const byCategory = { 'turned off': 0, 'budget cut': 0, 'budget raised': 0, other: 0 };
  for (const entry of open) byCategory[entry.category in byCategory ? entry.category : 'other'] += 1;
  const outcomes = {};
  for (const entry of resolved) {
    const key = entry.resolution?.outcome || 'unknown';
    outcomes[key] = (outcomes[key] || 0) + 1;
  }
  return { open: open.length, resolved: resolved.length, byCategory, outcomes };
}

export function createHypothesesRouter({ root = () => mvaRoot(), now = () => new Date(), seedPath = SEED_PATH } = {}) {
  const router = Router();

  router.get('/', (_req, res) => {
    const dir = root();
    try { ensureSeeded(dir, seedPath); } catch (error) { console.error('[mva] hypotheses seed failed', error.message); }
    const f = files(dir);
    const open = readList(f.open);
    const resolved = readList(f.resolved);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, note: UI_NOTE, counts: counts(open, resolved), open, resolved });
  });

  function resolve(req, res, outcome, reason) {
    const dir = root();
    ensureSeeded(dir, seedPath);
    const f = files(dir);
    const open = readList(f.open);
    const resolved = readList(f.resolved);
    const id = String(req.params.id || '');
    const index = open.findIndex(item => item.id === id);
    if (index === -1) {
      if (resolved.some(item => item.id === id)) return res.status(409).json({ ok: false, error: 'Already resolved.' });
      return res.status(404).json({ ok: false, error: 'No open hypothesis with that id.' });
    }
    const at = now().toISOString();
    const entry = { ...open[index], status: 'resolved', resolution: { outcome, reason, by: cleanBy(req.body?.by), at, atPt: formatPt(at) } };
    try {
      writeList(f.resolved, [entry, ...resolved]);
      writeList(f.open, open.filter((_, i) => i !== index));
    } catch (error) {
      console.error('[mva] hypotheses write failed', error.message);
      return res.status(500).json({ ok: false, error: 'Could not be saved.' });
    }
    res.json({ ok: true, entry });
  }

  router.post('/:id/approve', (req, res) => resolve(req, res, 'approved', null));

  router.post('/:id/correct', (req, res) => {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason) return res.status(400).json({ ok: false, error: 'reason is required.' });
    if (reason.length > MAX_REASON) return res.status(400).json({ ok: false, error: `reason is too long (${reason.length} of ${MAX_REASON} characters).` });
    return resolve(req, res, 'corrected', reason);
  });

  return router;
}

export default createHypothesesRouter();
