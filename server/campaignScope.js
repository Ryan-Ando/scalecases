import { NICHE } from './niche.js';

export const mixedAccount = '29300658139571561';
export const isMixed = account => String(account).replace(/^act_/, '') === mixedAccount;

// Classify by campaign only. A creative or ad set can be reused across sites.
export function inScope(account, campaign, site = NICHE) {
  if (!isMixed(account)) return true;
  const tokens = String(campaign || '').toUpperCase().split(/[^A-Z0-9]+/);
  const lss = tokens.includes('LSS') && !tokens.includes('TERM');
  return site === 'law' ? lss : !lss;
}

export function scopedRows(account, rows, edge) {
  if (!isMixed(account)) return rows;
  return rows.filter(row => inScope(account, edge === 'campaigns' ? row.name : row.campaign?.name ?? row.campaign_name));
}
