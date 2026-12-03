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

test('Vercel serves only the allowlisted widget routes before the kernel function', async () => {
  const {readFile} = await import('node:fs/promises');
  const source = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const paths = ['ci-widget.html','ci-local-card.mjs','ci-local-card-sw.js','ci-mark-dark.png'];
  const route = new RegExp('^' + source.routes[0].src);
  assert.equal(source.routes[0].dest, '/public/$1');
  for (const file of paths) {
    assert.ok(route.test('/' + file));
    assert.ok(source.builds.some(entry => entry.src === 'public/' + file && entry.use === '@vercel/static'));
  }
  for (const url of ['/ci/status','/ci/signal','/ci/memory','/ci-widget.html/extra','/ci-local-cardZmjs']) assert.ok(!route.test(url));
});
