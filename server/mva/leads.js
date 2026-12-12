// Rule L. A person counts once per window, and only when their earliest
// /next-steps click falls on a Pacific date inside that window.
// Created inside the window: credit the last Facebook click in the whole history.
// Created earlier: credit the ad on that first /next-steps click.

// Use the same owner for the ad, ad set, and campaign rollups. A known
// explicit set (even a paused one) has priority, as in the campaign totals.
export function attributionIndex(ads = [], adsets = []) {
  const sets = new Set(adsets.map(s => String(s.id)));
  const parents = new Map();
  for (const ad of ads) {
    if (!ad.id || !ad.adsetId) continue;
    parents.set(String(ad.id), String(ad.adsetId));
    sets.add(String(ad.adsetId));
  }
  return { sets, parents };
}

function resolveOwner(credit, index) {
  const parent = index.parents.get(credit.adId);
  if (!parent || parent === credit.adsetId) return credit;
  if (index.sets.has(credit.adsetId)) return { ...credit, adId: null };
  return { ...credit, adsetId: parent };
}

function chronological(a, b) {
  return a.date.localeCompare(b.date) || (a.at ?? 0) - (b.at ?? 0);
}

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
    .sort(chronological);
  const first = nextSteps[0];
  if (!first || !inWindow(first.date, window)) return null;

  const createdInWindow = inWindow(lead.creationDate, window);
  if (createdInWindow) {
    const facebook = facebookClicks(clicks).sort(chronological);
    const last = facebook[facebook.length - 1];
    if (!last) return { via: 'unattributed', adId: null, adsetId: null, date: first.date, convertedAt: first.at };
    return { via: 'last-fb-click', adId: last.adId || null, adsetId: last.adsetId || null, date: first.date, convertedAt: first.at };
  }
  return {
    via: 'converting-ad',
    adId: first.adId || null,
    adsetId: first.adsetId || null,
    date: first.date, convertedAt: first.at,
  };
}

export function creditsForWindow(leads, window, index) {
  const credits = [];
  const seen = new Set();
  for (const lead of leads || []) {
    const id = lead.id || lead.email || '';
    if (!id || seen.has(id)) continue;
    const credit = creditLead(lead, window);
    if (!credit) continue;
    seen.add(id);
    credit.adId = credit.adId ? String(credit.adId).trim() : null;
    credit.adsetId = credit.adsetId ? String(credit.adsetId).trim() : null;
    credits.push({ id, ...(index ? resolveOwner(credit, index) : credit) });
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
    if (credit.adsetId ? credit.adsetId === adsetId : ids.has(credit.adId)) n += 1;
  }
  return n;
}
