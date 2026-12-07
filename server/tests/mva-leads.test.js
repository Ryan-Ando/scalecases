import test from 'node:test';
import assert from 'node:assert/strict';
import { adsetCredits, creditLead, creditsForWindow } from '../mva/leads.js';
import { normalizeClick } from '../mva/hyrosRead.js';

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
