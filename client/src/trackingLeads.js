export const pacificDay = (time = Date.now()) =>
  new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(time);

export function historyStart(ads,today) {
  let first = today;
  for (const ad of ads) {
    const date = ad.date_start || ad.createdTime?.slice(0,10);
    if (date && date < first && /^\d{4}-\d\d-\d\d$/.test(date)) first = date;
  }
  return first;
}

// Only the in-memory view changes. Never write Hyros counts to the Meta cache.
export function joinTracking(ads, counts) {
  const matched = [], seen = new Set();
  for (const ad of ads) {
    if (!ad.id || seen.has(ad.id)) continue;
    seen.add(ad.id);
    // Sparse event counts only contain converting IDs. A completed scan
    // establishes zero recorded stage events for other ads.
    const leads = counts?.[ad.id] ?? 0;
    matched.push({...ad,results:leads,cost_per_result:leads ? (+ad.spend||0)/leads : null});
  }
  return { matched };
}
