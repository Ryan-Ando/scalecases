import os from 'node:os';
// FB custom-conversion leads are display only: extraction never counts Website Leads, the
// decisions are byte-identical with and without FB CC data, and no decision module reads fbcc.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadConfig } from '../mva/config.js';
import { FBCC_STATES, WEBSITE_LEADS_ONLY_LABEL, attachFbcc, customConversionCounts, resultTypeOf } from '../mva/fbcc.js';
import { createMetaClient, pullMeta, pullTotals } from '../mva/metaRead.js';
import { assembleDashboard } from '../mva/metrics.js';
import { allWindows } from '../mva/time.js';
import { computeStateTotals } from '../mva/stateTotals.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-10T21:00:00Z');
const W = allWindows(NOW);

test('custom-conversion counts come from conversions/actions and never from Website Leads', () => {
  const row = {
    conversions: [{ action_type: 'offsite_conversion.fb_pixel_custom.tx', value: '7' }],
    actions: [
      { action_type: 'offsite_conversion.fb_pixel_lead', value: '40' }, { action_type: 'lead', value: '40' },
      { action_type: 'onsite_web_lead', value: '40' }, { action_type: 'offsite_conversion.fb_pixel_custom', value: '99' },
      { action_type: 'offsite_conversion.custom.123456', value: '3' },
    ],
  };
  assert.deepEqual(customConversionCounts(row), { 'offsite_conversion.fb_pixel_custom.tx': 7, 'offsite_conversion.custom.123456': 3 });
  assert.equal(resultTypeOf('actions:offsite_conversion.fb_pixel_lead').kind, 'website_lead');
  assert.equal(resultTypeOf('conversions:offsite_conversion.fb_pixel_custom.fl').kind, 'custom');
});

function fixture(withFbcc) {
  const adsets = [
    { id: 's-tx', name: 'TX set', campaignId: 'c-tx', status: 'ACTIVE', metrics: { d3: { spend: 1200, impressions: 9000, uniqueClicks: 80, clicks: 90 }, d5: { spend: 1800 }, d14: { spend: 3000 }, d30: { spend: 9000 } } },
    { id: 's-ca', name: 'CA set', campaignId: 'c-ca', status: 'ACTIVE', metrics: { d3: { spend: 400, impressions: 5000, uniqueClicks: 30, clicks: 30 }, d5: { spend: 600 }, d14: { spend: 1000 }, d30: { spend: 2000 } } },
    { id: 's-sc', name: 'SC set', campaignId: 'c-sc', status: 'ACTIVE', metrics: { d3: { spend: 350, impressions: 5000, uniqueClicks: 30, clicks: 30 }, d5: { spend: 500 }, d14: { spend: 900 }, d30: { spend: 1900 } } },
  ];
  if (withFbcc) {
    adsets[0].fbccRaw = { d3: { counts: { 'offsite_conversion.fb_pixel_custom.tx': 5 }, indicator: 'conversions:offsite_conversion.fb_pixel_custom.tx' }, d5: { counts: { 'offsite_conversion.fb_pixel_custom.tx': 6 } }, d30: { counts: { 'offsite_conversion.fb_pixel_custom.tx': 30 } } };
    adsets[1].fbccRaw = { d3: { counts: {}, indicator: 'actions:offsite_conversion.fb_pixel_lead' } };
    adsets[2].fbccRaw = { d3: { counts: { 'offsite_conversion.fb_pixel_custom.sc': 9 }, indicator: 'conversions:offsite_conversion.fb_pixel_custom.sc' } };
  }
  return {
    config: loadConfig({ dir: fs.mkdtempSync(os.tmpdir() + '/mva-fbcc-') }),
    campaigns: [{ id: 'c-tx', name: 'CBO TX', dailyBudget: 1000 }, { id: 'c-ca', name: 'LSS CA' }, { id: 'c-sc', name: 'LSS SC' }],
    adsets,
    ads: [{ id: 'a1', adsetId: 's-tx', campaignId: 'c-tx', name: 'ad', metrics: {} }],
    leads: [{ id: 'L1', email: 'x@y.test', creationDate: '2026-12-09', clicks: [{ date: '2026-12-09', adsetId: 's-tx', adId: 'a1', trackedUrl: 'https://x/next-steps' }], fetchedAt: '2026-12-10' }],
    now: NOW, windows: W,
  };
}

const decisionsOf = (dash) => JSON.stringify(dash.adsets.map(({ fbcc, ...row }) => row));

test('Kill/Watch/Keep decisions are byte-identical with and without FB CC data', () => {
  const without = assembleDashboard(fixture(false));
  const withData = assembleDashboard(fixture(true));
  assert.equal(decisionsOf(withData), decisionsOf(without), 'assembleDashboard ignores fbccRaw');
  const before = decisionsOf(withData);
  attachFbcc(withData, { adsets: fixture(true).adsets, totals: null });
  assert.equal(decisionsOf(withData), before, 'attachFbcc only adds fbcc fields');
  const tx = withData.adsets.find(r => r.id === 's-tx');
  assert.equal(tx.fbcc.windows.d3.leads, 5);
  assert.equal(tx.fbcc.windows.d3.cpl, 240);
  assert.equal(tx.fbcc.tag, 'Custom conversion: tx');
  const ca = withData.adsets.find(r => r.id === 's-ca');
  assert.equal(ca.fbcc.tag, 'website leads only — not used for decisions', 'CA is website-leads-only (Levi, Dec 10)');
  assert.equal(ca.fbcc.leadSource, 'website-leads-only');
  assert.equal(ca.fbcc.available, false, 'CA never has FB CC numbers: the label is shown instead');
  assert.equal(ca.fbcc.windows.d3, null);
  const sc = withData.adsets.find(r => r.id === 's-sc');
  assert.equal(sc.fbcc.state, null, 'only TX, FL and CA get FB CC numbers');
  assert.equal(sc.fbcc.windows.d3, null);
});

test('no decision module reads FB CC data', () => {
  for (const file of ['actions.js', 'metrics.js', 'leads.js', 'stateTotals.js', 'audit.js']) {
    let src = fs.readFileSync(path.join(HERE, '..', 'mva', file), 'utf8');
    if (file === 'actions.js') {
      // Allowed: the SOP-9 CA skip reuses the website-leads-only state check (no FB counts).
      const allowed = "import { isWebsiteLeadsOnly } from './fbcc.js';";
      assert.equal(src.split(allowed).length - 1, 1, 'actions.js imports only isWebsiteLeadsOnly from fbcc.js');
      src = src.replace(allowed, '');
    }
    assert.ok(!/fbcc|customConversion|conversions/i.test(src), `${file} must not mention FB CC`);
  }
});

test('the main pull reads conversions in the same GETs; the All-states pullTotals request is unchanged', async () => {
  const urls = [];
  const client = createMetaClient({ token: 't', callCap: 80, sleep: async () => {}, fetch: async (url) => {
    urls.push(url);
    return { json: async () => {
      if (url.includes('/ads?')) return { data: [{ id: 'a1', name: 'ad', effective_status: 'ACTIVE', adset_id: 's1', campaign_id: 'c1' }] };
      if (url.includes('/insights') && url.includes('level=adset') && url.includes('filtering')) {
        return { data: [{ adset_id: 's1', campaign_id: 'c1', spend: '100', date_start: W.d3.start, date_stop: W.d3.end, cost_per_result: [{ indicator: 'conversions:offsite_conversion.fb_pixel_custom.tx' }], conversions: [{ action_type: 'offsite_conversion.fb_pixel_custom.tx', value: '2' }] }] };
      }
      if (url.includes('lifetime_budget')) return { c1: { id: 'c1', name: 'CBO TX', effective_status: 'ACTIVE', status: 'ACTIVE' } };
      if (url.includes('ids=')) return { s1: { id: 's1', name: 'set', effective_status: 'ACTIVE', status: 'ACTIVE', campaign_id: 'c1', daily_budget: '5000' } };
      if (url.includes('level=campaign')) return { data: [{ campaign_id: 'c1', campaign_name: 'CBO TX', spend: '100', date_start: W.d3.start, date_stop: W.d3.end, conversions: [{ action_type: 'offsite_conversion.fb_pixel_custom.tx', value: '2' }] }] };
      return { data: [] };
    } };
  } });
  const meta = await pullMeta({ client, accounts: ['act_1'], windows: W, token: 't' });
  assert.equal(meta.adsets[0].fbccRaw.d3.counts['offsite_conversion.fb_pixel_custom.tx'], 2);
  assert.equal(meta.adsets[0].dailyBudget, 50);
  const before = urls.length;
  const main = await pullTotals({ client, accounts: ['act_1'], windows: W, token: 't', withConversions: true });
  assert.equal(urls.length - before, 2, 'no extra GETs for FB CC');
  assert.ok(new URL(urls[before]).searchParams.get('fields').includes('conversions'));
  assert.equal(main.campaigns[0].conversions.d3['offsite_conversion.fb_pixel_custom.tx'], 2);
  const start = urls.length;
  const plain = await pullTotals({ client, accounts: ['act_1'], windows: W, token: 't' });
  const fields = new URL(urls[start]).searchParams.get('fields');
  assert.equal(fields, 'campaign_id,campaign_name,spend', 'All-states path request unchanged');
  assert.equal(new URL(urls[start]).searchParams.get('use_unified_attribution_setting'), null);
  assert.equal(plain.campaigns[0].conversions, undefined);
  const allStates = fs.readFileSync(path.join(HERE, '..', 'mva', 'allStatesTotals.js'), 'utf8');
  assert.ok(!/withConversions|fbcc/.test(allStates), 'All-states path does not read FB CC');
});

test('CA is website-leads-only: no FB count or CPL even if Meta reports a CA custom conversion', () => {
  const f = fixture(true);
  // Force a CA custom-conversion report in both the ad set rows and the campaign totals.
  f.adsets[1].fbccRaw = {
    d3: { counts: { 'offsite_conversion.fb_pixel_custom.ca': 4 }, indicator: 'conversions:offsite_conversion.fb_pixel_custom.ca' },
    d5: { counts: { 'offsite_conversion.fb_pixel_custom.ca': 6 } }, d30: { counts: { 'offsite_conversion.fb_pixel_custom.ca': 20 } },
  };
  const totals = { campaigns: [
    { id: 'c-tx', name: 'CBO TX', conversions: { d3: { 'offsite_conversion.fb_pixel_custom.tx': 9 }, d5: { 'offsite_conversion.fb_pixel_custom.tx': 12 }, d30: { 'offsite_conversion.fb_pixel_custom.tx': 60 } } },
    { id: 'c-ca', name: 'LSS CA', conversions: { d3: { 'offsite_conversion.fb_pixel_custom.ca': 7 }, d5: { 'offsite_conversion.fb_pixel_custom.ca': 9 }, d30: { 'offsite_conversion.fb_pixel_custom.ca': 40 } } },
  ] };
  const base = assembleDashboard(fixture(false));
  const dash = assembleDashboard(f);
  dash.stateTotals = computeStateTotals({ totals, active: { campaigns: f.campaigns, adsets: f.adsets, ads: f.ads }, leads: f.leads, windows: W, now: NOW });
  attachFbcc(dash, { adsets: f.adsets, totals });
  const strip = (d) => JSON.stringify(d.adsets.map(({ fbcc, ...row }) => row));
  assert.equal(strip(dash), strip(base), 'decisions byte-identical with CA FB data present');
  assert.equal(FBCC_STATES.CA.mode, 'website-leads-only');
  assert.deepEqual(FBCC_STATES.CA.actionTypes, [], 'CA has no custom-conversion action type');
  const ca = dash.adsets.find(r => r.id === 's-ca');
  assert.equal(ca.fbcc.available, false);
  assert.equal(ca.fbcc.label, WEBSITE_LEADS_ONLY_LABEL);
  assert.equal(ca.fbcc.conversion, null);
  for (const key of ['d5', 'd3', 'd30']) assert.equal(ca.fbcc.windows[key], null, `CA ad set ${key} has no FB count`);
  assert.ok(dash.stateTotals?.fbcc, 'state totals carry fbcc');
  {
    const st = dash.stateTotals.fbcc.CA;
    assert.equal(st.leadSource, 'website-leads-only');
    assert.equal(st.label, WEBSITE_LEADS_ONLY_LABEL);
    assert.equal(st.available, false);
    for (const key of ['d5', 'd3', 'd30']) assert.equal(st.windows[key], null, `CA state ${key} has no FB count`);
    assert.equal(dash.stateTotals.fbcc.TX.windows.d3.leads, 9, 'TX still counts its custom conversion');
  }
  assert.equal(dash.fbcc.states.CA.leadSource, 'website-leads-only');
  assert.equal(dash.fbcc.states.CA.label, WEBSITE_LEADS_ONLY_LABEL);
  assert.equal(WEBSITE_LEADS_ONLY_LABEL, 'website leads only \u2014 not used for decisions');
});

test('no decision path reads FB counts: decisions identical when every FB count is changed', () => {
  const a = fixture(true);
  const b = fixture(true);
  for (const adset of b.adsets) for (const w of Object.values(adset.fbccRaw || {})) for (const k of Object.keys(w.counts || {})) w.counts[k] = 999;
  const da = assembleDashboard(a); attachFbcc(da, { adsets: a.adsets, totals: null });
  const db = assembleDashboard(b); attachFbcc(db, { adsets: b.adsets, totals: null });
  const strip = (d) => JSON.stringify(d.adsets.map(({ fbcc, ...row }) => row));
  assert.equal(strip(da), strip(db));
  assert.deepEqual(da.adsets.map(r => [r.action, r.reason]), db.adsets.map(r => [r.action, r.reason]));
});
