import {addDays} from './time.js';
// Hyros SOURCE is the Facebook ad set. AD is a separate breakdown and
// must never be summed back into SOURCE. Use platform IDs, not Hyros link IDs.
export const columns = {
  '1125965718442560': ['Leads B2C PPL', 54659],
  '398928359758242': ['Leads Acc Con', 54670],
  '758516163121709': ['Leads Zemsky', 54672],
};
export const accounts = new Map([
  ['B2C PPL','1125965718442560'],
  ['accident connect','398928359758242'],
  ['Zemsky & Salomon P.C.','758516163121709'],
]);
export const base = 'https://api.hyros.com/v1/api/v1.0/reports/';

// Hyros ad spend on a report row. The field name is read from the live report,
// so the first name that carries a number wins and is recorded on the row.
export const SPEND_FIELDS = ['cost', 'adSpend', 'adspend', 'spend', 'adCost', 'totalCost'];
export function spendFromRow(row) {
  for (const field of SPEND_FIELDS) {
    const value = row?.[field] ?? row?.metrics?.[field];
    if (value != null && value !== '' && Number.isFinite(Number(value))) return { spend: Number(value), field };
  }
  return { spend: null, field: null };
}

// The custom lead metric that belongs to the row's own ad account.
export function leadsFromRow(counts) {
  const account = accounts.get(counts?.account);
  const column = account && columns[account]?.[0];
  return column && Number.isInteger(counts[column]) ? counts[column] : null;
}
const pending = new Map();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function reportRows(window, groupBy, request, wait = pause) {
  const id = await request('generate', { configuration: {
    groupBy, startDate: window.start, endDate: window.end,
    reportAttribution: { attributionModel: 'LAST_CLICK' },
    customMetricIds: Object.values(columns).map(([, id]) => id),
  } });
  if (typeof id !== 'string' || !id) throw Error('Missing report ID');
  const rows = new Map();
  const seen = new Set();
  let total;
  for (let page = 0; page < 60; page++) {
    let result;
    for (let i = 0; i < 20; i++) {
      if (i || !page) await wait(i ? 2000 : 1200);
      result = await request('poll/' + encodeURIComponent(id) + '?pageSize=250&pageOffset=' + page);
      if (result?.status !== 'IN_PROGRESS') break;
    }
    const report = result?.report;
    if (result?.status !== 'SUCCESSFUL' || !Array.isArray(report?.rows)) throw Error('Report unavailable');
    total ??= report.totalRows;
    if (total === 0) return rows;   // an empty window (early morning) is a real zero, not a failure
    if (!Number.isInteger(total) || total < 1 || total !== report.totalRows ||
        report.rows.length !== Math.min(250, total - seen.size)) throw Error('Incomplete report');
    for (const row of report.rows) {
      if (row.id == null || seen.has(String(row.id))) throw Error('Repeated source');
      seen.add(String(row.id));
      if (row.adspendType !== 'FACEBOOK' || !row.adSpendId) continue;
      if (typeof row.adSpendId !== 'string' || rows.has(row.adSpendId)) throw Error('Ambiguous Meta ID');
      const { spend, field } = spendFromRow(row);
      const counts = { campaign: row.sourceCategory?.name, account: row.account?.name, spend, spendField: field, fields: Object.keys(row) };
      for (const metric of row.customMetrics || []) {
        const name = metric.metricDTO?.name;
        if (!Object.values(columns).some(([label, id]) => label === name && id === metric.metricDTO.id)) continue;
        if (!Number.isSafeInteger(metric.result) || metric.result < 0 || name in counts) throw Error('Invalid metric');
        counts[name] = metric.result;
      }
      rows.set(row.adSpendId, counts);
    }
    if (seen.size === total && rows.size) return rows;
  }
  throw Error('No complete Facebook report');
}

export function matchReports(reports, entities) {
  const matched = new Map();
  for (const entity of entities) {
    const column = columns[String(entity.accountId).replace(/^act_/, '')]?.[0];
    if (!column) continue;
    const counts = {};
    for (const [key, rows] of Object.entries(reports)) {
      const value = rows.get(entity.id)?.[column];
      if (value == null) break;
      counts[key] = value;
    }
    if (Object.keys(counts).length === Object.keys(reports).length) matched.set(entity.id, counts);
  }
  return matched;
}

// Some paused sets still convert after they disappear from Meta insights.
// Keep those leads in a separate state bucket, never match ad names.
export function outsideIndex(reports, sets) {
  const ids = new Set(sets.map(row => row.id));
  const allowed = new Set(sets.map(row => String(row.accountId).replace(/^act_/, '')));
  const extra = [];
  for (const [key, rows] of Object.entries(reports)) {
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      const account = accounts.get(row.account);
      if (!account || !allowed.has(account)) continue;
      const count = row[columns[account][0]];
      if (count) extra.push({key, count, campaign: row.campaign});
    }
  }
  return extra;
}

export async function nativeLeads({ windows, sets, ads = [], summaryOnly = false, key = process.env.HYROS_API_KEY }) {
  let calls = 0;
  const empty = () => ({ sets: new Map(), ads: new Map(), calls });
  if (!key || process.env.MVA_NATIVE_HYROS === 'off') return empty();
  const deadline = Date.now() + 180000;
  async function request(path, data) {
    if (++calls > 300 || Date.now() >= deadline) throw Error('Report budget exceeded');
    const r = await fetch(base + path, {
      method: data ? 'POST' : 'GET', headers: { 'API-Key': key, 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw Error('Hyros HTTP ' + r.status);
    return (await r.json()).result;
  }
  const output = empty();
  const keys = ['d5','d3','d30'];
  for (const group of ['SOURCE','AD']) {
    if (group === 'AD' && (!ads.length || !output.sets.size)) break;
    const reports = {};
    const queue = group === 'SOURCE' && !summaryOnly ? [...keys,'d14','complete'] : [...keys];
    let failure;
    async function worker() {
      while (queue.length && !failure) {
        const k = queue.shift();
        const w = windows[k];
        const token = [group,w.start,w.end].join('/');
        try {
          if (!pending.has(token)) pending.set(token, reportRows(w,group,request).finally(() => pending.delete(token)));
          reports[k] = await pending.get(token);
        } catch (err) { failure = err; }
      }
    }
    await Promise.all([worker(),worker()]);
    if (failure) {
      console.warn('[mva] native ' + group + ' unavailable', failure.message);
      break;
    }
    if (group === 'SOURCE') output.extra = outsideIndex(reports, sets);
    const dest = group === 'SOURCE' ? 'sets' : 'ads';
    output[dest] = matchReports(reports, group === 'SOURCE' ? sets : ads);
  }
  // Supplemental windows never affect native coverage or auto-pause eligibility.
  if(!summaryOnly && output.sets.size){
    const end=windows.d5.end;
    await Promise.all(['today','twoDays'].map(async (key,i)=>{
      try{
        const report=await reportRows({start:addDays(end,-i),end},'SOURCE',request);
        for(const [id,count] of matchReports({[key]:report},sets)){
          const base=output.sets.get(id);
          if(base) base[key]=count[key];
        }
      }catch(err){console.warn('[mva] lead timing unavailable',key,err.message);}
    }));
  }
  output.calls = calls;
  console.log('[mva] native reports', output.sets.size, 'sets', output.ads.size, 'ads', calls, 'calls');
  return output;
}

export function reportStatus(native, backup, at) {
  if (!native?.sets.size) return backup;
  return {
    complete: true, pending: 0, listComplete: true, leadsThrough: at,
    source: 'native', backup,
  };
}
