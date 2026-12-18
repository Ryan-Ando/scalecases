import {leadWatch,watchDecision} from './leadWatch.js';
import { adjustForState } from './stateReview.js';
import { pacificClock } from './time.js';
import { RULE_VERSION, evaluate, sopFindings, sortRows } from './actions.js';
import { extractBrand, extractState, creativeKey } from './creatives.js';
import { baselineMedians, ctrDecay, flagBaseline, summarizeSeries } from './earlyLife.js';
import { attributionIndex, adsetCredits, countCredits, creditsForWindow } from './leads.js';

const WINDOWS = ['d3', 'd5', 'd14', 'd30'];

function blank() {
  return { spend: 0, impressions: 0, uniqueClicks: null, clicks: 0, metaLeads: 0, videoViews: null, hyrosLeads: 0 };
}

function derive(raw = {}) {
  const spend = Number(raw.spend) || 0;
  const impressions = Number(raw.impressions) || 0;
  const uniqueClicks = raw.uniqueClicks == null ? null : Number(raw.uniqueClicks) || 0;
  const clicks = Number(raw.clicks) || 0;
  const metaLeads = Number(raw.metaLeads) || 0;
  const hyrosLeads = Number(raw.hyrosLeads) || 0;
  const videoViews = raw.videoViews == null ? null : Number(raw.videoViews) || 0;
  return {
    spend, impressions, uniqueClicks, clicks, metaLeads, hyrosLeads, videoViews, landing:raw.landing ?? null,
    cpm: impressions > 0 ? (spend / impressions) * 1000 : null,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : null,
    cpulc: uniqueClicks > 0 ? spend / uniqueClicks : null,
    cpl: hyrosLeads > 0 ? spend / hyrosLeads : null,
    hookRate: videoViews == null || impressions <= 0 ? null : videoViews / impressions,
    cvr: uniqueClicks > 0 ? hyrosLeads / uniqueClicks : null,
  };
}

function mismatch(hyrosLeads, metaLeads, spend, config) {
  if (spend < config.mismatch.minSpend) return null;
  const hy = Number(hyrosLeads) || 0;
  const meta = Number(metaLeads) || 0;
  if (hy === meta) return null;
  if (hy === 0 || meta === 0) return { hyrosLeads: hy, metaLeads: meta, spend, reason: 'one side is zero' };
  const ratio = Math.max(hy, meta) / Math.min(hy, meta);
  if (ratio >= config.mismatch.leadRatio) return { hyrosLeads: hy, metaLeads: meta, spend, ratio, reason: 'lead counts diverge' };
  return null;
}

function budgetContext(campaign, history, now, config) {
  const budget = campaign?.dailyBudget == null ? null : Number(campaign.dailyBudget) || 0;
  const rows = (history || []).filter(item => item.campaignId === campaign?.id && item.dailyBudget != null)
    .slice()
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  const ms = now.getTime();
  const within = (iso, hours) => iso && ms - new Date(iso).getTime() <= hours * 3600 * 1000 && ms >= new Date(iso).getTime();
  let breach = null;
  let recent = null;
  for (let i = 1; i < rows.length; i++) {
    const prev = Number(rows[i - 1].dailyBudget) || 0;
    const next = Number(rows[i].dailyBudget) || 0;
    if (prev <= 0 || next === prev) continue;
    const pct = Math.abs(next - prev) / prev;
    if (pct > config.rules.cbo.maxBudgetChange && within(rows[i].at, config.rules.cbo.budgetWindowDays * 24)) {
      breach = { from: prev, to: next, pct, at: rows[i].at };
    }
    if (within(rows[i].at, 48) && pct > 0) {
      recent = { confirmed: true, at: rows[i].at, from: prev, to: next, pct, detail: `Budget ${Math.round(prev)} → ${Math.round(next)}.` };
    }
  }
  let window = 'unknown';
  if (recent || (breach && within(breach.at, 48))) window = 'closed';
  else if (campaign?.updatedTime && within(campaign.updatedTime, 48)) {
    window = 'closed';
    recent = recent || { confirmed: false, at: campaign.updatedTime, detail: `Campaign updated ${campaign.updatedTime}.` };
  } else if (campaign?.updatedTime || rows.length) window = 'open';
  return { budget, window, updatedTime: campaign?.updatedTime || null, breach, recent };
}

function publicWindow(derived) {
  return {
    spend: derived.spend, clicks:derived.clicks, impressions:derived.impressions, landing:derived.landing,
    hyrosLeads: derived.hyrosLeads,
    metaLeads: derived.metaLeads,
    uniqueClicks: derived.uniqueClicks,
    cpl: derived.cpl,
    cpm: derived.cpm,
    cpulc: derived.cpulc,
    ctr: derived.ctr,
    hookRate: derived.hookRate,
  };
}

export function overallCpl(adsets) {
  const out = {};
  for (const key of ['d5', 'd3', 'd30']) {
    const spend = adsets.reduce((sum, row) => sum + (row.windows[key]?.spend || 0), 0);
    const leads = adsets.reduce((sum, row) => sum + (row.windows[key]?.hyrosLeads || 0), 0);
    out[key] = { spend, hyrosLeads: leads, cpl: leads > 0 ? spend / leads : null };
  }
  return out;
}

export function assembleDashboard({ native, config, reviews = {}, evidence = {}, campaignTotals = {}, owners, campaigns = [], adsets = [], ads = [], leads = [], revenueByAd = {}, early = {}, earlyHistory = [], budgetHistory = [], creatives = {}, folderUrl = null, now = new Date(), windows }) {
  const campaignById = new Map(campaigns.map(campaign => [campaign.id, campaign]));
  const adsBySet = new Map();
  const index = owners || attributionIndex(ads, adsets);
  for (const ad of ads) {
    if (!adsBySet.has(ad.adsetId)) adsBySet.set(ad.adsetId, []);
    adsBySet.get(ad.adsetId).push(ad);
  }
  const credits = {};
  for (const key of WINDOWS) credits[key] = creditsForWindow(leads, windows[key], index);

  const shapedAds = ads.map(ad => {
    const campaign = campaignById.get(ad.campaignId) || {};
    const state = ad.state || extractState(campaign.name || ad.campaignName || '');
    const metrics = {};
    for (const key of WINDOWS) {
      const raw = { ...(ad.metrics?.[key] || blank()) };
      raw.hyrosLeads = native?.ads.get(ad.id)?.[key] ?? countCredits(credits[key], { adId: ad.id });
      metrics[key] = derive(raw);
    }
    const summary = summarizeSeries(early[ad.id]);
    const ageHours = ad.createdTime ? (now.getTime() - new Date(ad.createdTime).getTime()) / 3600000 : null;
    const medians = baselineMedians(earlyHistory, {
      adId: ad.id, state, creativeKey: creativeKey(ad.name), minSamples: config.baseline.minSamples,
    });
    const showBaseline = summary && ageHours != null && ageHours >= config.baseline.minHours && ageHours <= config.baseline.showForHours;
    const baselineFlags = showBaseline ? flagBaseline(summary, medians, config) : [];
    const revenue = revenueByAd[ad.id] || {};
    const leadGap = mismatch(metrics.d3.hyrosLeads, metrics.d3.metaLeads, metrics.d3.spend, config);
    return {
      id: ad.id,
      name: ad.name,
      adsetId: ad.adsetId,
      campaignId: ad.campaignId,
      state,
      status: ad.effectiveStatus || ad.status || '',
      createdTime: ad.createdTime || null,
      creativeKey: creativeKey(ad.name),
      thumbnailUrl: ad.thumbnailUrl || null,
      creative: creatives[ad.id] || { matched: false, url: folderUrl, fileId: null },
      windows: {
        d5: publicWindow(metrics.d5),
        d3: publicWindow(metrics.d3),
        d30: publicWindow(metrics.d30),
      },
      hookRate: metrics.d3.hookRate,
      ctrDecay: ctrDecay(early[ad.id]),
      sparkline: early[ad.id] || [],
      early: summary,
      baselineFlags,
      hyrosRevenue: revenue.revenue == null ? null : Number(revenue.revenue) || 0,
      leadMismatch: leadGap,
      metrics,
    };
  });

  const hour = pacificClock(now).hour;
  const prior = windows.complete && creditsForWindow(leads, windows.complete, index);
  const decisions = adsets.map(adset => {
    const campaign = campaignById.get(adset.campaignId) || {};
    const name = campaign.name || adset.campaignName || '';
    const state = extractState(name);
    const childIds = (adsBySet.get(adset.id) || []).map(ad => ad.id);
    const metrics = {};
    for (const key of WINDOWS) {
      const raw = { ...(adset.metrics?.[key] || blank()) };
      raw.hyrosLeads = native?.sets.get(adset.id)?.[key] ?? adsetCredits(credits[key], adset.id, childIds);
      metrics[key] = derive(raw);
    }
    const complete = prior && adset.metrics?.complete ? {
      spend: adset.metrics.complete.spend,
      hyrosLeads: native?.sets.get(adset.id)?.complete ?? adsetCredits(prior, adset.id, childIds),
    } : null;
    const inputs = {
      d3: adset.metrics?.d3?.spend != null ? metrics.d3 : null,
      d5: adset.metrics?.d5?.spend != null ? metrics.d5 : null,
      d30: adset.metrics?.d30 ? metrics.d30 : null, complete, hour,
      ageDays: adset.createdTime ? (now - Date.parse(adset.createdTime)) / 86400000 : null,
    };
    const stateReview = reviews[state];
    const cbo = Number(campaign.dailyBudget) > 0 || Number(campaign.lifetimeBudget) > 0;
    const original = adjustForState(evaluate(inputs, state, config), inputs, stateReview, campaignTotals[adset.campaignId], cbo, evidence);
    const timing=leadWatch(native?.sets.get(adset.id),adset.metrics||{},windows?.d5?.end,original.goal);
    const decision=watchDecision(original,timing);
    return { adset, campaign, state, childIds, metrics, decision, timing, stateReview, complete, name };
  });

  const byCampaign = new Map();
  for (const row of decisions) {
    if (!byCampaign.has(row.adset.campaignId)) byCampaign.set(row.adset.campaignId, []);
    byCampaign.get(row.adset.campaignId).push(row);
  }

  const rows = decisions.map(row => {
    const mates = byCampaign.get(row.adset.campaignId) || [];
    const cbo = Number(row.campaign.dailyBudget) > 0 || Number(row.campaign.lifetimeBudget) > 0;
    const campaignSpend = mates.reduce((sum, item) => sum + item.metrics.d3.spend, 0);
    const topSpend = Math.max(0, ...mates.map(item => item.metrics.d3.spend));
    const moneyCtx = budgetContext(row.campaign, budgetHistory, now, config);
    const childAds = shapedAds.filter(ad => ad.adsetId === row.adset.id);
    const revenue = childAds.reduce((sum, ad) => sum + (ad.hyrosRevenue || 0), 0);
    const newest = childAds.slice().sort((a, b) => String(b.createdTime || '').localeCompare(String(a.createdTime || '')))[0];
    const leadGap = mismatch(row.metrics.d3.hyrosLeads, row.metrics.d3.metaLeads, row.metrics.d3.spend, config);
    const view = {
      id: row.adset.id,
      name: row.adset.name,
      campaignId: row.adset.campaignId,
      campaignName: row.name,
      brand: extractBrand(row.name),
      state: row.state,
      status: row.adset.effectiveStatus || row.adset.status || '',
      cbo,
      action: row.decision.action,
      reason: row.decision.reason,
      killIds: row.decision.killIds,
      goal: row.decision.goal,
      spend3d: row.metrics.d3.spend,
      leads3d: row.metrics.d3.hyrosLeads,
      cpl3d: row.metrics.d3.cpl,
      cpm3d: row.metrics.d3.cpm,
      ctr3d: row.metrics.d3.ctr,
      cvr3d: row.metrics.d3.cvr,
      spend14: row.metrics.d14.spend,
      leads14: row.metrics.d14.hyrosLeads,
      cpl14: row.metrics.d14.cpl,
      cpm14: row.metrics.d14.cpm,
      ctr14: row.metrics.d14.ctr,
      cvr14: row.metrics.d14.cvr,
      spend30: row.metrics.d30.spend,
      leads30: row.metrics.d30.hyrosLeads,
      cpl30: row.metrics.d30.cpl,
      metaLeads3d: row.metrics.d3.metaLeads,
      kill3: row.decision.action === 'Kill',
      websiteLeads: row.adset.websiteLeads || 0,
    };
    const isTop = topSpend > 0 && row.metrics.d3.spend === topSpend;
    const findings = sopFindings(view, {
      topSpender: isTop,
      spendShare: campaignSpend > 0 ? row.metrics.d3.spend / campaignSpend : 0,
      campaignSpend,
      budget: moneyCtx.budget,
      budgetWindow: moneyCtx.window,
      updatedTime: moneyCtx.updatedTime,
      budgetBreach: isTop ? moneyCtx.breach : null,
      recentBudgetChange: row.decision.action === 'Kill' ? moneyCtx.recent : null,
    }, config);
    return {
      id: row.adset.id,
      leadSource: native?.sets.has(row.adset.id) ? "native" : "reconstructed",
      name: row.adset.name,
      campaignId: row.adset.campaignId,
      campaignName: row.name,
      brand: view.brand,
      state: row.state,
      status: view.status,
      alreadyOff: /PAUSED/i.test(view.status),
      cbo,
      action: row.decision.action,
      reason: row.decision.reason,
      killIds: row.decision.killIds,
      goal: row.decision.goal,
      createdTime: row.adset.createdTime || null,
      dailyBudget: (cbo ? moneyCtx.budget : row.adset.dailyBudget) || null,
      lifetimeBudget: cbo ? row.campaign.lifetimeBudget || null : null,
      budgetWindow: cbo ? moneyCtx.window : null,
      leadWatch:row.timing,
      todaySpend:row.adset.metrics?.today?.spend ?? null, prior3:row.complete,
      stateReview: row.stateReview,
      recoveryKey: row.decision.recoveryKey, recoverySample: row.decision.sample,
      stateAdjusted: !!row.decision.stateAdjusted,
      baseAction: row.decision.baseAction || row.decision.action,
      version: RULE_VERSION,
      rule: row.decision.rule,
      proven: row.decision.proven,
      windows: {
        d5: publicWindow(row.metrics.d5),
        d3: publicWindow(row.metrics.d3),
        d30: publicWindow(row.metrics.d30),
        d14: publicWindow(row.metrics.d14),
      },
      cpm: row.metrics.d3.cpm,
      cpulc: row.metrics.d3.cpulc,
      hookRate: row.metrics.d3.hookRate,
      hyrosRevenue: childAds.some(ad => ad.hyrosRevenue != null) ? revenue : null,
      velocity: row.adset.velocity == null ? null : row.adset.velocity,
      ctrDecay: newest?.ctrDecay ?? null,
      sparkline: newest?.sparkline || [],
      leadMismatch: leadGap,
      scaleCap: row.decision.action.startsWith('Scale') && cbo && moneyCtx.budget
        ? moneyCtx.budget * (1 + config.rules.cbo.maxBudgetChange) : null,
      findings,
      ads: childAds.map(ad => ({
        id: ad.id, leadSource: native?.ads.has(ad.id) ? "native" : "reconstructed", name: ad.name, status: ad.status, createdTime: ad.createdTime,
        windows: ad.windows, hookRate: ad.hookRate, ctrDecay: ad.ctrDecay, sparkline: ad.sparkline,
        hyrosRevenue: ad.hyrosRevenue, leadMismatch: ad.leadMismatch, baselineFlags: ad.baselineFlags,
        early: ad.early, creative: ad.creative, thumbnailUrl: ad.thumbnailUrl, state: ad.state,
      })),
    };
  });

  const sorted = sortRows(rows);
  const contradictions = sorted.flatMap(row => row.findings);
  const baselineFlags = shapedAds.flatMap(ad => ad.baselineFlags.map(flag => ({ ...flag, adId: ad.id, name: ad.name, state: ad.state })));
  return {
    ready: true,
    goals: config.goals,
    stateReviews: reviews,
    ruleVersion: RULE_VERSION,
    generatedAt: now.toISOString(),
    timezone: config.timezone,
    windows,
    rulesConfirmed: {
      watch: config.watch.confirmed === true,
      scale: config.scale.confirmed === true,
      baseline: config.baseline.confirmed === true,
    },
    sop: { source: config.sop.source, url: config.sop.url, drivesAction: false, rules: config.sop.rules.length },
    adsets: sorted,
    overall: overallCpl(sorted),
    contradictions,
    baselineFlags,
    folderUrl,
  };
}
