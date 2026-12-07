const DAY = 24 * 60 * 60 * 1000;
const HORIZONS = [['d1', 1], ['d3', 3], ['d7', 7]];

export function outcomeMatches(prediction, outcome) {
  if (!outcome) return false;
  if (prediction.action === 'Kill') {
    const off = /PAUSED|ARCHIVED|DELETED/i.test(outcome.status || '');
    return off || outcome.action === 'Kill';
  }
  if (prediction.action === 'Scale') {
    if (prediction.inputs?.goal == null) return outcome.action === 'Scale' || outcome.action === 'Keep';
    return outcome.cpl3d != null && outcome.cpl3d <= prediction.inputs.goal;
  }
  if (prediction.action === 'Keep') return outcome.action === 'Keep' || outcome.action === 'Scale';
  if (prediction.action === 'Watch') return outcome.action !== 'Watch';
  return false;
}

function inputsOf(row) {
  return {
    spend3d: row.windows.d3.spend,
    leads3d: row.windows.d3.hyrosLeads,
    cpl3d: row.windows.d3.cpl,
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
    spend3d: row.windows.d3.spend,
    leads3d: row.windows.d3.hyrosLeads,
  };
}

export function accuracyByAction(calls) {
  const out = {};
  for (const action of ['Kill', 'Watch', 'Scale', 'Keep']) {
    out[action] = { d1: { resolved: 0, matched: 0, rate: null }, d3: { resolved: 0, matched: 0, rate: null }, d7: { resolved: 0, matched: 0, rate: null } };
  }
  for (const call of calls || []) {
    const bucket = out[call.action];
    if (!bucket) continue;
    for (const [key] of HORIZONS) {
      const slot = call.outcomes?.[key];
      if (!slot) continue;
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
    if (last && last.action === row.action) continue;
    calls.push({
      id: `pred_${row.id}_${at}`,
      entityType: 'adset',
      entityId: row.id,
      name: row.name,
      state: row.state,
      campaignId: row.campaignId,
      predictedAt: now.toISOString(),
      action: row.action,
      inputs: inputsOf(row),
      outcomes: { d1: null, d3: null, d7: null },
    });
  }
  const cutoff = at - 45 * DAY;
  const kept = calls.filter(call => new Date(call.predictedAt).getTime() >= cutoff);
  return { calls: kept, accuracy: accuracyByAction(kept) };
}
