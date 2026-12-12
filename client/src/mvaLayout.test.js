import test from 'node:test';
import assert from 'node:assert/strict';
import { accountName, groupByAccountCampaign, stateTotals } from './mvaLayout.js';

const B2C = 'act_1125965718442560';
const ZEMSKY = 'act_758516163121709';
const ACC = 'act_398928359758242';

function row(id, accountId, campaignId, campaignName, state, action, windows) {
  return {
    id, accountId, campaignId, campaignName, state, action,
    windows: Object.fromEntries(Object.entries(windows).map(([key, [spend, hyrosLeads]]) => [key, { spend, hyrosLeads }])),
  };
}

const rows = [
  row('a', ACC, 'c-ca', 'LSS CA', 'CA', 'Keep', { d5: [600, 2], d3: [300, 1], d30: [3000, 10] }),
  row('b', ZEMSKY, 'c-tx', 'CBO TX', 'TX', 'Kill', { d5: [2000, 5], d3: [1200, 2], d30: [9000, 20] }),
  row('c', B2C, 'c-fl', 'LSS FL 2', 'FL', 'Watch', { d5: [300, 2], d3: [150, 1], d30: [1500, 10] }),
  row('d', B2C, 'c-fl', 'LSS FL 2', 'FL', 'Keep', { d5: [100, 0], d3: [50, 0], d30: [500, 5] }),
  row('e', B2C, 'c-nc', 'Test NC', 'NC', 'Scale', { d5: [900, 3], d3: [400, 2], d30: [2000, 8] }),
  row('f', ZEMSKY, 'c-co', 'LSS CO 3', 'CO', 'Keep', { d5: [500, 0], d3: [200, 0], d30: [800, 2] }),
];

test('accounts come in the order B2C PPL, Zemsky, Accident Connect', () => {
  const groups = groupByAccountCampaign(rows);
  assert.deepEqual(groups.map(group => group.name), ['B2C PPL', 'Zemsky', 'Accident Connect']);
  assert.equal(accountName('999'), 'Ad account ending 999');
});

test('each campaign gets its own block and keeps the incoming row order', () => {
  const groups = groupByAccountCampaign(rows);
  const b2c = groups[0];
  // Test NC has more 5D spend (900) than LSS FL 2 (400), so it comes first.
  assert.deepEqual(b2c.campaigns.map(campaign => campaign.campaignName), ['Test NC', 'LSS FL 2']);
  const fl = b2c.campaigns[1];
  assert.deepEqual(fl.rows.map(item => item.id), ['c', 'd']);
  assert.deepEqual(fl.counts, { Kill: 0, 'Cut 20%': 0, 'Scale hard': 0, Watch: 1, Scale: 0, Keep: 1 });
  assert.equal(fl.totals.d3.spend, 200);
  assert.equal(fl.totals.d3.hyrosLeads, 1);
  assert.equal(fl.totals.d3.cpl, 200);
});

test('state totals are spend / Hyros leads per state, with all states last', () => {
  const { states, all } = stateTotals(rows);
  assert.deepEqual(states.map(item => item.state), ['TX', 'NC', 'CA', 'CO', 'FL']);
  const fl = states.find(item => item.state === 'FL');
  assert.deepEqual(fl.d3, { spend: 200, hyrosLeads: 1, cpl: 200 });
  assert.deepEqual(fl.d30, { spend: 2000, hyrosLeads: 15, cpl: 2000 / 15 });
  const co = states.find(item => item.state === 'CO');
  assert.equal(co.d3.cpl, null, 'no Hyros leads means no CPL');
  assert.equal(all.state, 'All states');
  assert.equal(all.d3.spend, 2300);
  assert.equal(all.d3.hyrosLeads, 6);
  assert.equal(all.d3.cpl, 2300 / 6);
});

test('empty input gives no groups and an empty all-states row', () => {
  assert.deepEqual(groupByAccountCampaign([]), []);
  const { states, all } = stateTotals(undefined);
  assert.deepEqual(states, []);
  assert.equal(all.d5.cpl, null);
});

test('the state table uses the server all-status totals when the payload has them', async () => {
  const { stateTable, campaignAllStatus } = await import('./mvaLayout.js');
  const cell = (spend, attributed, unattributed) => ({ spend, attributedLeads: attributed, unattributedLeads: unattributed, hyrosLeads: attributed + unattributed, cpl: spend / (attributed + unattributed) });
  const doc = {
    adsets: rows,
    stateTotals: {
      states: [{ state: 'TX', d5: cell(38964, 102, 2), d3: cell(21667, 53, 2), d30: cell(244460, 592, 14) }],
      all: { state: 'All states', d5: cell(136739, 419, 13), d3: cell(77260, 237, 11), d30: cell(851829, 2681, 68) },
      campaigns: { 'c-tx': { id: 'c-tx', d3: { spend: 9234, hyrosLeads: 21, cpl: 9234 / 21 } } },
      unattributed: { d3: { total: 11 } },
      complete: true,
    },
  };
  const table = stateTable(doc);
  assert.equal(table.source, 'all');
  assert.equal(table.states[0].d30.spend, 244460, 'not the live-row sum (9000)');
  assert.equal(table.all.d30.hyrosLeads, 2749);
  assert.equal(campaignAllStatus(doc, 'c-tx').d3.spend, 9234);
  assert.equal(campaignAllStatus(doc, 'nope'), null);
});

test('an older payload without stateTotals falls back to live rows and says so', async () => {
  const { stateTable } = await import('./mvaLayout.js');
  const table = stateTable({ adsets: rows });
  assert.equal(table.source, 'live');
  assert.equal(table.all.d3.spend, 2300);
});

test('the state table carries the Hyros-loading flag from the server totals', async () => {
  const { stateTable } = await import('./mvaLayout.js');
  const base = { states: [], all: { state: 'All states' }, campaigns: {} };
  const partial = stateTable({ stateTotals: { ...base, complete: false, hyrosPartial: true, hyrosPending: 314 } });
  assert.equal(partial.hyrosPartial, true);
  assert.equal(partial.hyrosPending, 314);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.unavailableAccounts, [], 'incomplete because of Hyros, not a missing account');
  const done = stateTable({ stateTotals: { ...base, complete: true, hyrosPartial: false, hyrosPending: 0 } });
  assert.equal(done.hyrosPartial, false);
  assert.equal(stateTable({ stateTotals: base }).hyrosPartial, false, 'an older payload has no flag');
  assert.equal(stateTable({ adsets: [] }).hyrosPartial, false);
});

test('campaign order follows five-day spend when three-day spend ranks differently', () => {
  const grouped = groupByAccountCampaign([
    row('1', B2C, 'a','A','TX','Keep',{d5:[800,2], d3:[100,1]}),
    row('2', B2C, 'b','B','TX','Keep',{d5:[600,2], d3:[500,2]}),
  ]);
  assert.deepEqual(grouped[0].campaigns.map(c=>c.campaignId),['a','b']);
});
