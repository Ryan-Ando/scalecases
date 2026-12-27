export function selectCopy(templates, campaign, chosenId) {
  if (!campaign) return;
  const account = id => String(id || '').replace(/^act_/, '');
  const local = templates.filter(t => t.businessId && account(t.businessId) === account(campaign.accountId));
  if (chosenId) return templates.find(t => t.id === chosenId);
  return local.length === 1 ? local[0] : undefined;
}
