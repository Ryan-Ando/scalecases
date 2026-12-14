import { nativeLeads, reportStatus } from './nativeLeads.js';
import { health } from './health.js';
import { research } from './dailyResearch.js';
import { stateReviews } from './stateReview.js';
import { advanceStudy, summarize } from './recoveryStudy.js';
import { addReviewHistory } from './review.js';
import path from 'path';
import { applyAudit } from './audit.js';
import { loadConfig } from './config.js';
import { creativeKey, driveFolderUrl, extractState, matchCreatives } from './creatives.js';
import { stampEarly, summarizeSeries } from './earlyLife.js';
import { advanceHyros, buildIdIndex, createHyrosClient, HYROS_ACCOUNT_CLICKS, HYROS_CYCLE_CAP, HYROS_LIST_PAGES, HYROS_RECHECK_HOURS, hyrosSummary, migrateCache, orderBySpend, UNCLASSIFIED } from './hyrosRead.js';
import { attributionIndex, creditsForWindow } from './leads.js';
import { assembleDashboard } from './metrics.js';
import { adAccounts, createMetaClient, publicError, pullMeta, pullTotals, readToken, selectAccounts } from './metaRead.js';
import { attachFbcc } from './fbcc.js';
import { detectHypotheses } from './hypotheses.js';
import { computeStateTotals } from './stateTotals.js';
import { mvaRoot, pruneOlderThan, readJson, writeJson } from './store.js';
import { addDays, allWindows, isoDatePT } from './time.js';

let running = false;
// In-memory run state, shared by the scheduler and the manual button because both go through runRefresh.
const progress = { startedAt: null, finishedAt: null, lastError: null };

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

export async function runRefresh({ now = new Date(), metaClient, hyrosClient, hypothesesClient, accounts, hyAccounts, dir } = {}) {
  if (running) return { ok: false, reason: 'already running' };
  running = true;
  progress.startedAt = new Date().toISOString();
  progress.finishedAt = null;
  progress.lastError = null;
  const root = dir || mvaRoot();
  const statusPath = path.join(root, 'status.json');
  console.log('[mva] refresh started');
  try {
    const config = loadConfig({ dir: root });
    const windows = allWindows(now);
    const studyFile = path.join(root, 'recovery-study.json');
    let previousStudy, study;
    try {
      previousStudy = readJson(studyFile, { episodes: [] });
      study = summarize(previousStudy.episodes, now.getTime());
    } catch (error) {
      console.error('[mva] recovery history unavailable:', publicError(error.message));
      previousStudy = null;
      study = summarize([], now.getTime());
    }
    const previousDash = readJson(path.join(root, 'dashboard.json'), null);
    const client = metaClient || createMetaClient({ token: readToken() });
    const metaAccounts = orderAccounts(accounts || selectAccounts(adAccounts(), config.metaAccounts), previousDash);
    const meta = await pullMeta({ client, accounts: metaAccounts, windows, token: readToken() });
    const decision = metaPublishDecision(meta);
    if (!decision.publish) throw new Error(decision.error);
    // All-status campaign spend and the full ad set -> campaign index. Never blocks publishing.
    const unavailableMeta = new Set((meta.unavailable || []).map(item => item.account));
    const totals = await pullTotals({ client, accounts: metaAccounts.filter(id => !unavailableMeta.has(id)), windows, token: readToken(), withConversions: true });
    for (const item of meta.unavailable || []) totals.unavailable.push(item);
    const hyrosCfg = {
      cycleCap: HYROS_CYCLE_CAP, listPages: HYROS_LIST_PAGES, accountClicks: HYROS_ACCOUNT_CLICKS,
      refetchYoungerThanDays: 2, recheckHours: HYROS_RECHECK_HOURS, lookbackDays: 44, ...(config.hyros || {}),
    };
    // Floors, so an old config override cannot bring back the 20-page list (60 pages of 250 is
    // room for 15,000 leads) or a cycle cap below the 360 the catch-up run needs.
    hyrosCfg.listPages = Math.max(Number(hyrosCfg.listPages) || 0, HYROS_LIST_PAGES);
    hyrosCfg.cycleCap = Math.max(Number(hyrosCfg.cycleCap) || 0, HYROS_CYCLE_CAP);
    const fromDate = addDays(isoDatePT(now), -hyrosCfg.lookbackDays);
    const toDate = isoDatePT(now);
    const leadPath = path.join(root, 'leads.json');
    const hyrosCache = migrateCache(readJson(leadPath, { leads: [] }));
    const knownLeads = hyrosCache.leads.filter(lead => lead.fetchedAt);

    const earlyPath = path.join(root, 'early.json');
    const earlyDoc = readJson(earlyPath, { series: {}, history: [] });
    const owners = attributionIndex(meta.ads, [...meta.adsets, ...(totals.adsets || [])]);
    const d3Credits = creditsForWindow(knownLeads, windows.d3, owners);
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
    const accountIds = [...new Set(meta.campaigns.map(row => row.accountId).filter(Boolean))];
    const accountOfCampaign = new Map(meta.campaigns.map(row => [row.id, row.accountId]));
    let native;
    const reports = hyrosClient ? null : nativeLeads({ windows, sets: [...totals.adsets, ...meta.adsets], ads: meta.ads });
    let hyrosError = null;
    let hyrosCalls = 0;

    let hyrosState = hyrosSummary({}, { ...(hyrosCache.list || {}), complete: false });
    const publish = (leadRows, statuses, list, final = false) => {
      hyrosState = reportStatus(native, hyrosSummary(statuses, list), now.toISOString());
      const stateTotals = computeStateTotals({ native, totals, active: meta, leads: leadRows, windows, now, hyros: statuses });
      const dashboard = assembleDashboard({
        reviews: stateReviews(stateTotals, hyrosState, config.goals), evidence: study.evidence, campaignTotals: stateTotals.campaigns,
        native, config, owners, campaigns: meta.campaigns, adsets: meta.adsets, ads: meta.ads, leads: leadRows,
        revenueByAd: {}, early: series, earlyHistory: history, budgetHistory: recentBudgets,
        creatives, folderUrl: driveFolderUrl(drive.folderId), now, windows,
      });
      dashboard.unavailableAccounts = decision.notes;
      dashboard.stateTotals = stateTotals;
      dashboard.accountCounts = meta.accountCounts || {};
      // Display-only FB custom-conversion leads (TX/FL; CA is website-leads-only and gets a label, no FB numbers). Runs after every call above is made and
      // only adds fbcc fields; nothing that decides Kill/Watch/Scale/Keep reads them.
      attachFbcc(dashboard, { adsets: meta.adsets, totals });
      dashboard.attribution = {
        mode: !final ? 'pending' : native?.sets.size ? 'native' : 'reconstructed',
        sets: meta.adsets.filter(row => native?.sets.has(row.id)).length, totalSets: meta.adsets.length,
        ads: meta.ads.filter(row => native?.ads.has(row.id)).length, totalAds: meta.ads.length,
      };
      dashboard.hyros = native?.sets.size
        ? { ...hyrosState, backup: { ...hyrosState.backup, byAccount: statuses } }
        : { byAccount: statuses, ...hyrosState };
      // Leads not tied to an account yet ('*') may belong to any row, so a row is only
      // ready when its account and '*' are both ready.
      const starReady = !statuses[UNCLASSIFIED] || statuses[UNCLASSIFIED].status === 'ready';
      for (const row of dashboard.adsets) {
        const accountId = accountOfCampaign.get(row.campaignId) || '';
        row.accountId = accountId;
        const own = statuses[accountId]?.status || 'pending';
        if (native?.sets.size) row.hyrosStatus = native.sets.has(row.id) ? 'ready' : 'partial';
        else row.hyrosStatus = own === 'ready' && (!starReady || !hyrosState.listComplete) ? 'partial' : own;
      }
      addReviewHistory(dashboard, previousDash);
      dashboard.recoveryStudy = study;
      if (!previousStudy) dashboard.studyUnavailable = true;
      if (final && previousStudy) {
        try {
          const updated = advanceStudy(previousStudy, {dashboard,meta,leads:leadRows,owners,now,
            changes:hypotheses?.observedChanges, reliable:!!hypotheses && !hypotheses.lookupFailed?.length});
          writeJson(studyFile, updated);
          dashboard.recoveryStudy = summarize(updated.episodes, now.getTime());
        } catch (error) {
          console.error('[mva] recovery study skipped:', publicError(error.message));
          dashboard.studyUnavailable = true;
        }
      }
      const readyRows = dashboard.adsets.filter(row => row.hyrosStatus === 'ready');
      if (final && readyRows.length) {
        const audit = applyAudit(readJson(path.join(root, 'audit.json'), { calls: [] }), readyRows, now);
        writeJson(path.join(root, 'audit.json'), audit);
      }
      if (final && hyrosState.complete && stateTotals.complete && !decision.notes.length) {
        try {
          dashboard.health=health(dashboard,previousDash,now);
          const file=path.join(root,'daily-research.json');
          const {history,report}=research(readJson(file,null),dashboard,readJson(path.join(root,'audit.json'),{}).calls || [],now);
          writeJson(file,history);
          dashboard.research=report;
          console.log('[mva] health ready',JSON.stringify({states:dashboard.health.states.length,replay:Object.keys(report.replay).length,alerts:dashboard.adsets.filter(r=>r.guidance?.urgent).length}));
        } catch (err) {console.error('[mva] health skipped',publicError(err.message));}
      }
      if (final || !reports || !previousDash?.ready) writeJson(path.join(root, 'dashboard.json'), dashboard);
      return dashboard;
    };

    const pending = Object.fromEntries([...accountIds, UNCLASSIFIED].map(id => [id, { status: 'pending', calls: 0, pending: 0 }]));
    let dashboard = publish(knownLeads, pending, { ...(hyrosCache.list || {}), complete: false });
    console.log(`[mva] meta published: ${dashboard.adsets.length} ad sets; Hyros pending`);

    // Hypotheses: log changes made in Meta since the last refresh that have no feedback note.
    // Read-only over the dashboard, so it never changes a call; its own small Meta budget (status
    // lookups for ids that left the active set) so it cannot starve the main pull. Never blocks.
    let hypotheses = null;
    try {
      hypotheses = await detectHypotheses({
        root, meta, previousDash, dashboard, now, goals: config.goals || {}, token: readToken(),
        client: hypothesesClient || createMetaClient({ token: readToken(), callCap: 6, perAccountBudget: 2 }),
      });
      console.log(`[mva] hypotheses: ${hypotheses.initialized ? 'state initialized' : `${hypotheses.changes} changes, ${hypotheses.added} confirmed silent, ${hypotheses.pending} pending, ${hypotheses.reverted} reverted`}`);
    } catch (error) {
      console.error(`[mva] hypotheses skipped: ${publicError(error.message)}`);
    }

    try {
      const hy = hyrosClient || createHyrosClient({ callCap: hyrosCfg.cycleCap });
      const ordered = orderBySpend(accountIds, meta.adsets);
      const result = await advanceHyros({
        client: hy, accounts: ordered, index: buildIdIndex(meta.ads, [...meta.adsets, ...totals.adsets], [...meta.campaigns, ...totals.campaigns]),
        cache: hyrosCache, now, fromDate, toDate,
        listBudget: hyrosCfg.listPages, accountBudget: hyrosCfg.accountClicks, cycleCap: hyrosCfg.cycleCap,
        refetchDays: hyrosCfg.refetchYoungerThanDays, recheckHours: hyrosCfg.recheckHours,
        onProgress: (next) => {
          writeJson(leadPath, next.cache);
          if (!reports) dashboard = publish(next.cache.leads.filter(lead => lead.fetchedAt), next.statuses, next.list);
        },
      });
      native = await reports;
      hyrosCalls = result.calls + (native?.calls || 0);
      writeJson(leadPath, result.cache);
      dashboard = publish(result.cache.leads.filter(lead => lead.fetchedAt), result.statuses, result.list, true);
      const summary = [...ordered, UNCLASSIFIED].map(id => `${id}=${result.statuses[id]?.status || 'pending'}:${result.statuses[id]?.calls || 0}/${result.statuses[id]?.pending || 0}`).join(' ');
      console.log(`[mva] hyros calls=${result.calls} list=${result.list.complete ? 'complete' : 'incomplete'}:${result.list.pages}p/${result.list.listed} ${summary}${result.list.error ? ` listError=${result.list.error}` : ''}${result.list.clickError ? ` clickError=${result.list.clickError}` : ''}`);
    } catch (error) {
      await reports;
      hyrosError = publicError(error.message);
      console.error(`[mva] hyros partial: ${hyrosError}`);
    }

    pruneOlderThan(path.join(root, 'snapshots'), 8 * 24 * 3600 * 1000, now.getTime());
    const status = {
      ok: true, at: now.toISOString(), calls: { meta: client.calls ? client.calls() : meta.calls, hyros: hyrosCalls },
      adsets: dashboard.adsets.length, unavailable: decision.notes, hyrosError, error: null,
      hyros: hyrosState, attribution: dashboard.attribution,
      hypotheses: hypotheses ? { added: hypotheses.added || 0, changes: hypotheses.changes || 0, initialized: Boolean(hypotheses.initialized) } : null,
    };
    writeJson(statusPath, status);
    progress.lastError = null;
    const counts = {};
    for (const row of dashboard.adsets) {
      const label = row.hyrosStatus === 'ready' ? row.action : 'pending';
      counts[label] = (counts[label] || 0) + 1;
    }
    console.log('[mva] state study', JSON.stringify({pending:dashboard.recoveryStudy?.pending, adjusted:dashboard.adsets.filter(r=>r.stateAdjusted).length, tiers:Object.values(dashboard.stateReviews || {}).map(r=>[r.state,r.tier])}));
    console.log(`[mva] recommendations ${dashboard.ruleVersion} ${JSON.stringify(counts)}`);
    console.log(`[mva] refresh finished: ${dashboard.adsets.length} ad sets${hyrosError ? `; Hyros partial: ${hyrosError}` : ''}`);
    return status;
  } catch (error) {
    const message = publicError(error.message);
    console.error(`[mva] refresh failed: ${message}`);
    progress.lastError = message;
    const status = { ok: false, at: now.toISOString(), error: message };
    try { writeJson(statusPath, status); } catch { /* status is best-effort */ }
    return status;
  } finally {
    progress.finishedAt = new Date().toISOString();
    running = false;
  }
}

export function refreshRunning() {
  return running;
}

// { running, startedAt, finishedAt, lastError } of the latest run in this process.
export function refreshProgress() {
  return { running, ...progress };
}
