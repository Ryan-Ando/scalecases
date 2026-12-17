import {limitFor,triggers} from './cap.js';
import { isWebsiteLeadsOnly } from './fbcc.js';

const RANK = { Kill: 0, 'Cut 20%': 1, Watch: 2, 'Scale hard': 3, Scale: 4, Keep: 5 };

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

export const RULE_VERSION = 'v3.1-auto-pause';

export function evaluate(metrics, state, config) {
  const goal = config.goals[state] ?? 300;
  const { d3, d5, d30, complete, ageDays, hour } = metrics;
  const valid = w => Number.isFinite(w?.spend) && w.spend >= 0 &&
    Number.isInteger(w.hyrosLeads) && w.hyrosLeads >= 0;
  const meets = (w, limit) => valid(w) && w.hyrosLeads > 0 && w.spend <= limit * w.hyrosLeads;
  const proven = ageDays >= 7 && d30?.hyrosLeads >= 3 && meets(d30, goal);
  const spend = d5?.spend;
  const leads = d5?.hyrosLeads;
  const cpl = leads ? spend / leads : null;
  const result = (action, rule, reason) => ({
    goal, spend, leads, cpl, proven, action, rule,
    reason: 'Rule ' + rule + ' - ' + reason,
    killIds: action === 'Kill' ? ['levi-' + rule] : [],
  });

  const hits=triggers({d3,d5},state);
  if(hits.length) return result('Kill','hard-cap',hits.map(h=>
    h.days+'D '+(h.leads===0 ? 'zero leads on $'+h.spend.toFixed(2)+' spend, at or above $'+h.limit :
      h.leads+' leads on $'+h.spend.toFixed(2)+' spend, CPL above $'+h.limit)).join('. ')+'. No recovery or morning hold applies.');
  // Preserve the manual-only 5D one-lead recommendation.
  if(valid(d5) && leads===1 && Math.round(spend*100)>limitFor(state)*100)
    return result('Kill','hard-cap','5D CPL exceeds $'+limitFor(state)+' with one lead. Manual review only.');
  if (!valid(d5) || !valid(d3)) return result('Watch', 'data', 'Missing 5D or 3D metrics');
  const recentRisk = d3.hyrosLeads ? !meets(d3, goal) : d3.spend >= goal * 0.6;
  const afterLead = w => w.spend / (w.hyrosLeads + 1);
  const recovery = w => '$' + afterLead(w).toFixed(2);

  if (meets(d5, goal)) {
    if (recentRisk) return result('Watch', '5d-hold', '5D meets goal but 3D is weak. One more lead gives 3D CPL ' + recovery(d3));
    if (leads >= 3 && spend <= goal * 0.6 * leads)
      return result('Scale hard', '7', '5D CPL at or below 60% of goal with 3+ leads');
    if (leads >= 3 && spend <= goal * 0.75 * leads)
      return meets(d30, goal) ? result('Scale', '7', '30D confirms low 5D CPL')
        : result('Keep', '7', '30D does not confirm scale');
    return result('Keep', '1', '5D CPL meets goal');
  }

  if (d3.hyrosLeads >= 5 && leads >= 5 && recentRisk)
    return result('Cut 20%', '2', '5+ recent leads and both 5D and 3D CPL above goal');

  // Retain the proven/unproven thresholds, now applied to the primary window.
  function fails(w) {
    if (!w.hyrosLeads) return w.spend >= (proven ? 1.5 * goal : goal - 50);
    return w.spend > w.hyrosLeads * (proven && w.hyrosLeads === 1 ? 2 * goal : goal + 50);
  }
  if (!leads && spend < goal * 0.6 && !recentRisk)
    return result('Keep', '8', '5D spend below watch threshold');
  if (!fails(d5)) return result('Watch', '6', '5D within the ' + (proven ? 'proven' : 'standard') + ' grace period');

  // A conversion today changes both overlapping windows. Equality recovers.
  if (afterLead(d5) <= goal)
    return result('Watch', 'recover-5d', 'One more lead brings 5D CPL to ' + recovery(d5) + ' at current spend');
  if (meets(d3, goal)) return result('Watch', '3d-hold', '5D above goal but 3D already meets goal');
  if (afterLead(d3) <= goal)
    return result('Watch', 'recover-3d', 'One more lead brings 3D CPL to ' + recovery(d3) + ' at current spend');

  let reason = 'One more lead still leaves 5D at ' + recovery(d5) + ' and 3D at ' + recovery(d3) + ', above the ' + money(goal) + ' goal';
  if (hour < 13) {
    if (!valid(complete)) reason += ' (rule 5 unchecked, complete 3D unavailable)';
    else if (!fails(complete) || afterLead(complete) <= goal)
      return result('Watch', '5', 'Morning guard, complete 3D passes or can recover with one lead');
    else reason += ' (rule 5, complete 3D also fails)';
  }
  return result('Kill', proven ? '4' : '3', reason);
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

  if (row.action === 'Kill' && spend < 200 && (row.killIds || []).some(id => ['levi-3', 'levi-4', 'global-zero-clicks', 'global-zero-leads', 'state-zero-leads', 'global-cpm', 'state-one-lead', 'state-two-leads', 'state-cpl'].includes(id))) {
    push('SOP-1', 'disagreement', 'SOP says wait',
      `SOP says wait. ${row.name} is a Kill at ${money(spend)} spend, under the $200 minimum. Rules: ${(row.killIds || []).join(', ')}.`,
      { spend, killIds: row.killIds });
  }
  if (row.action.startsWith('Scale') && spend < 200) {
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


  if (row.action.startsWith('Scale') && row.cbo) {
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

export function sortRows(rows) {
  return rows.slice().sort((a, b) => actionRank(a.action) - actionRank(b.action)
    || (b.windows.d5.spend - a.windows.d5.spend)
    || String(a.name).localeCompare(String(b.name)));
}
