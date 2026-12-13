// AdManage defaults to 25 accounts across all platforms. Filter only after
// paging, since a page may have no Facebook accounts at all.
export async function metaAccounts(get) {
  const accounts = new Map();
  for (let page = 1; page <= 100; page++) {
    const { data, pagination } = await get(`/v1/adaccounts?limit=100&page=${page}`);
    if (!Array.isArray(data) || (pagination?.page != null && Number(pagination.page) !== page))
      throw new Error('Unexpected AdManage account page');
    for (const a of data) {
      if (!['meta','facebook'].includes(a.type) || !a.workspaceId || !a.accountId) continue;
      accounts.set(JSON.stringify([a.workspaceId, a.accountId]), a);
    }
    if (pagination?.totalPages != null ? page >= Number(pagination.totalPages) : data.length < 100)
      return [...accounts.values()];
    if (!data.length) break;
  }
  throw new Error('Incomplete AdManage account list');
}
