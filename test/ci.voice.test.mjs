import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('CI-VOICE-001 logo opens ChatGPT voice without a transcript or referrer', () => {
  const anchor = page.match(/<a id="ci-logo-btn"[^>]*>/)[0];
  assert.match(anchor, /href="https:\/\/chatgpt\.com\/\?mode=voice"/);
  assert.match(anchor, /rel="noreferrer noopener"/);
  assert.match(anchor, /aria-label="[^"]+ChatGPT"/);
  assert.match(page, /<a id="ci-logo-btn"[^>]*>\s*<img\s+id="ci-logo-img"[^]*?<\/a>/);
  assert.doesNotMatch(page, /\$\('ci-logo-btn'\)\.addEventListener\('click'/);
});

test('the keyboard and local dictation remain separate controls', () => {
  const script = page.split('<script>')[1].split('</script>')[0];
  new vm.Script(script);
  for (const [id, handler] of [['text-btn', 'openPanel'], ['voice-btn', 'startVoice']]) {
    assert.ok(page.includes('id="' + id + '"'));
    assert.ok(script.includes(`$('${id}').addEventListener('click', ${handler})`));
  }
});
