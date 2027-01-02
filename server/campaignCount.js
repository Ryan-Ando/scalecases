export async function countCampaignSets(account, campaignId, getPage) {
  const ids = new Set();
  const cursors = new Set();
  let after;
  for (;;) {
    const page = await getPage(after);
    if (!Array.isArray(page?.data)) throw Error('Missing ad set data');
    for (const row of page.data) {
      if (!row.id || !row.status || row.campaign_id !== campaignId ||
          row.account_id !== account.replace(/^act_/, '')) throw Error('Unexpected ad set data');
      if (!['DELETED','ARCHIVED'].includes(row.status)) ids.add(row.id);
    }
    if (!page.paging?.next) return ids.size;
    after = page.paging.cursors?.after;
    if (!after || cursors.has(after) || cursors.size >= 50) throw Error('Incomplete ad set pages');
    cursors.add(after);
  }
}
