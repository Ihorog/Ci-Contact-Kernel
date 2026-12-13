import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import worker from '../src/workerWithCiMcp.mjs';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = page.split('<script>')[1].split('</script>')[0];
new vm.Script(script);

// Browser speech events are synthetic. The request goes to the actual Worker handler.
function harness(supported = true) {
  const events = new Map();
  const element = id => ({
    value: '', checked: true, textContent: '',
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(name, value) { this[name] = value; },
    focus() { this.focused = true; },
    addEventListener(name, fn) { events.set(id + name, fn); }
  });
  const nodes = Object.fromEntries([...page.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, element(id)]));
  const state = { nodes, calls: [], spoken: [], water: [] };
  const context = {
    window: {
      SpeechRecognition: class {
        start() { state.mic = this; this.onstart(); }
        abort() { this.aborted = true; this.onend(); }
      },
      speechSynthesis: { speak(s) { state.spoken.push(s); }, cancel() { state.cancelled = true; } },
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    document: element('document'), $: id => nodes[id], AbortController, setTimeout, clearTimeout,
    setState(value) { state.phase = value; },
    clearError() { state.error = null; },
    showError(e) { state.error = e; },
    routeVodyanyiConversation(text) { state.water.push(text); },
    async fetch(path, init) {
      state.calls.push([path, init]);
      const origin = 'https://ciplus.cimeika.com.ua';
      return worker.fetch(new Request(origin + path, { ...init, headers: { ...init.headers, origin } }), {});
    }
  };
  context.window.SpeechSynthesisUtterance = context.SpeechSynthesisUtterance;
  if (!supported) delete context.window.SpeechRecognition;
  vm.runInNewContext(script.slice(script.indexOf('const SpeechRecognition'), script.indexOf('/* ── Водяний ── */')), context);
  state.click = (id = 'ci-logo-btn') => events.get(id + 'click')({ currentTarget: nodes[id] });
  state.say = text => {
    state.mic.onresult({ results: [[{ transcript: text }]] });
    return state.mic.onend();
  };
  return { state, context };
}

test('CI-VOICE-001 logo reads real Worker status once and requests Ukrainian speech', async () => {
  const { state: s } = harness();
  assert.equal(s.mic, undefined);
  s.click();
  assert.equal(s.mic.lang, 'uk-UA');
  assert.equal(s.mic.continuous, false);
  await s.say('Сі, що в нас?');
  s.mic.onend();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0][0], '/ci/neuro');
  assert.deepEqual(JSON.parse(s.calls[0][1].body), { intent: 'status' });
  assert.equal(s.spoken.length, 1);
  assert.equal(s.spoken[0].lang, 'uk-UA');
  assert.match(s.spoken[0].text, /на зв’язку.*\d\d:\d\d:\d\d UTC/);
  s.click();
  assert.ok(s.cancelled);
});

test('second tap, panel close and late results cannot restart voice', async () => {
  const { state: s } = harness();
  s.click();
  s.click();
  assert.ok(s.mic.aborted);
  await s.say('Шо в нас');
  assert.equal(s.calls.length, 0);
  s.click();
  const pending = s.say('Шо в нас');
  s.click('close-btn');
  await pending;
  assert.ok(s.calls[0][1].signal.aborted);
  assert.equal(s.spoken.length, 0);
});

test('logo preserves drafts and does not trigger actions', async () => {
  const { state: s } = harness();
  s.nodes['signal-input'].value = 'текст';
  s.click();
  await s.say('Водяний, замов воду');
  assert.equal(s.nodes['signal-input'].value, 'текст Водяний, замов воду');
  assert.deepEqual(s.water, []);
  assert.equal(s.calls.length, 0);
});

test('voice disabled, unsupported or denied keeps text contact available', () => {
  const { state: unsupported } = harness(false);
  unsupported.click();
  assert.ok(unsupported.nodes['signal-input'].focused);
  assert.equal(unsupported.mic, undefined);
  const { state: s } = harness();
  s.nodes['s-voice'].checked = false;
  s.click();
  assert.equal(s.mic, undefined);
  s.nodes['s-voice'].checked = true;
  s.click();
  s.mic.onerror({ error: 'not-allowed' });
  assert.match(s.error, /мікрофона/);
  s.click('text-btn');
  assert.ok(s.nodes['signal-input'].focused);
  assert.equal(s.calls.length, 0);
});

test('no spoken success for invalid or failed responses', async () => {
  const { state: s, context } = harness();
  context.fetch = async () => Response.json({ result: { status: 'ok' } });
  s.click();
  await s.say('Сі, шо в нас?');
  assert.equal(s.phase, 'error');
  assert.equal(s.spoken.length, 0);
});
