import { isWebsiteLeadsOnly } from './fbcc.js';

const RANK = { Kill: 0, Watch: 1, Scale: 2, Keep: 3 };

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function money(value) {
  return `$${Math.round(num(value))}`;
}

export function actionRank(action) {
  return RANK[action] ?? 9;
}

export function evaluate(metrics, state, config) {
  const goal = state && config.goals[state] != null ? config.goals[state] : null;
  const spend = num(metrics?.spend);
  const leads = num(metrics?.leads);
  const clicks = metrics?.uniqueClicks == null ? null : num(metrics.uniqueClicks);
  const impressions = num(metrics?.impressions);
  const cpm = metrics?.cpm == null
    ? (impressions > 0 ? (spend / impressions) * 1000 : null)
    : num(metrics.cpm);
  const cpl = leads > 0 ? spend / leads : null;
  const global = config.rules.global;
  const killIds = [];
  const reasons = [];

  if (clicks === 0 && spend >= global.zeroClicksSpend) {
    killIds.push('global-zero-clicks');
    reasons.push(`${money(spend)} spent with 0 link clicks`);
  }
  if (cpm != null && spend > 0 && cpm >= global.cpmKill) {
    killIds.push('global-cpm');
    reasons.push(`CPM ${money(cpm)}`);
  }
  if (leads === 0 && spend >= global.zeroLeadsSpend) {
    killIds.push('global-zero-leads');
    reasons.push(`${money(spend)} spent with 0 Hyros leads`);
  }
  if (goal != null && leads === 0 && config.rules.zeroLeads[state] != null && spend >= config.rules.zeroLeads[state]) {
    killIds.push('state-zero-leads');
    reasons.push(`${money(spend)} spent with 0 Hyros leads (${state} line ${money(config.rules.zeroLeads[state])})`);
  }
  if (goal != null && leads === 1) {
    const line = Math.min(config.rules.oneLead.spendMultiple * goal, config.rules.oneLead.spendCap);
    if (spend >= line) {
      killIds.push('state-one-lead');
      reasons.push(`1 Hyros lead and spend ${money(spend)} is at least ${money(line)}`);
    }
  }
  if (goal != null && leads === 2 && cpl != null && cpl > goal + config.rules.twoLeads.cplBuffer) {
    killIds.push('state-two-leads');
    reasons.push(`2 Hyros leads, CPL ${money(cpl)} is above ${money(goal + config.rules.twoLeads.cplBuffer)}`);
  }
  if (goal != null && leads >= 3 && cpl != null && cpl > goal) {
    killIds.push('state-cpl');
    reasons.push(`${leads} Hyros leads, CPL ${money(cpl)} is above the ${state} goal ${money(goal)}`);
  }

  const base = { goal, cpl, spend, leads, cpm, uniqueClicks: clicks, killIds };
  if (killIds.length) return { action: 'Kill', reason: reasons.join('; '), ...base };

  const scale = config.scale;
  if (goal != null && leads >= scale.minLeads && spend >= Math.max(scale.minSpend, global.scaleMinSpend) && cpl != null && cpl <= goal * scale.maxCplRatioOfGoal) {
    return {
      action: 'Scale',
      reason: `3D CPL ${money(cpl)} is under the ${state} goal ${money(goal)} with ${money(spend)} spend`,
      ...base,
    };
  }

  const watch = [];
  const bands = config.watch;
  if (clicks === 0 && spend >= global.zeroClicksSpend * bands.spendFractionOfKill && spend < global.zeroClicksSpend) {
    watch.push(`0 link clicks and ${money(spend)} is toward ${money(global.zeroClicksSpend)}`);
  }
  if (cpm != null && spend >= bands.cpmMinSpend && cpm >= global.cpmKill * bands.cpmFractionOfKill && cpm < global.cpmKill) {
    watch.push(`CPM ${money(cpm)} is toward ${money(global.cpmKill)}`);
  }
  if (leads === 0) {
    const stateLine = goal != null ? config.rules.zeroLeads[state] : null;
    const line = stateLine != null ? Math.min(stateLine, global.zeroLeadsSpend) : global.zeroLeadsSpend;
    if (spend >= line * bands.spendFractionOfKill && spend < line) {
      watch.push(`0 Hyros leads and ${money(spend)} is toward ${money(line)}`);
    }
  }
  if (goal != null && leads === 1) {
    const line = Math.min(config.rules.oneLead.spendMultiple * goal, config.rules.oneLead.spendCap);
    if (spend >= line * bands.spendFractionOfKill && spend < line) watch.push(`1 Hyros lead and ${money(spend)} is toward ${money(line)}`);
  }
  if (goal != null && leads === 2 && cpl != null) {
    const maxCpl = goal + config.rules.twoLeads.cplBuffer;
    if (cpl > maxCpl * bands.cplFractionOfKill && cpl <= maxCpl) watch.push(`2 Hyros leads, CPL ${money(cpl)} is toward ${money(maxCpl)}`);
  }
  if (goal != null && leads >= 3 && cpl != null && cpl > goal * bands.cplFractionOfKill && cpl <= goal) {
    watch.push(`${leads} Hyros leads, CPL ${money(cpl)} is toward the goal ${money(goal)}`);
  }
  if (watch.length) {
    return { action: 'Watch', reason: watch.join('; '), ...base };
  }
  return {
    action: 'Keep',
    reason: goal == null ? 'No state goal, and the global 3D rules are clear' : 'Inside the 3D rules',
    ...base,
  };
}

function hasRule(config, id) {
  return (config.sop?.rules || []).some(rule => rule.id === id);
}

function finding(row, id, kind, sopSays, text, numbers) {
  return {
    id, kind, sopSays, text, numbers,
    entityId: row.id,
    name: row.name,
    state: row.state,
    action: row.action,
  };
}

function unchanged(current, prior) {
  if (current == null || prior == null || prior === 0) return false;
  const ratio = current / prior;
  return ratio >= 0.85 && ratio <= 1.15;
}

export function sopFindings(row, ctx, config) {
  const out = [];
  const spend = num(row.spend3d);
  const push = (id, kind, sopSays, text, numbers) => {
    if (hasRule(config, id)) out.push(finding(row, id, kind, sopSays, text, numbers));
  };

  if (row.action === 'Kill' && spend < 200 && (row.killIds || []).some(id => ['global-zero-clicks', 'global-zero-leads', 'state-zero-leads', 'global-cpm', 'state-one-lead', 'state-two-leads', 'state-cpl'].includes(id))) {
    push('SOP-1', 'disagreement', 'SOP says wait',
      `SOP says wait. ${row.name} is a Kill at ${money(spend)} spend, under the $200 minimum. Rules: ${(row.killIds || []).join(', ')}.`,
      { spend, killIds: row.killIds });
  }
  if (row.action === 'Scale' && spend < 200) {
    push('SOP-1', 'disagreement', 'SOP says wait',
      `SOP says wait. Scale on ${row.name} at ${money(spend)} is under the $200 minimum.`,
      { spend });
  }

  if (row.kill3 != null && row.kill14 != null) {
    if (row.action === 'Kill' && row.kill3 && !row.kill14) {
      push('SOP-2', 'disagreement', 'weak on both windows before a pause',
        `Kill on ${row.name} is only the 3D window. 14D does not hit a kill rule. 3D spend ${money(row.spend3d)}, Hyros leads ${row.leads3d}. 14D spend ${money(row.spend14)}, Hyros leads ${row.leads14}, CPL ${row.cpl14 == null ? '—' : money(row.cpl14)}.`,
        { spend3d: row.spend3d, leads3d: row.leads3d, spend14: row.spend14, leads14: row.leads14, cpl14: row.cpl14 });
    }
    if (row.action === 'Kill' && row.kill14 && !row.kill3) {
      push('SOP-2', 'disagreement', 'weak on both windows before a pause',
        `Kill on ${row.name} is only the 14D window. 3D does not hit a kill rule.`,
        { spend3d: row.spend3d, leads3d: row.leads3d, spend14: row.spend14, leads14: row.leads14 });
    }
    if (row.action !== 'Kill' && row.kill14 && !row.kill3) {
      push('SOP-2', 'data-questions-rule', 'a pause needs both windows weak',
        `${row.name} would kill on 14D and not on 3D. The action stayed ${row.action}. 14D spend ${money(row.spend14)}, Hyros leads ${row.leads14}, CPL ${row.cpl14 == null ? '—' : money(row.cpl14)}. 3D spend ${money(row.spend3d)}, Hyros leads ${row.leads3d}.`,
        { spend3d: row.spend3d, leads3d: row.leads3d, spend14: row.spend14, leads14: row.leads14, cpl14: row.cpl14 });
    }
  }

  if (row.action === 'Kill' && ctx?.topSpender && row.cbo) {
    push('SOP-3', 'disagreement', 'prefer pausing a lower-spend ad set',
      `Kill is on ${row.name}, the top 3D spender in this CBO, with ${Math.round((ctx.spendShare || 0) * 100)}% of campaign spend (${money(spend)} of ${money(ctx.campaignSpend)}).`,
      { spend, campaignSpend: ctx.campaignSpend, spendShare: ctx.spendShare });
  }

  if (row.action === 'Kill' && row.goal != null) {
    const winner14 = row.leads14 > 0 && row.cpl14 != null && row.cpl14 <= row.goal;
    const winner30 = row.leads30 > 0 && row.cpl30 != null && row.cpl30 <= row.goal;
    if (winner14 || winner30) {
      push('SOP-4', 'disagreement', 'keep a winner until a replacement exists',
        `Kill on ${row.name}, which is at or under the ${row.state} goal ${money(row.goal)} on ${winner14 ? `14D CPL ${money(row.cpl14)}` : ''}${winner14 && winner30 ? ' and ' : ''}${winner30 ? `30D CPL ${money(row.cpl30)}` : ''}.`,
        { goal: row.goal, cpl14: row.cpl14, leads14: row.leads14, cpl30: row.cpl30, leads30: row.leads30 });
    }
  }

  if (row.action === 'Kill' && row.cpm14 > 0 && row.cpm3d != null && row.cpm3d > row.cpm14 * 1.3 && unchanged(row.ctr3d, row.ctr14) && unchanged(row.cvr3d, row.cvr14)) {
    push('SOP-5', 'disagreement', 'monitor a CPM-driven rise',
      `Kill on ${row.name} while CPM rose from ${money(row.cpm14)} over 14D to ${money(row.cpm3d)} over 3D (${Math.round(((row.cpm3d / row.cpm14) - 1) * 100)}%). CTR and CVR are unchanged.`,
      { cpm3d: row.cpm3d, cpm14: row.cpm14, ctr3d: row.ctr3d, ctr14: row.ctr14, cvr3d: row.cvr3d, cvr14: row.cvr14 });
  }

  if (row.action === 'Kill' && row.cbo && row.status === 'ACTIVE' && ctx?.activeAfterKills < config.rules.cbo.minActiveAdsets) {
    push('SOP-6', 'disagreement', `keep at least ${config.rules.cbo.minActiveAdsets} active ad sets`,
      `This Kill on ${row.name} leaves ${ctx.activeAfterKills} active ad sets in the CBO. The floor is ${config.rules.cbo.minActiveAdsets}.`,
      { activeAfterKills: ctx.activeAfterKills, minimum: config.rules.cbo.minActiveAdsets });
  }

  if (row.action === 'Scale' && row.cbo) {
    const cap = ctx?.budget == null ? null : ctx.budget * (1 + config.rules.cbo.maxBudgetChange);
    const window = ctx?.budgetWindow || 'unknown';
    if (window === 'closed') {
      push('SOP-7', 'disagreement', 'wait 2 days and cap the change at 20%',
        `Scale on CBO ${row.campaignName || row.name} is inside a 2-day budget window. Suggested cap ${cap == null ? 'unknown' : money(cap)} (current ${ctx.budget == null ? 'unknown' : money(ctx.budget)}).`,
        { budget: ctx.budget, cap, window, updatedTime: ctx.updatedTime });
    } else if (window === 'unknown') {
      push('SOP-7', 'info', '2-day window unknown',
        `Scale on CBO ${row.campaignName || row.name} has no campaign updated time and no budget history. Cap would be ${cap == null ? 'unknown' : money(cap)}.`,
        { budget: ctx.budget, cap, window });
    }
  }
  if (row.cbo && ctx?.budgetBreach) {
    push('SOP-7', 'data-questions-rule', 'the live budget already moved more than 20%',
      `${row.campaignName || row.name} budget moved from ${money(ctx.budgetBreach.from)} to ${money(ctx.budgetBreach.to)} (${Math.round(ctx.budgetBreach.pct * 100)}%) inside 2 days.`,
      ctx.budgetBreach);
  }

  if (row.action === 'Kill' && ctx?.recentBudgetChange) {
    push('SOP-8', 'disagreement', 'give a budget change 48 hours',
      `Kill on ${row.name} is within 48h of a budget change${ctx.recentBudgetChange.confirmed ? '' : ' (campaign updated time only; the budget delta is unconfirmed)'}. ${ctx.recentBudgetChange.detail || ''}`,
      ctx.recentBudgetChange);
  }

  // SOP-9 compares Hyros leads with Meta/FB leads. CA is website-leads-only (Levi, Dec 10, 2026):
  // its FB leads are untrusted Website Leads, so CA ad sets never get a SOP-9 flag. Flags only;
  // the action is decided before sopFindings() runs.
  if (!isWebsiteLeadsOnly(row.state) && num(row.websiteLeads) > 0) {
    push('SOP-9', 'disagreement', 'ignore website leads',
      `${row.name} has ${row.websiteLeads} website leads in the payload. They are ignored. Hyros leads ${row.leads3d}, Meta leads ${row.metaLeads3d}.`,
      { websiteLeads: row.websiteLeads, hyrosLeads: row.leads3d, metaLeads: row.metaLeads3d });
  } else if (!isWebsiteLeadsOnly(row.state) && row.metaWould && row.metaWould !== row.action && (row.action === 'Kill' || row.metaWould === 'Kill')) {
    push('SOP-9', 'disagreement', 'weigh Hyros and Meta together',
      `${row.name} is ${row.action} on ${row.leads3d} Hyros leads. Meta reports ${row.metaLeads3d} leads, which would be ${row.metaWould}. Spend ${money(spend)}.`,
      { hyrosLeads: row.leads3d, metaLeads: row.metaLeads3d, metaWould: row.metaWould, spend });
  }

  if (/PAUSED/i.test(row.status || '') && !/relaunch/i.test(row.name || '')) {
    push('SOP-10', 'info', 'paused ads are renamed Relaunch by a person',
      `${row.name} is ${row.status} and its name does not contain Relaunch. This bot does not rename it.`,
      { status: row.status });
  }

  return out;
}

function leadsOf(row) {
  return row.leads3d ?? row.windows?.d3?.hyrosLeads ?? 0;
}
function cplOf(row) {
  const cpl = row.cpl3d ?? row.windows?.d3?.cpl;
  return leadsOf(row) > 0 && cpl != null ? cpl : Infinity;
}

export function sortRows(rows) {
  return rows.slice().sort((a, b) => actionRank(a.action) - actionRank(b.action)
    || (cplOf(b) - cplOf(a))
    || String(a.name).localeCompare(String(b.name)));
}
