import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareCard, restoreCard, isExpired, cardSvg, readCalendarDays} from '../public/ci-local-card.mjs';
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

test('local calendar import keeps only upcoming one-off all-day events', () => {
  const ics = [
    'BEGIN:VCALENDAR','VERSION:2.0',
    'BEGIN:VEVENT','DTSTART;VALUE=DATE:20261205','SUMMARY:День на',
    ' родження\\, Марія','BEGIN:VALARM','SUMMARY:ignored','END:VALARM','END:VEVENT',
    'BEGIN:VEVENT','DTSTART;VALUE=DATE:20261202','SUMMARY:Past','END:VEVENT',
    'BEGIN:VEVENT','DTSTART:20261205T090000Z','SUMMARY:Timed','END:VEVENT',
    'BEGIN:VEVENT','DTSTART;VALUE=DATE:20261206','SUMMARY:Repeating','RRULE:FREQ=YEARLY','END:VEVENT',
    'BEGIN:VEVENT','DTSTART;VALUE=DATE:20261207','SUMMARY:Cancelled','STATUS:CANCELLED','END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  assert.deepEqual(readCalendarDays(ics, now), [{date:'2026-12-05',title:'День народження, Марія'}]);
  assert.throws(() => readCalendarDays(ics.replace('END:VALARM','END:VEVENT'),now), /структура/);
  assert.throws(() => readCalendarDays('x'.repeat(262145),now), /завеликий/);
});

test('Vercel preview cold-start uses ephemeral memory and exposes status without enabling actions', async () => {
  const {default: app} = await import('../src/server.js');
  const {default: request} = await import('supertest');
  const preview = app.createApp({env:{VERCEL:'1',VERCEL_ENV:'preview'}, fetchImpl:() => {
    throw new Error('Preview must not call an upstream provider');
  }, memoryFilePath:'/not-writable-path/ci-preview-test.jsonl'});
  const status = await request(preview).get('/ci/status').expect(200);
  assert.deepEqual(status.body,{ok:true,mode:'preview-read-only',storage:'ephemeral'});
  await request(preview).post('/ci/signal').send({message:'test'}).expect(404);
  await request(preview).get('/ci/memory').expect(404);
  await request(preview).get('/mcp/keenetic').expect(404);
});

test('Web agrees with all shared native calendar-context cases', async () => {
  const {readFile} = await import('node:fs/promises');
  const {deriveCalendarContext} = await import('../public/ci-local-card.mjs');
  const input = await readFile(new URL('./fixtures/calendar-context.tsv', import.meta.url), 'utf8');
  const cases = input.trim().split('\n');
  assert.ok(cases.length > 0);
  for (const line of cases) {
    const [name,today,date,prepared,exported,step,due] = line.split('\t');
    assert.deepEqual(deriveCalendarContext(today,date,prepared === 'true',exported === 'true'),
      {step,preparationDay:due === '-' ? null : due}, name);
  }
});

test('Web annual .ics uses the same calendar fixtures as Android', async () => {
  const {readFile} = await import('node:fs/promises');
  const [ics, input] = await Promise.all(['calendar-annual.ics', 'calendar-annual.tsv']
    .map(file => readFile(new URL('./fixtures/' + file, import.meta.url), 'utf8')));
  for (const line of input.trim().split('\n')) {
    const [today, expected] = line.split('\t');
    const actual = readCalendarDays(ics, new Date(today + 'T12:00:00'))
      .map(event => event.date + '=' + event.title).join('|');
    assert.equal(actual, expected, today);
  }
});
