import { RULE_VERSION } from './actions.js';
const DAY = 24 * 60 * 60 * 1000;
const HORIZONS = [['d1', 1], ['d3', 3], ['d7', 7]];

export function outcomeMatches(prediction, outcome) {
  if (prediction.action === 'Cut 20%') return null; // No validated outcome criterion yet.
  if (!outcome) return false;
  if (prediction.action === 'Kill') {
    const off = /PAUSED|ARCHIVED|DELETED/i.test(outcome.status || '');
    return off || outcome.action === 'Kill';
  }
  if (prediction.action.startsWith('Scale')) {
    if (prediction.inputs?.goal == null) return outcome.action.startsWith('Scale') || outcome.action === 'Keep';
    const cpl = ['v2.7-5d','v2.8-state','v2.9-health',RULE_VERSION].includes(prediction.version) ? outcome.cpl5d : outcome.cpl3d;
    return cpl != null && cpl <= prediction.inputs.goal;
  }
  if (prediction.action === 'Keep') return outcome.action === 'Keep' || outcome.action.startsWith('Scale');
  if (prediction.action === 'Watch') return outcome.action !== 'Watch';
  return false;
}

function inputsOf(row) {
  return {
    rule: row.rule, proven: row.proven,
    stateReview: row.stateReview, baseAction: row.baseAction,
    spend3d: row.windows.d3.spend,
    leads3d: row.windows.d3.hyrosLeads,
    cpl3d: row.windows.d3.cpl,
    cpl5d: row.windows.d5.cpl,
    cpm3d: row.cpm,
    uniqueClicks3d: row.windows.d3.uniqueClicks,
    goal: row.goal,
    status: row.status,
    spend5d: row.windows.d5.spend,
    leads5d: row.windows.d5.hyrosLeads,
    spend30d: row.windows.d30.spend,
    leads30d: row.windows.d30.hyrosLeads,
    metaLeads3d: row.windows.d3.metaLeads,
    reason: row.reason,
  };
}

function outcomeOf(row) {
  return {
    action: row.action,
    status: row.status,
    cpl3d: row.windows.d3.cpl,
    cpl5d: row.windows.d5.cpl,
    spend3d: row.windows.d3.spend,
    leads3d: row.windows.d3.hyrosLeads,
  };
}

export function accuracyByAction(calls) {
  const out = {};
  for (const action of ['Kill', 'Cut 20%', 'Watch', 'Scale hard', 'Scale', 'Keep']) {
    out[action] = { d1: { resolved: 0, matched: 0, rate: null }, d3: { resolved: 0, matched: 0, rate: null }, d7: { resolved: 0, matched: 0, rate: null } };
  }
  for (const call of calls || []) {
    const bucket = out[call.action];
    if (!bucket) continue;
    for (const [key] of HORIZONS) {
      const slot = call.outcomes?.[key];
      if (slot?.match == null) continue;
      bucket[key].resolved += 1;
      if (slot.match) bucket[key].matched += 1;
    }
  }
  for (const action of Object.keys(out)) {
    for (const key of ['d1', 'd3', 'd7']) {
      const slot = out[action][key];
      slot.rate = slot.resolved ? slot.matched / slot.resolved : null;
    }
  }
  return out;
}

// Report observed outcomes separately from the original action-match metric.
// An absent ad set has no observed CPL and must not be treated as a success.
export function branchStudy(calls) {
  const groups = new Map();
  for (const call of calls) {
    if (call.version !== RULE_VERSION) continue;
    const key = call.action + ' / ' + call.inputs.rule;
    if (!groups.has(key)) groups.set(key, { key, calls: 0, observed: 0, onGoal: 0, kills: 0, watches: 0 });
    const group = groups.get(key);
    group.calls++;
    const next = call.outcomes?.d7;
    if (!next) continue;
    group.observed++;
    if (next.cpl5d != null && next.cpl5d <= call.inputs.goal) group.onGoal++;
    if (next.action === 'Kill') group.kills++;
    if (next.action === 'Watch') group.watches++;
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function applyAudit(previous, rows, now = new Date()) {
  const calls = Array.isArray(previous?.calls) ? previous.calls.map(call => ({ ...call, outcomes: { ...call.outcomes } })) : [];
  const byId = new Map(rows.map(row => [row.id, row]));
  const at = now.getTime();
  for (const call of calls) {
    const row = byId.get(call.entityId);
    if (!row) continue;
    const age = at - new Date(call.predictedAt).getTime();
    for (const [key, days] of HORIZONS) {
      if (call.outcomes[key] || age < days * DAY) continue;
      const outcome = outcomeOf(row);
      call.outcomes[key] = { ...outcome, at: now.toISOString(), match: outcomeMatches(call, outcome) };
    }
  }
  for (const row of rows) {
    const last = [...calls].reverse().find(call => call.entityId === row.id);
    if (last && last.action === row.action && last.version === row.version && last.inputs?.rule === row.rule) continue;
    calls.push({
      id: `pred_${row.id}_${at}`,
      entityType: 'adset',
      entityId: row.id,
      name: row.name,
      state: row.state,
      campaignId: row.campaignId,
      predictedAt: now.toISOString(),
      version: row.version,
      action: row.action,
      inputs: inputsOf(row),
      outcomes: { d1: null, d3: null, d7: null },
    });
  }
  const cutoff = at - 45 * DAY;
  const kept = calls.filter(call => new Date(call.predictedAt).getTime() >= cutoff);
  return { version: RULE_VERSION, calls: kept, study: branchStudy(kept), accuracy: accuracyByAction(kept.filter(call => call.version === rows[0]?.version)) };
}
