// Rule L. A person counts once per window, and only when their earliest
// /next-steps click falls on a Pacific date inside that window.
// Created inside the window: credit the last Facebook click in the whole history.
// Created earlier: credit the ad on that first /next-steps click.

function inWindow(date, window) {
  return !!date && date >= window.start && date <= window.end;
}

function facebookClicks(clicks) {
  return (clicks || []).filter(click => click.facebook && click.date);
}

export function creditLead(lead, window) {
  const clicks = lead?.clicks || [];
  const nextSteps = clicks
    .filter(click => String(click.trackedUrl || '').includes('/next-steps') && click.date)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.adId || '').localeCompare(String(b.adId || '')));
  const first = nextSteps[0];
  if (!first || !inWindow(first.date, window)) return null;

  const createdInWindow = inWindow(lead.creationDate, window);
  if (createdInWindow) {
    const facebook = facebookClicks(clicks).sort((a, b) => a.date.localeCompare(b.date));
    const last = facebook[facebook.length - 1];
    if (!last) return { via: 'unattributed', adId: null, adsetId: null, date: first.date };
    return { via: 'last-fb-click', adId: last.adId || null, adsetId: last.adsetId || null, date: first.date };
  }
  return {
    via: 'converting-ad',
    adId: first.adId || null,
    adsetId: first.adsetId || null,
    date: first.date,
  };
}

export function creditsForWindow(leads, window) {
  const credits = [];
  const seen = new Set();
  for (const lead of leads || []) {
    const id = lead.id || lead.email || '';
    if (!id || seen.has(id)) continue;
    const credit = creditLead(lead, window);
    if (!credit) continue;
    seen.add(id);
    credits.push({ id, ...credit });
  }
  return credits;
}

export function countCredits(credits, { adId, adsetId }) {
  let n = 0;
  for (const credit of credits) {
    if (adId && credit.adId === adId) n += 1;
    else if (!adId && adsetId && !credit.adId && credit.adsetId === adsetId) n += 1;
  }
  return n;
}

export function adsetCredits(credits, adsetId, adIds) {
  const ids = new Set(adIds || []);
  let n = 0;
  for (const credit of credits) {
    if (credit.adId && ids.has(credit.adId)) n += 1;
    else if (credit.adsetId === adsetId) n += 1;
  }
  return n;
}
