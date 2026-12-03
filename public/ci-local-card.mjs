const STORAGE_KEY = 'ci.local.birthday-card.v1';
const LIFE_DAYS = 7;
const DAY_MS = 86_400_000;
const escapeXml = value => value.replace(/[<>&"']/g, c => ({'<':'&lt;', '>':'&gt;', '&':'&amp;', '"':'&quot;', "'":'&apos;'}[c]));
const dateText = (date = new Date()) =>
  [date.getFullYear(), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0')].join('-');
function utcDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const t = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0,10) === value ? t : NaN;
}

export function prepareCard(name, date, now = new Date()) {
  const clean = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f\ufffe\uffff]/g, ' ').trim() : '';
  const day = utcDay(date);
  if (!clean || clean.length > 64) throw new Error('Вкажи ім’я до 64 знаків.');
  if (!Number.isFinite(day) || day < utcDay(dateText(now))) throw new Error('Вкажи сьогоднішню або майбутню дату.');
  return {version:1, name:clean, date, preparedAt:now.toISOString()};
}

export function restoreCard(raw, now = new Date()) {
  if (!raw) return null;
  let record;
  try { record = JSON.parse(raw); } catch { return null; }
  if (record?.version !== 1 || typeof record.preparedAt !== 'string') return null;
  const t = new Date(record.preparedAt);
  if (!Number.isFinite(t.getTime()) || t.toISOString() !== record.preparedAt || t > now) return null;
  try { return prepareCard(record.name, record.date, t); } catch { return null; }
}

export function isExpired(record, now = new Date()) {
  return utcDay(dateText(now)) - utcDay(record.date) > LIFE_DAYS * DAY_MS;
}

export function cardSvg(record) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 720" role="img" aria-label="Листівка до дня народження">
  <defs><linearGradient id="b" x2="100%" y2="100%"><stop stop-color="#c7e5ff"/><stop offset="1" stop-color="#ffe8b0"/></linearGradient></defs>
  <rect width="1080" height="720" fill="url(#b)"/><rect x="64" y="64" width="952" height="592" rx="44" fill="#ffffff" fill-opacity=".68"/>
  <g text-anchor="middle" fill="#173158" font-family="system-ui,sans-serif">
  <text x="540" y="270" font-size="64" font-weight="700">З днем народження!</text>
  <svg x="120" y="312" width="840" height="100" viewBox="0 0 840 100"><text x="420" y="65" font-size="${Math.min(58, Math.floor(760 / Math.max(1,[...record.name].length)))}">${escapeXml(record.name)}</text></svg>
  <text x="540" y="500" font-size="34">Радості, тепла й гарних моментів!</text>
  </g></svg>`;
}

function mount(doc) {
  const byId = id => doc.getElementById('local-card-' + id);
  const form = byId('form');
  if (!form) return;
  const name = byId('name'), date = byId('date'), status = byId('status'), preview = byId('preview');
  const open = byId('open'), download = byId('export'), clear = byId('clear');
  let record = null;
  let preparedSvg = null;
  let visible = false;
  let error = '';
  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      record = restoreCard(raw);
      error = raw && !record ? 'Не вдалося відновити запис. Збережи нову листівку або видали старий запис.' : '';
      clear.disabled = !raw;
    } catch {
      record = null;
      error = 'Браузер не дозволяє локальне збереження.';
      clear.disabled = true;
    }
    preparedSvg = record ? cardSvg(record) : null;
    draw();
  }
  function draw() {
    const expired = record && isExpired(record);
    open.disabled = !record || Boolean(expired);
    download.disabled = open.disabled || !visible;
    open.setAttribute('aria-expanded', String(visible && !open.disabled));
    preview.hidden = !visible || open.disabled;
    preview.textContent = preview.hidden ? '' : `З днем народження, ${record.name}!\nРадості, тепла й гарних моментів!`;
    status.textContent = error || (expired ? 'Дата минула: підготуй нову листівку.' :
      record ? `Готова локально · дата події: ${record.date}` : 'Поки немає підготовленої листівки.');
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      const next = prepareCard(name.value, date.value);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      visible = false;
      load();
      form.reset();
    } catch (e) {
      status.textContent = e instanceof DOMException ? 'Не вдалося зберегти листівку в браузері.' : e.message;
    }
  });
  open.addEventListener('click', () => { visible = true; draw(); });
  download.addEventListener('click', () => {
    if (!record || !preparedSvg || isExpired(record) || !visible) return;
    const url = URL.createObjectURL(new Blob([preparedSvg], {type:'image/svg+xml;charset=utf-8'}));
    const a = doc.createElement('a');
    a.href = url;
    a.download = 'ci-birthday-card.svg';
    doc.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    status.textContent = 'Запит на завантаження передано браузеру.';
  });
  clear.addEventListener('click', () => {
    try { localStorage.removeItem(STORAGE_KEY); visible = false; form.reset(); load(); }
    catch { status.textContent = 'Не вдалося видалити локальний запис.'; }
  });
  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY || event.key === null) { visible = false; load(); }
  });
  doc.addEventListener('visibilitychange', () => { if (!doc.hidden) draw(); });
  load();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/ci-local-card-sw.js', {scope:'/ci-widget.html'}).catch(() => {
      // The mounted page still works locally when offline caching is unavailable.
    });
  }
}
if (typeof document !== 'undefined') mount(document);
