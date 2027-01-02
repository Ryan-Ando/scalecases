export function remainingSets(campaign) {
  const count = campaign?.adSetCount;
  return count != null && /^\d+$/.test(count) ? Math.max(0, 200 - Number(count)) : Infinity;
}
