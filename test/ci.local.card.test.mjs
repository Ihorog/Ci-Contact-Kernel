import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareCard, restoreCard, isExpired, cardSvg} from '../public/ci-local-card.mjs';
const now = new Date(2026,11,3,12);
test('prepares and restores the same local birthday card', () => {
  const card = prepareCard('  Марія  ', '2026-12-04', now);
  assert.equal(card.name, 'Марія');
  assert.deepEqual(restoreCard(JSON.stringify(card), now), card);
  assert.match(cardSvg(card), /Марія/);
});
test('rejects invalid dates, past dates, empty names, and future-prepared records', () => {
  for (const date of ['2026-02-31','2026-12-02','12/04/2026']) assert.throws(() => prepareCard('Анна', date, now));
  assert.throws(() => prepareCard('   ', '2026-12-04', now));
  assert.equal(restoreCard('not-json', now), null);
  assert.equal(restoreCard(JSON.stringify(prepareCard('А','2026-12-04',new Date(2026,11,4,12))),now), null);
});
test('encodes names as inert SVG text and stops offering expired cards', () => {
  const card = prepareCard('<script>&</script>', '2026-12-04', now);
  assert.doesNotMatch(cardSvg(card), /<script>/);
  assert.match(cardSvg(card), /&lt;script&gt;&amp;&lt;\/script&gt;/);
  assert.equal(isExpired(card,new Date(2026,11,11,12)),false);
  assert.equal(isExpired(card,new Date(2026,11,12,12)),true);
});
