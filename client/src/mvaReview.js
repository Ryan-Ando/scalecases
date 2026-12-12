export const actions = ['Kill', 'Cut 20%', 'Watch', 'Scale hard', 'Scale', 'Keep'];
export const colors = ['#fb9292', '#ffad75', '#f6c660', '#82d9a2', '#88bdff', '#a3afc0'];
export const changeTypes = ['New Kill', 'New cut', 'New Watch', 'Scale opportunity', 'Watch recovered', 'Watch to Kill'];

export function changes(row) {
  const prev = row.previousAction;
  if (!prev || prev === row.action || row.hyrosStatus !== 'ready') return [];
  const types = [{ Kill:'New Kill', 'Cut 20%':'New cut', Watch:'New Watch', Keep:'Now Keep' }[row.action] || 'Scale opportunity'];
  if (prev === 'Watch') {
    if (row.action === 'Kill') types.push('Watch to Kill');
    if (row.action === 'Keep' || row.action.startsWith('Scale')) types.push('Watch recovered');
  }
  return types;
}

const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function nextReview(now) {
  const minutes = t => { const [h,m] = clock.format(t).split(':').map(Number); return 60*h+m; };
  // Walk real elapsed time so overnight DST changes do not shift the slot.
  const start = now.getTime();
  for (let delta = 60 - minutes(now) % 60; delta <= 600; delta += 60) {
    const hour = minutes(start + delta * 60000) / 60;
    if (hour >= 7 && hour % 2 === 1)
      return (hour % 12 || 12) + (hour < 12 ? ' AM' : ' PM') + ' PT in ' + Math.floor(delta/60) + 'h ' + delta%60 + 'm';
  }
}

export function readPref(key, fallback) {
  try { return JSON.parse(localStorage.getItem('mva.review.' + key)) ?? fallback; }
  catch { return fallback; }
}
export function remember(key, value) {
  try { localStorage.setItem('mva.review.' + key, JSON.stringify(value)); } catch { /* private browsing */ }
}

export function reconcileCampaign(shown, live, whole) {
  const hidden = live.hyrosLeads - shown.hyrosLeads;
  const outside = whole ? whole.hyrosLeads - live.hyrosLeads : null;
  return { hidden, outside, inconsistent: hidden < 0 || (outside != null && outside < 0) };
}

// Display counterpart of the server recovery check. Use the existing zero-lead Watch threshold and no extra spend.
export function threeDayWatch(row) {
  const w = row.windows?.d3;
  const goal = row.goal;
  if (!Number.isFinite(goal) || goal <= 0 || !Number.isFinite(w?.spend)
    || !Number.isInteger(w.hyrosLeads) || w.hyrosLeads < 0) return null;
  if (w.hyrosLeads ? w.spend <= goal * w.hyrosLeads : w.spend < 0.6 * goal) return null;
  const nextCpl = w.spend / (w.hyrosLeads + 1);
  return { nextCpl, recovers: nextCpl <= goal };
}
