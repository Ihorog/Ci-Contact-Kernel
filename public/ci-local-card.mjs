const STORAGE_KEY = 'ci.local.birthday-card.v1';
const DRAFT_KEY = 'ci.local.birthday-draft.v1';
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

const MAX_ICS = 256 * 1024;
function unescapeCalendarText(value) {
  return value.replace(/\\([nN,;\\])/g, (_, c) => /n/i.test(c) ? ' ' : c);
}

function nextAnnualDay(first, today) {
  const start = Math.max(Number(first.slice(0, 4)), Number(today.slice(0, 4)));
  for (let year = start; year <= Math.min(9999, start + 8); year++) {
    const day = String(year).padStart(4, '0') + first.slice(4);
    if (day >= today && day >= first && Number.isFinite(utcDay(day))) return day;
  }
  return null;
}

export function readCalendarDays(text, now = new Date()) {
  if (typeof text !== 'string' || text.length > MAX_ICS) throw new Error('Файл календаря завеликий.');
  const lines = text.replace(/^\uFEFF/, '').replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  if (lines[0]?.toUpperCase() !== 'BEGIN:VCALENDAR' || lines.filter(Boolean).at(-1)?.toUpperCase() !== 'END:VCALENDAR') {
    throw new Error('Файл не схожий на календар .ics.');
  }
  const entries = [];
  const uids = new Map();
  const stack = [];
  let entry = null;
  for (const line of lines) {
    const component = /^(BEGIN|END):([A-Z0-9-]+)$/i.exec(line);
    if (component) {
      const protocol = component[1].toUpperCase();
      const value = component[2].toUpperCase();
      if (protocol === 'BEGIN') {
        if (value === 'VEVENT' && stack.length === 1 && stack[0] === 'VCALENDAR') entry = {};
        stack.push(value);
      } else {
        if (stack.at(-1) !== value) throw new Error('Некоректна структура календаря.');
        if (value === 'VEVENT' && stack.length === 2 && entry) {
          entries.push(entry);
          for (const uid of entry.uids || []) uids.set(uid, (uids.get(uid) || 0) + 1);
          entry = null;
        }
        stack.pop();
      }
      continue;
    }
    if (!entry || stack.length !== 2 || stack.at(-1) !== 'VEVENT') continue;
    const m = /^(DTSTART|SUMMARY|RRULE|RDATE|EXDATE|EXRULE|RECURRENCE-ID|STATUS|UID)((?:;[^:]*)?):(.*)$/i.exec(line);
    if (!m) continue;
    const [, rawKey, params, value] = m;
    const key = rawKey.toUpperCase();
    if (key === 'DTSTART') {
      if (entry.date !== undefined) entry.skip = true;
      const match = /^([0-9]{4})([0-9]{2})([0-9]{2})$/.exec(value);
      entry.date = /^(;VALUE=DATE)?$/i.test(params) && match ? match.slice(1).join('-') : null;
    } else if (key === 'SUMMARY') {
      entry.title = unescapeCalendarText(value).trim().slice(0,160);
    } else if (key === 'UID') {
      (entry.uids ||= []).push(value.trim());
    } else if (key === 'RRULE') {
      if (entry.annual || params || value.toUpperCase() !== 'FREQ=YEARLY') entry.skip = true;
      entry.annual = true;
    } else if (key !== 'STATUS' || value.toUpperCase() === 'CANCELLED') {
      entry.skip = true;
    }
  }
  if (stack.length) throw new Error('Некоректна структура календаря.');
  const events = [];
  const today = dateText(now);
  for (const entry of entries) {
    if (entry.skip || !entry.title || !Number.isFinite(utcDay(entry.date))) continue;
    let day = entry.date;
    if (entry.annual) {
      const [uid] = entry.uids || [];
      if (!uid || entry.uids.length !== 1 || uids.get(uid) !== 1) continue;
      day = nextAnnualDay(day, today);
    }
    if (!day || day < today) continue;
    if (events.length === 200) throw new Error('Забагато подій. Вибери менший файл календаря.');
    events.push({ date: day, title: entry.title });
  }
  return events.sort((a,b) => a.date.localeCompare(b.date));
}

export function deriveCalendarContext(today, eventDay, prepared, exported) {
  const start = utcDay(today), event = utcDay(eventDay);
  if (!Number.isFinite(start) || !Number.isFinite(event)) {
    return { step: 'SELECT_EVENT', preparationDay: null };
  }
  const preparationDay = new Date(Math.max(start, event - DAY_MS)).toISOString().slice(0, 10);
  const step = exported && prepared ? 'COMPLETE' :
    (start > event + LIFE_DAYS * DAY_MS || (!prepared && start > event)) ? 'EXPIRED' :
    prepared ? 'EXPORT' : 'CONFIRM_AND_PREPARE';
  return { step, preparationDay };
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
  const open = byId('open'), download = byId('export'), clear = byId('clear'), context = byId('context');
  const calendar = byId('ics'), eventSelect = byId('event'), calendarStatus = byId('ics-status');
  let choices = [];
  let calendarRead = 0;
  calendar.addEventListener('change', async () => {
    const readId = ++calendarRead;
    const file = calendar.files[0];
    choices = [];
    eventSelect.options.length = 1;
    eventSelect.disabled = true;
    calendarStatus.textContent = '';
    if (!file) return;
    try {
      if (file.size > MAX_ICS) throw new Error('Файл календаря завеликий.');
      const next = readCalendarDays(await file.text());
      if (readId !== calendarRead) return;
      choices = next;
      for (const {title,date} of choices) {
        const option = doc.createElement('option');
        option.textContent = `${date} · ${title}`;
        option.value = String(eventSelect.options.length - 1);
        eventSelect.append(option);
      }
      eventSelect.disabled = !choices.length;
      calendarStatus.textContent = choices.length ? 'Вибери подію, потім підтвердь ім’я для привітання.' :
        'Немає підтримуваних майбутніх подій на весь день.';
    } catch (e) { if (readId === calendarRead) calendarStatus.textContent = e.message; }
  });
  eventSelect.addEventListener('change', () => {
    const event = choices[eventSelect.value];
    if (event) {
      date.value = event.date;
      name.value = '';
      openDraft(event.date);
    } else {
      date.value = '';
      openDraft(null);
    }
  });
  date.addEventListener('change', () => {
    eventSelect.value = '';
    if (date.value) openDraft(date.value);
    else openDraft(null);
  });
  let draftDay = null;
  let record = null;
  let preparedSvg = null;
  let visible = false;
  let error = '';
  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      record = restoreCard(raw);
      const pending = localStorage.getItem(DRAFT_KEY);
      draftDay = Number.isFinite(utcDay(pending)) ? pending : null;
      if (draftDay) date.value = draftDay;
      error = raw && !record ? 'Не вдалося відновити запис. Збережи нову листівку або видали старий запис.' : '';
      clear.disabled = !raw && !draftDay;
    } catch {
      record = null;
      draftDay = null;
      error = 'Браузер не дозволяє локальне збереження.';
      clear.disabled = true;
    }
    preparedSvg = record ? cardSvg(record) : null;
    draw();
  }
  function openDraft(day) {
    draftDay = day;
    visible = false;
    try {
      if (day) localStorage.setItem(DRAFT_KEY, day);
      else localStorage.removeItem(DRAFT_KEY);
      clear.disabled = !day && !record;
    } catch {
      error = 'Браузер не дозволяє зберегти вибір події.';
    }
    draw();
  }
  function draw() {
    const expired = record && isExpired(record);
    open.disabled = !record || Boolean(expired) || Boolean(draftDay);
    download.disabled = open.disabled || !visible;
    open.setAttribute('aria-expanded', String(visible && !open.disabled));
    preview.hidden = !visible || open.disabled;
    preview.textContent = preview.hidden ? '' : `З днем народження, ${record.name}!\nРадості, тепла й гарних моментів!`;
    status.textContent = error || (draftDay ? 'Дата обрана. Підтвердь ім’я для нової листівки.' :
      expired ? 'Дата минула: підготуй нову листівку.' :
      record ? `Готова локально · дата події: ${record.date}` : 'Поки немає підготовленої листівки.');
    const {step, preparationDay} = deriveCalendarContext(dateText(), draftDay || record?.date, !!record && !draftDay, false);
    const labels = {
      SELECT_EVENT: 'Наступний крок: вибрати подію або вказати дату.',
      CONFIRM_AND_PREPARE: `Пропозиція: підготувати до ${preparationDay}.`,
      EXPIRED: 'Дата минула. Для нового плану вибери актуальну подію.',
      EXPORT: 'Підготовлено. Наступний крок: завантажити SVG.',
    };
    context.textContent = labels[step] || '';
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      const next = prepareCard(name.value, date.value);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      localStorage.removeItem(DRAFT_KEY);
      draftDay = null;
      visible = false;
      form.reset();
      load();
    } catch (e) {
      status.textContent = e instanceof DOMException ? 'Не вдалося зберегти листівку в браузері.' : e.message;
    }
  });
  open.addEventListener('click', () => { visible = true; draw(); });
  download.addEventListener('click', () => {
    if (!record || !preparedSvg || isExpired(record) || !visible || draftDay) return;
    const url = URL.createObjectURL(new Blob([preparedSvg], {type:'image/svg+xml;charset=utf-8'}));
    const a = doc.createElement('a');
    a.href = url;
    a.download = 'ci-birthday-card.svg';
    doc.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    status.textContent = 'Запит на завантаження передано браузеру.';
  });
  clear.addEventListener('click', () => {
    try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem(DRAFT_KEY); draftDay = null; visible = false; form.reset(); load(); }
    catch { status.textContent = 'Не вдалося видалити локальний запис.'; }
  });
  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY || event.key === DRAFT_KEY || event.key === null) { visible = false; load(); }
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
