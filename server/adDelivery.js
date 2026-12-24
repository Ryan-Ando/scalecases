const OFF = new Set(['OFF', 'INACTIVE', 'PAUSED', 'ADSET_PAUSED', 'CAMPAIGN_PAUSED', 'DELETED', 'ARCHIVED', 'COMPLETED']);

export function enabledAdsetIds(ads) {
  return new Set(ads.filter(ad => ad.adset_id && ad.status === 'ACTIVE'
    && !OFF.has(ad.effective_status)).map(ad => ad.adset_id));
}

// Include transitional states counted by countLiveAdsetsByType.
export function deliveryFilter(edge, campaignId) {
  const value = ['ACTIVE', 'IN_PROCESS', 'WITH_ISSUES'];
  if (edge === 'ads') value.push('PENDING_REVIEW', 'DISAPPROVED', 'PREAPPROVED', 'PENDING_BILLING_INFO');
  const filters = [{ field: 'effective_status', operator: 'IN', value }];
  if (campaignId) filters.push({ field: 'campaign.id', operator: 'EQUAL', value: campaignId });
  return JSON.stringify(filters);
}
