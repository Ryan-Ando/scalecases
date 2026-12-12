import test from 'node:test';
import assert from 'node:assert/strict';
import { attributionIndex, adsetCredits, creditLead, creditsForWindow } from '../mva/leads.js';
import { computeStateTotals } from '../mva/stateTotals.js';
import { accountForClicks, normalizeClick } from '../mva/hyrosRead.js';

const window = { start: '2026-12-05', end: '2026-12-07' };

test('first /next-steps inside the window credits the converting ad when the person is older', () => {
  const credit = creditLead({
    id: 'a',
    creationDate: '2026-11-01',
    clicks: [
      { date: '2026-11-02', trackedUrl: 'https://x.test/lp', adId: 'old', adsetId: 's-old', facebook: true },
      { date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: 'new', adsetId: 's-new', facebook: true },
      { date: '2026-12-07', trackedUrl: 'https://x.test/next-steps', adId: 'later', adsetId: 's-later', facebook: true },
    ],
  }, window);
  assert.equal(credit.via, 'converting-ad');
  assert.equal(credit.adId, 'new');
});

test('a person created inside the window is credited to the last Facebook click', () => {
  const credit = creditLead({
    id: 'b',
    creationDate: '2026-12-06',
    clicks: [
      { date: '2026-12-06', trackedUrl: 'https://x.test/lp', adId: 'first-ad', adsetId: 's1', facebook: true },
      { date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: 'ty', adsetId: 's-ty', facebook: true },
      { date: '2026-12-07', trackedUrl: 'https://x.test/lp', adId: 'last-ad', adsetId: 's2', facebook: true },
    ],
  }, window);
  assert.equal(credit.via, 'last-fb-click');
  assert.equal(credit.adId, 'last-ad');
});

test('a thank-you outside the window is not a lead, and a non-facebook click is not the credit', () => {
  assert.equal(creditLead({
    id: 'c', creationDate: '2026-12-01',
    clicks: [{ date: '2026-12-01', trackedUrl: 'https://x.test/next-steps', adId: 'a', adsetId: 's', facebook: true }],
  }, window), null);
  const credit = creditLead({
    id: 'd', creationDate: '2026-12-06',
    clicks: [
      { date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: '', adsetId: 'only-set', facebook: true },
      { date: '2026-12-07', trackedUrl: 'https://x.test/blog', adId: 'google', adsetId: '', facebook: false },
    ],
  }, window);
  assert.equal(credit.adsetId, 'only-set');
  assert.equal(credit.adId, null);
});

test('one person counts once and an ad-set credit is not double counted', () => {
  const credits = creditsForWindow([
    { id: 'a', creationDate: '2026-11-01', clicks: [{ date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: 'ad-1', adsetId: 'set', facebook: true }] },
    { id: 'a', creationDate: '2026-11-01', clicks: [{ date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: 'ad-1', adsetId: 'set', facebook: true }] },
    { id: 'b', creationDate: '2026-11-01', clicks: [{ date: '2026-12-06', trackedUrl: 'https://x.test/next-steps', adId: '', adsetId: 'set', facebook: true }] },
  ], window);
  assert.equal(credits.length, 2);
  assert.equal(adsetCredits(credits, 'set', ['ad-1']), 2);
});

test('click payload reads the ad id and ignores a non-facebook source', () => {
  const click = normalizeClick({
    date: '2026-12-06T18:00:00Z',
    trackedUrl: 'https://x.test/next-steps?h_ad_id=99',
    parsedParameters: { h_ad_id: '99', fbc_id: '55', fbclid: 'x' },
  });
  assert.equal(click.adId, '99');
  assert.equal(click.adsetId, '55');
  assert.equal(click.facebook, true);
  assert.equal(click.date, '2026-12-06');
});

test('a single credit has one owner across ad, ad set and campaign totals', () => {
  const ads = [{ id:'a', adsetId:'A', campaignId:'c1' }];
  const adsets = [{ id:'A', campaignId:'c1' }, { id:'B', campaignId:'c2' }];
  const paused = { id:'P', campaignId:'c3' };
  const owners = attributionIndex(ads, [...adsets, paused]);
  for (const [explicit, expected] of [['A','A'],['B','B'],['P','P'],['unknown','A'],['','A']]) {
    const leads = [{ id:'one', creationDate:'2026-12-01', clicks:[
      { date:'2026-12-06', trackedUrl:'/next-steps', adId:'a', adsetId:explicit, facebook:true }
    ] }];
    const credits = creditsForWindow(leads, window, owners);
    assert.equal(credits.length, 1);
    assert.equal(credits[0].adsetId, expected);
    assert.equal(credits[0].adId, expected === 'A' ? 'a' : null);
    assert.equal(adsetCredits(credits, 'A', ['a']), Number(expected === 'A'));
    assert.equal(adsetCredits(credits, 'B', []), Number(expected === 'B'));
    const result = computeStateTotals({ active:{ ads, adsets }, totals:{ adsets:[paused] },
      leads, windows:{ d3:window } });
    assert.equal(result.all.d3.hyrosLeads, 1);
    assert.equal(result.campaigns[{ A:'c1', B:'c2', P:'c3' }[expected]].d3.hyrosLeads, 1);
  }
});

test('same-day conversion and Facebook clicks follow actual time, independent of ad names and input order', () => {
  const click = (date, id) => normalizeClick({ date, trackedUrl:'/next-steps', parsedParameters:{h_ad_id:id} });
  const early = click('2026-12-06T22:00:00Z', 'z');
  const late = click('2026-12-07T03:00:00Z', 'a');
  for (const clicks of [[early, late],[late, early]]) {
    assert.equal(creditLead({ clicks, creationDate:'2026-11-30' }, window).adId, 'z');
    assert.equal(creditLead({ clicks, creationDate:'2026-12-06' }, window).adId, 'a');
    assert.equal(accountForClicks(clicks, { adIds:{ z:'tx', a:'tx' } }), 'tx');
  }
  assert.equal(normalizeClick({ date:'2026-12-06' }).date, '2026-12-06');
});
