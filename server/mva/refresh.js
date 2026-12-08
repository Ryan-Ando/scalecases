import path from 'path';
import { applyAudit } from './audit.js';
import { loadConfig } from './config.js';
import { creativeKey, driveFolderUrl, extractState, matchCreatives } from './creatives.js';
import { stampEarly, summarizeSeries } from './earlyLife.js';
import { createHyrosClient, hyrosAccounts, leadFromApi, listClicks, listLeads, listRevenue } from './hyrosRead.js';
import { creditsForWindow } from './leads.js';
import { assembleDashboard } from './metrics.js';
import { adAccounts, createMetaClient, publicError, pullMeta, readToken, selectAccounts } from './metaRead.js';
import { mvaRoot, pruneOlderThan, readJson, writeJson } from './store.js';
import { addDays, allWindows, isoDatePT } from './time.js';

let running = false;

function velocityFrom(snapshots, adsetId, spend, now) {
  const target = now.getTime() - 6 * 3600 * 1000;
  let best = null;
  for (const snap of snapshots || []) {
    const at = new Date(snap.at).getTime();
    if (Number.isNaN(at) || at > now.getTime()) continue;
    if (!best || Math.abs(at - target) < Math.abs(new Date(best.at).getTime() - target)) best = snap;
  }
  if (!best || best.spendByAdset?.[adsetId] == null) return null;
  const hours = (now.getTime() - new Date(best.at).getTime()) / 3600000;
  if (hours < 1) return null;
  return (spend - Number(best.spendByAdset[adsetId])) / hours;
}

async function driveIndex(root) {
  const cached = readJson(path.join(root, 'drive-index.json'), null);
  return cached && Array.isArray(cached.files) ? cached : { files: [], folderId: process.env.MVA_DRIVE_ID || '0AAAOHNsHou4LUk9PVA' };
}

export function metaPublishDecision(meta) {
  const notes = (meta?.unavailable || []).map(item => `account unavailable: ${item.account}: ${item.reason}`);
  if (!meta?.succeeded) {
    return { publish: false, error: notes.join('; ') || 'no Meta accounts succeeded' };
  }
  return { publish: true, notes };
}

// Previously unavailable accounts go last. Among the rest, fewer ad sets go first
// so a large account cannot run ahead of one that will finish inside its budget.
export function orderAccounts(accounts, dashboard) {
  const counts = dashboard?.accountCounts || {};
  const unavailable = new Set();
  for (const line of dashboard?.unavailableAccounts || []) {
    const match = String(line).match(/act_\d+/);
    if (match) unavailable.add(match[0]);
  }
  return [...accounts].sort((a, b) => {
    const rank = id => (unavailable.has(id) ? 1 : 0);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (counts[a] || 0) - (counts[b] || 0);
  });
}

export async function runRefresh({ now = new Date(), metaClient, hyrosClient, accounts, hyAccounts, dir } = {}) {
  if (running) return { ok: false, reason: 'already running' };
  running = true;
  const root = dir || mvaRoot();
  const statusPath = path.join(root, 'status.json');
  console.log('[mva] refresh started');
  try {
    const config = loadConfig({ dir: root });
    const windows = allWindows(now);
    const previousDash = readJson(path.join(root, 'dashboard.json'), null);
    const meta = await pullMeta({
      client: metaClient || createMetaClient({ token: readToken() }),
      accounts: orderAccounts(accounts || selectAccounts(adAccounts(), config.metaAccounts), previousDash),
      windows,
      token: readToken(),
    });
    const decision = metaPublishDecision(meta);
    if (!decision.publish) throw new Error(decision.error);
    const hy = hyrosClient || createHyrosClient();
    const fromDate = addDays(isoDatePT(now), -44);
    const toDate = isoDatePT(now);
    const leadPath = path.join(root, 'leads.json');
    const cached = readJson(leadPath, { leads: [] });
    const previous = new Map((cached.leads || []).map(lead => [lead.id, lead]));
    const apiLeads = await listLeads(hy, fromDate, toDate);
    const leads = [];
    for (const apiLead of apiLeads) {
      const id = String(apiLead.email || apiLead.id || '').toLowerCase();
      const known = previous.get(id);
      const created = new Date(apiLead.creationDate || apiLead.dateAdded || 0);
      const recent = now.getTime() - created.getTime() < 2 * 24 * 3600 * 1000;
      const normalized = leadFromApi(apiLead, known && !recent ? known.clicks : await listClicks(hy, apiLead.email));
      if (known && !recent) normalized.clicks = known.clicks;
      leads.push(normalized);
    }
    writeJson(leadPath, { leads });

    const revenueByAd = {};
    for (const accountId of (hyAccounts || hyrosAccounts())) {
      const rows = await listRevenue(hy, accountId, windows.d3);
      for (const row of rows) if (row.id) revenueByAd[row.id] = row;
    }

    const earlyPath = path.join(root, 'early.json');
    const earlyDoc = readJson(earlyPath, { series: {}, history: [] });
    const d3Credits = creditsForWindow(leads, windows.d3);
    const leadCounts = {};
    for (const ad of meta.ads) leadCounts[ad.id] = d3Credits.filter(credit => credit.adId === ad.id).length;
    const series = stampEarly(earlyDoc.series, meta.ads, leadCounts, now);
    const history = [...(earlyDoc.history || [])];
    const seen = new Set(history.map(item => item.adId));
    for (const ad of meta.ads) {
      const summary = summarizeSeries(series[ad.id]);
      const age = ad.createdTime ? (now.getTime() - new Date(ad.createdTime).getTime()) / 3600000 : 0;
      if (!summary || age < 12 || seen.has(ad.id)) continue;
      const campaign = meta.campaigns.find(item => item.id === ad.campaignId);
      history.push({
        adId: ad.id,
        state: extractState(campaign?.name || ''),
        creativeKey: creativeKey(ad.name),
        ...summary,
      });
    }
    writeJson(earlyPath, { series, history });

    const budgetPath = path.join(root, 'budget-history.json');
    const budgetHistory = readJson(budgetPath, []);
    for (const campaign of meta.campaigns) {
      if (campaign.dailyBudget == null) continue;
      budgetHistory.push({ campaignId: campaign.id, at: now.toISOString(), dailyBudget: campaign.dailyBudget });
    }
    const recentBudgets = budgetHistory.filter(item => now.getTime() - new Date(item.at).getTime() < 8 * 24 * 3600 * 1000);
    writeJson(budgetPath, recentBudgets);

    const snapPath = path.join(root, 'spend-snapshots.json');
    const snapshots = readJson(snapPath, []);
    const spendByAdset = {};
    for (const adset of meta.adsets) spendByAdset[adset.id] = adset.metrics?.d30?.spend || 0;
    for (const adset of meta.adsets) {
      adset.velocity = velocityFrom(snapshots, adset.id, adset.metrics?.d3?.spend || 0, now);
    }
    snapshots.push({ at: now.toISOString(), spendByAdset });
    writeJson(snapPath, snapshots.filter(item => now.getTime() - new Date(item.at).getTime() < 8 * 24 * 3600 * 1000));

    const drive = await driveIndex(root);
    const creatives = matchCreatives(meta.ads.map(ad => ({ ...ad, state: extractState(meta.campaigns.find(c => c.id === ad.campaignId)?.name || '') })), drive.files);
    const dashboard = assembleDashboard({
      config, campaigns: meta.campaigns, adsets: meta.adsets, ads: meta.ads, leads,
      revenueByAd, early: series, earlyHistory: history, budgetHistory: recentBudgets,
      creatives, folderUrl: driveFolderUrl(drive.folderId), now, windows,
    });
    dashboard.unavailableAccounts = decision.notes;
    dashboard.accountCounts = meta.accountCounts || {};
    const audit = applyAudit(readJson(path.join(root, 'audit.json'), { calls: [] }), dashboard.adsets, now);
    writeJson(path.join(root, 'dashboard.json'), dashboard);
    writeJson(path.join(root, 'audit.json'), audit);
    pruneOlderThan(path.join(root, 'snapshots'), 8 * 24 * 3600 * 1000, now.getTime());
    const status = { ok: true, at: now.toISOString(), calls: { meta: meta.calls, hyros: hy.calls() }, adsets: dashboard.adsets.length, unavailable: decision.notes, error: null };
    writeJson(statusPath, status);
    console.log(`[mva] refresh finished: ${dashboard.adsets.length} ad sets${decision.notes.length ? `; ${decision.notes.join('; ')}` : ''}`);
    return status;
  } catch (error) {
    const message = publicError(error.message);
    console.error(`[mva] refresh failed: ${message}`);
    const status = { ok: false, at: now.toISOString(), error: message };
    try { writeJson(statusPath, status); } catch { /* status is best-effort */ }
    return status;
  } finally {
    running = false;
  }
}

export function refreshRunning() {
  return running;
}
