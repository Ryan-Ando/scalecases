import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { evaluate, sopFindings } from '../mva/actions.js';
import { applyAudit } from '../mva/audit.js';
import { flagBaseline, median } from '../mva/earlyLife.js';
import { assembleDashboard, overallCpl } from '../mva/metrics.js';
import { allWindows } from '../mva/time.js';

const config = JSON.parse(fs.readFileSync(new URL('../mva/config.default.json', import.meta.url)));

function metrics(spend, leads, extra = {}) {
  return {
    spend, leads,
    uniqueClicks: extra.uniqueClicks === undefined ? 8 : extra.uniqueClicks,
    impressions: extra.impressions === undefined ? 10000 : extra.impressions,
    cpm: extra.cpm,
  };
}

function row(partial) {
  return {
    id: 's1', name: 'Set', state: 'CA', status: 'ACTIVE', action: 'Keep', killIds: [],
    goal: 300, spend3d: 0, leads3d: 0, cpl3d: null, cpm3d: 20, ctr3d: 1, cvr3d: 0.1,
    spend14: 0, leads14: 0, cpl14: null, cpm14: 20, ctr14: 1, cvr14: 0.1,
    spend30: 0, leads30: 0, cpl30: null, metaLeads3d: 0, metaWould: 'Keep',
    kill3: false, kill14: false, websiteLeads: 0, cbo: false, ...partial,
  };
}

test('config keeps the confirmed flags off and stores the SOP source', () => {
  assert.equal(config.decisionWindow, 'd3');
  assert.equal(config.watch.confirmed, false);
  assert.equal(config.scale.confirmed, false);
  assert.equal(config.baseline.confirmed, false);
  assert.equal(config.audit.confirmed, false);
  assert.equal(config.sop.drivesAction, false);
  assert.equal(config.sop.url, 'https://doc.clickup.com/9014267895/d/h/8cmnkzq-25514/a4e4ca6e1ffdd68');
  assert.deepEqual(config.sop.rules.map(rule => rule.id), ['SOP-1', 'SOP-2', 'SOP-3', 'SOP-4', 'SOP-5', 'SOP-6', 'SOP-7', 'SOP-8', 'SOP-9', 'SOP-10']);
  assert.deepEqual(config.goals, { CA: 300, FL: 150, TX: 400, WA: 350 });
});

test('v2.6 state lines, grace and advisory metrics', () => {
  for (const [state, goal] of Object.entries({ ...config.goals, NV: 300 })) {
    const score = (spend, leads) => evaluate(metrics(spend, leads, { cpm: 800, uniqueClicks: 0 }), state, config).action;
    assert.equal(score(goal - 50, 0), 'Kill');
    assert.equal(score(goal - 51, 0), 'Watch');
    assert.equal(score(goal * 0.6 - 1, 0), 'Keep');
    assert.equal(score(goal, 1), 'Keep');
    assert.equal(score(goal + 50, 1), 'Watch');
    assert.equal(score(goal + 51, 1), 'Kill');
    assert.equal(score(goal * 1.8, 3), 'Scale hard');
  }
});

test('v2.6 confirmation, proven thresholds and morning guard precedence', () => {
  const w = (spend, hyrosLeads) => ({ spend, hyrosLeads });
  const score = (spend, leads, extra) => evaluate({ spend, leads, ...extra }, 'CA', config);
  const proven = { ageDays: 7, d30: w(900, 3) };
  assert.equal(score(675, 3, proven).action, 'Scale');
  assert.equal(score(675, 3).action, 'Keep');
  assert.equal(score(450, 2, { d5: w(675, 3) }).rule, '7b');
  assert.equal(score(1800, 5, { d5: w(1800, 5), hour: 9, complete: w(0, 0) }).action, 'Cut 20%');
  assert.equal(score(449, 0, proven).action, 'Watch');
  assert.equal(score(450, 0, proven).action, 'Kill');
  assert.equal(score(600, 1, proven).action, 'Watch');
  assert.equal(score(601, 1, proven).action, 'Kill');
  assert.equal(score(701, 2, proven).action, 'Kill');
  assert.equal(score(400, 0, { ...proven, ageDays: 6 }).action, 'Kill');
  assert.equal(score(450, 0, { ...proven, d5: w(600, 2) }).rule, '4b');
  assert.equal(score(400, 1, { d5: w(700, 2) }).rule, '3b');
  assert.equal(score(400, 1, { hour: 12, complete: w(249, 0) }).rule, '5');
  assert.equal(score(400, 1, { hour: 13, complete: w(249, 0) }).action, 'Kill');
  assert.match(score(400, 1, { hour: 12 }).reason, /unchecked/);
  assert.equal(score(400, 1, { hour: 12, complete: w(250, 0) }).action, 'Kill');
});

test('SOP findings do not change the action', () => {
  const decision = evaluate(metrics(160, 0), 'FL', config);
  const findings = sopFindings(row({
    action: decision.action, killIds: decision.killIds, state: 'FL', goal: 150,
    spend3d: 160, leads3d: 0, kill3: true, kill14: false,
  }), {}, config);
  assert.equal(decision.action, 'Kill');
  assert.equal(findings.find(item => item.id === 'SOP-1').sopSays, 'SOP says wait');
  assert.equal(evaluate(metrics(260, 0), 'CA', config).action, 'Kill');
  assert.equal(sopFindings(row({
    action: 'Kill', killIds: ['state-zero-leads'], spend3d: 260, leads3d: 0, kill3: true, kill14: true,
  }), {}, config).some(item => item.id === 'SOP-1'), false);
});

test('SOP checkers cover the prior without driving the action', () => {
  const top = sopFindings(row({ action: 'Kill', killIds: ['state-cpl'], cbo: true, spend3d: 800, leads3d: 2, cpl3d: 400, kill3: true, kill14: true }), {
    topSpender: true, spendShare: 0.62, campaignSpend: 1290,
  }, config);
  assert.equal(top.find(item => item.id === 'SOP-3').numbers.spendShare, 0.62);

  const winner = sopFindings(row({
    action: 'Kill', killIds: ['state-cpl'], spend3d: 400, leads3d: 1, goal: 300,
    leads14: 10, cpl14: 280, leads30: 40, cpl30: 290, kill3: true, kill14: false,
  }), {}, config);
  assert.ok(winner.some(item => item.id === 'SOP-4'));
  assert.ok(winner.some(item => item.id === 'SOP-2' && item.kind === 'disagreement'));

  const questioned = sopFindings(row({ action: 'Keep', kill3: false, kill14: true, spend14: 900, leads14: 1, cpl14: 900 }), {}, config);
  assert.equal(questioned.find(item => item.id === 'SOP-2').kind, 'data-questions-rule');

  const cpm = sopFindings(row({
    action: 'Kill', killIds: ['state-cpl'], spend3d: 500, cpm3d: 140, cpm14: 100, ctr3d: 1, ctr14: 1, cvr3d: 0.2, cvr14: 0.2,
  }), {}, config);
  assert.equal(cpm.find(item => item.id === 'SOP-5').sopSays, 'monitor a CPM-driven rise');

  const floor = sopFindings(row({ action: 'Kill', killIds: ['state-zero-leads'], cbo: true, status: 'ACTIVE', spend3d: 300 }), {
    activeAfterKills: 4,
  }, config);
  assert.ok(floor.some(item => item.id === 'SOP-6') === false);

  const scale = sopFindings(row({ action: 'Scale', cbo: true, campaignName: 'LSS - CA' }), {
    budget: 400, budgetWindow: 'closed',
  }, config);
  assert.ok(scale.some(item => item.id === 'SOP-7'));

  const recovery = sopFindings(row({ action: 'Kill', killIds: ['global-cpm'], spend3d: 400 }), {
    recentBudgetChange: { confirmed: true, detail: 'Budget 100 → 400.' },
  }, config);
  assert.ok(recovery.some(item => item.id === 'SOP-8'));

  // TX: CA is website-leads-only and never gets SOP-9 (see the SOP-9 CA test below).
  const sources = sopFindings(row({
    state: 'TX', action: 'Kill', killIds: ['state-zero-leads'], spend3d: 300, leads3d: 0, metaLeads3d: 4, metaWould: 'Keep',
  }), {}, config);
  assert.ok(sources.some(item => item.id === 'SOP-9'));

  const paused = sopFindings(row({ name: 'Old ad', status: 'PAUSED', action: 'Keep' }), {}, config);
  assert.equal(paused.find(item => item.id === 'SOP-10').kind, 'info');
  assert.equal(sopFindings(row({ name: 'Old Relaunch', status: 'PAUSED', action: 'Keep' }), {}, config)
    .some(item => item.id === 'SOP-10'), false);
});

test('early-life baseline flags 1.5x and 0.67x and ignores a thin sample', () => {
  assert.equal(median([1, 9, 3]), 3);
  const summary = { hours: 10, cpm: 90, ctr: 1, cpulc: 4, velocity: 20, leads: 0 };
  const medians = {
    state: { cpm: 40, ctr: 1, cpulc: 4, velocity: 20, leads: 1, samples: 4 },
    creative: { cpm: 40, ctr: 2, cpulc: 4, velocity: 10, leads: 1, samples: 1 },
  };
  const flags = flagBaseline(summary, medians, config);
  assert.ok(flags.some(flag => flag.scope === 'state' && flag.metric === 'cpm' && flag.ratio === 2.25));
  assert.equal(flags.some(flag => flag.scope === 'creative'), false);
  assert.equal(flagBaseline({ ...summary, hours: 5 }, medians, config).length, 0);
});

test('overall CPL is spend divided by Hyros leads across every state', () => {
  const adsets = [
    { windows: { d3: { spend: 300, hyrosLeads: 1 }, d5: { spend: 300, hyrosLeads: 1 }, d30: { spend: 300, hyrosLeads: 1 } } },
    { windows: { d3: { spend: 100, hyrosLeads: 1 }, d5: { spend: 0, hyrosLeads: 0 }, d30: { spend: 100, hyrosLeads: 0 } } },
  ];
  assert.equal(overallCpl(adsets).d3.cpl, 200);
  assert.equal(overallCpl(adsets).d30.cpl, 400);
});

test('dashboard assembly keeps emails out and sorts Kill before Keep', () => {
  const now = new Date('2026-12-07T20:00:00Z');
  const windows = allWindows(now);
  const dashboard = assembleDashboard({
    config, now, windows,
    campaigns: [{ id: 'c', name: 'LSS - CA', dailyBudget: 0 }],
    adsets: [
      { id: 'keep', name: 'Keeper', campaignId: 'c', status: 'ACTIVE', metrics: { d3: { spend: 100, impressions: 5000, uniqueClicks: 10, clicks: 12, metaLeads: 1 }, d5: { spend: 100, uniqueClicks: 10 }, d14: { spend: 100, uniqueClicks: 10 }, d30: { spend: 100, uniqueClicks: 10 } } },
      { id: 'kill', name: 'Spender', campaignId: 'c', status: 'ACTIVE', metrics: { d3: { spend: 260, impressions: 8000, uniqueClicks: 6, clicks: 8, metaLeads: 0 }, d5: { spend: 260, uniqueClicks: 6 }, d14: { spend: 260, uniqueClicks: 6 }, d30: { spend: 400, uniqueClicks: 9 } } },
    ],
    ads: [],
    leads: [{ id: 'person-1', creationDate: '2026-11-02', clicks: [{ date: '2026-12-07', trackedUrl: 'https://x.test/next-steps', adId: '', adsetId: 'keep', facebook: true }] }],
  });
  assert.deepEqual(dashboard.adsets.map(item => item.action), ['Kill', 'Keep']);
  assert.equal(dashboard.adsets[1].windows.d3.hyrosLeads, 1);
  assert.equal(JSON.stringify(dashboard).includes('person-1'), false);
  assert.equal(JSON.stringify(dashboard).includes('stage'), false);
  assert.equal(dashboard.sop.drivesAction, false);
});

test('audit accuracy is counted per action and per horizon', () => {
  const first = applyAudit({ calls: [] }, [{
    id: 's', name: 'Set', state: 'CA', campaignId: 'c', action: 'Kill', status: 'ACTIVE', goal: 300, reason: 'test', cpm: 40,
    windows: { d3: { spend: 300, hyrosLeads: 0, cpl: null, metaLeads: 0, uniqueClicks: 4 }, d5: { spend: 300, hyrosLeads: 0 }, d30: { spend: 300, hyrosLeads: 0 } },
  }], new Date('2026-12-01T18:00:00Z'));
  assert.equal(first.calls.length, 1);
  const later = applyAudit(first, [{
    id: 's', name: 'Set', state: 'CA', campaignId: 'c', action: 'Kill', status: 'PAUSED', goal: 300, reason: 'test', cpm: 40,
    windows: { d3: { spend: 300, hyrosLeads: 0, cpl: null, metaLeads: 0, uniqueClicks: 4 }, d5: { spend: 0, hyrosLeads: 0 }, d30: { spend: 0, hyrosLeads: 0 } },
  }], new Date('2026-12-08T18:00:00Z'));
  assert.equal(later.calls.length, 1);
  assert.equal(later.calls[0].outcomes.d7.match, true);
  assert.equal(later.accuracy.Kill.d7.rate, 1);
  assert.equal(later.accuracy.Scale.d7.resolved, 0);
});

test('SOP-9 Hyros-vs-Meta check skips CA ad sets (website-leads-only); TX still flagged; actions unchanged', () => {
  const mismatch = { action: 'Watch', leads3d: 1, metaLeads3d: 0, metaWould: 'Kill', spend3d: 412 };
  const ca = sopFindings(row({ ...mismatch, state: 'CA', name: '1102-Abd Point BW3 PR-1 - lss ca - 1/2' }), {}, config);
  const tx = sopFindings(row({ ...mismatch, state: 'TX', name: 'TX set' }), {}, config);
  assert.equal(ca.some(item => item.id === 'SOP-9'), false, 'CA gets no SOP-9 flag');
  assert.equal(tx.some(item => item.id === 'SOP-9'), true, 'TX still gets SOP-9');
  // The other SOP-9 branch (website leads in the payload) also skips CA.
  const caWeb = sopFindings(row({ state: 'CA', websiteLeads: 3 }), {}, config);
  const txWeb = sopFindings(row({ state: 'TX', websiteLeads: 3 }), {}, config);
  assert.equal(caWeb.some(item => item.id === 'SOP-9'), false);
  assert.equal(txWeb.some(item => item.id === 'SOP-9'), true);
  // Every other finding on the CA row is the same as on the TX row (only SOP-9 differs).
  const ids = (list) => list.map(item => item.id).filter(id => id !== 'SOP-9');
  assert.deepEqual(ids(ca), ids(tx));
  // sopFindings only returns flags: it never changes the row's action.
  const caRow = row({ ...mismatch, state: 'CA' });
  const before = JSON.stringify(caRow);
  sopFindings(caRow, {}, config);
  assert.equal(JSON.stringify(caRow), before, 'sopFindings does not mutate the row');
  assert.equal(caRow.action, 'Watch');
});

test('morning reviews use prior PT dates and separate audit versions', () => {
  const now = new Date('2026-12-11T20:59:00Z');
  const windows = allWindows(now);
  assert.deepEqual(windows.complete, { start: '2026-12-08', end: '2026-12-10', days: 3 });
  const data = { now, windows, config, adsets: [{
    id: 'a', name: 'a', status: 'ACTIVE', metrics: { d3: { spend: 250 }, complete: { spend: 120 } },
  }] };
  const rows = assembleDashboard(data).adsets;
  assert.equal(rows[0].rule, '5');
  assert.equal(rows[0].action, 'Watch');
  const audit = applyAudit({}, rows, now);
  assert.equal(audit.study[0].observed, 0);
  const next = assembleDashboard({ ...data, now: new Date('2026-12-11T21:00:00Z') }).adsets;
  assert.equal(next[0].action, 'Kill');
  const later = applyAudit(audit, next, new Date('2026-12-18T21:00:00Z'));
  const watch = later.study.find(g => g.key === 'Watch / 5');
  assert.equal(watch.observed, 1);
  assert.equal(watch.kills, 1);
  assert.equal(watch.onGoal, 0);
});
