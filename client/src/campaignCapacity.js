export function campaignCount(campaign) {
  const count = campaign?.adSetCount;
  return count != null && /^\d+$/.test(count) ? Number(count) : null;
}

// Existing campaigns can already exceed the published threshold.
export function capacityNotice(campaign, requested) {
  const count = campaignCount(campaign);
  if (count === null || !requested || count + requested <= 200) return '';
  return campaign.name + ' has ' + count + ' ad sets. This draft adds ' + requested +
    '. You can continue. Meta may decline some or all copies if the campaign reaches its limit.';
}
