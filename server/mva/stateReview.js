// Use the same all-status state totals as the dashboard, including leads
// credited to a state without a campaign. Filters do not affect these totals.
export function stateReviews(totals, hyros, goals) {
  const reviews = {};
  for (const {state,d5} of totals.states) {
    if (!state || state === 'No state') continue;
    const goal = goals[state] ?? 300;
    const complete = totals.complete && hyros.complete;
    const leads = d5.hyrosLeads;
    const cpl = leads ? d5.spend / leads : null;
    const gap = cpl == null ? null : cpl / goal - 1;
    const cost = Math.round(d5.spend*100);
    const target = Math.round(goal*100)*leads;
    let tier = 'standard';
    if (complete && leads >= 5 && goal > 0) {
      if (cost*100 >= target*125) tier = 'high';
      else if (cost*100 >= target*110) tier = 'elevated';
    }
    reviews[state] = {state,goal,complete,leads,spend:d5.spend,cpl,gap,tier};
  }
  return reviews;
}

export function weakSet(w, goal, high) {
  if (!w || w.spend == null || w.hyrosLeads == null) return false;
  if (!w.hyrosLeads) return w.spend*100 >= goal*(high ? 80 : 100);
  return w.spend*100 >= goal*w.hyrosLeads*(high ? 110 : 125);
}

// Match only comparable, unproven Watch calls in the same state and pressure
// band. Include control observations even when the bot recommends a budget cut.
export function recoveryKey(base, metrics, review) {
  if (!review?.complete || !review.goal || base.proven || base.action !== 'Watch'
    || ['data','5','5d-hold','3d-hold'].includes(base.rule)) return null;
  const { d3, d5 } = metrics;
  if (!d3 || !d5 || !weakSet(d3,base.goal,true) || !weakSet(d5,base.goal,true)) return null;
  const band = d5.hyrosLeads === 0 ? 'zero' : d5.hyrosLeads <= 2 ? '1-2' : '3+';
  const canRecover = d5.spend <= (d5.hyrosLeads+1)*base.goal;
  return [review.state,base.goal,review.tier,band,canRecover ? '5D+1' : '5D>1', [d3,d5].every(w=>weakSet(w,base.goal,false)) ? 'severe' : 'moderate'].join('/');
}

export function adjustForState(base, metrics, review, campaign, cbo, evidence) {
  const key = recoveryKey(base,metrics,review);
  if (!key) return base;
  const sample = evidence?.[key];
  const held = {...base, recoveryKey:key, sample};
  const high = review.tier === 'high';
  if (!high && review.tier !== 'elevated') return held;
  const {d3,d5,hour,complete} = metrics;
  if (![d3,d5].every(w => weakSet(w,base.goal,high))) return held;
  if (hour < 13 && !weakSet(complete,base.goal,high)) return held;
  const pressure = review.state + ' 5D CPL is ' + (100*review.gap).toFixed(1) + '% above goal. ';
  // The upper 95% Wilson bound must be low even after allowing for sampling
  // uncertainty. Never loosen a proven or morning hold to make an early Kill.
  if (high && hour >= 13 && sample?.n >= 30 && sample.upper < 0.25
    && d5.hyrosLeads <= 2 && [d5,d3].every(w => weakSet(w,base.goal,false))) {
    return {...held, action:'Kill', baseAction:base.action, stateAdjusted:true,
      rule:'state-low-recovery', killIds:['state-low-recovery'],
      reason:pressure + 'Only ' + sample.recovered + ' of ' + sample.n +
        ' comparable unchanged sets got a lead and returned to goal by the next day. Early Kill overrides the usual Watch. ' + base.reason};
  }
  // One weak child must not cause a reduction in an on-goal shared campaign.
  if (cbo && (!campaign?.d5 || campaign.d5.spend <= base.goal*Math.max(1,campaign.d5.hyrosLeads))) return held;
  const situation = !d5.hyrosLeads
    ? 'No 5D leads. Both windows spent at least ' + (high ? 80 : 100) + '% of one target CPL.'
    : '5D CPL is at least ' + (high ? 10 : 25) + '% above goal and 3D is also weak.';
  return {...held,action:'Cut 20%',baseAction:base.action,stateAdjusted:true,rule:'state-'+review.tier,
    reason:pressure + situation + (cbo ? ' The shared campaign is also over goal. Review one cut.' : '') +
      ' Standard call was Watch. ' + base.reason};
}
