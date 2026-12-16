'use strict';

// ---------------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Erzeugt DOM-Elemente sicher (kein innerHTML mit Nutzerdaten). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

class ApiError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function api(method, path, body) {
  const init = { method, headers: {}, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`/api${path}`, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && path !== '/login') {
    showLogin();
    throw new ApiError('Bitte erneut anmelden.', 401);
  }
  if (!res.ok) throw new ApiError(data?.error || `Fehler ${res.status}`, res.status, data?.details);
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.toggle('toast-err', isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3000);
}

function formatDate(ts) {
  if (!ts) return '–';
  return new Date(Number(ts)).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
}

function relativeTime(ts) {
  const diff = Date.now() - Number(ts);
  const abs = Math.abs(diff);
  const future = diff < 0;
  let text;
  if (abs < 45 * 1000) text = 'wenigen Sekunden';
  else if (abs < 60 * 60 * 1000) text = `${Math.round(abs / 60000)} Min.`;
  else if (abs < 24 * 60 * 60 * 1000) text = `${Math.round(abs / 3600000)} Std.`;
  else return formatDate(ts);
  return future ? `in ${text}` : `vor ${text}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

async function withBusy(button, fn) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '…';
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------

const state = {
  status: null,
  rules: [],
  editingId: null,
  activityCount: 30,
  activityTimer: null,
  media: null,
};

// ---------------------------------------------------------------------------
// Anmeldung
// ---------------------------------------------------------------------------

function showLogin() {
  stopActivityPolling();
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  $('#login-password').focus();
}

async function showApp() {
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  await loadStatus();
  showTab('rules');
  checkForUpdate();
}

async function checkForUpdate(force = false) {
  try {
    state.update = await api('GET', `/update/check${force ? '?force=1' : ''}`);
  } catch {
    state.update = null;
  }
  renderBanner();
  return state.update;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = $('#login-error');
  errorEl.classList.add('hidden');
  try {
    await api('POST', '/login', { password: $('#login-password').value });
    $('#login-password').value = '';
    await showApp();
  } catch (err) {
    errorEl.textContent = err.message;
    errorEl.classList.remove('hidden');
  }
});

$('#logout-btn').addEventListener('click', async () => {
  await api('POST', '/logout', {}).catch(() => {});
  showLogin();
});

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

function showTab(name) {
  for (const panel of $$('.tab-panel')) panel.classList.toggle('hidden', panel.id !== `tab-${name}`);
  for (const tab of $$('.tab')) tab.classList.toggle('active', tab.dataset.tab === name || (name === 'editor' && tab.dataset.tab === 'rules'));
  stopActivityPolling();
  if (name === 'rules') loadRules();
  if (name === 'activity') startActivityPolling();
  if (name === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

$('#tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) showTab(tab.dataset.tab);
});

// ---------------------------------------------------------------------------
// Status / Konto
// ---------------------------------------------------------------------------

async function loadStatus() {
  try {
    state.status = await api('GET', '/status');
  } catch {
    return;
  }
  renderAccountBadge();
  renderBanner();
}

function renderAccountBadge() {
  const badge = $('#account-badge');
  badge.replaceChildren();
  const acc = state.status?.account;
  if (acc?.connected && acc.username) {
    if (acc.profile_picture_url) {
      // Instagram-Bildlinks laufen nach einiger Zeit ab -> dann einfach ausblenden
      const img = el('img', { src: acc.profile_picture_url, alt: '' });
      img.addEventListener('error', () => img.remove());
      badge.append(img);
    }
    badge.append(el('span', { class: 'dot dot-ok' }), el('span', { text: `@${acc.username}` }));
  } else {
    badge.append(el('span', { class: 'dot dot-err' }), el('span', { class: 'muted', text: 'Nicht verbunden' }));
  }
}

function renderBanner() {
  const banner = $('#banner');
  banner.replaceChildren();
  const s = state.status;
  if (!s) return;
  const problems = [];
  if (!s.account.connected) problems.push('Kein Instagram-Konto verbunden');
  if (!s.polling.enabled) {
    if (!s.webhook.app_secret_set) problems.push('IG_APP_SECRET fehlt');
    if (!s.webhook.verify_token_set) problems.push('IG_VERIFY_TOKEN fehlt');
  }
  if (s.account.token_refresh_error) problems.push('Token-Verlängerung fehlgeschlagen');
  if (state.update?.update_available) {
    const upd = el('a', { href: '#', text: 'Ansehen & installieren →' });
    upd.addEventListener('click', (e) => {
      e.preventDefault();
      showTab('settings');
    });
    banner.append(el('div', { class: 'banner banner-info' }, `🆕 Neue Version ${state.update.latest} verfügbar. `, upd));
  }
  if (problems.length === 0) return;
  const link = el('a', { href: '#', text: 'Zu den Einstellungen →' });
  link.addEventListener('click', (e) => {
    e.preventDefault();
    showTab('settings');
  });
  banner.append(el('div', { class: 'banner banner-warn' }, `⚠️ ${problems.join(' · ')}. `, link));
}

// ---------------------------------------------------------------------------
// Automationen
// ---------------------------------------------------------------------------

const MATCH_LABELS = {
  contains: 'Kommentar enthält',
  exact: 'Kommentar ist genau',
  any: 'Jeder Kommentar',
};

async function loadRules() {
  const list = $('#rules-list');
  try {
    state.rules = await api('GET', '/rules');
  } catch (err) {
    list.replaceChildren(el('p', { class: 'error', text: err.message }));
    return;
  }
  renderRules();
}

function renderRules() {
  const list = $('#rules-list');
  list.replaceChildren();
  if (state.rules.length === 0) {
    list.append(
      el(
        'div',
        { class: 'card empty' },
        el('div', { class: 'big', text: '🤖' }),
        el('p', { text: 'Noch keine Automation. Leg los mit deiner ersten!' }),
        el('button', { class: 'btn btn-primary', text: '+ Neue Automation', onclick: () => openEditor(null) }),
      ),
    );
    return;
  }

  for (const rule of state.rules) {
    const toggle = el('input', { type: 'checkbox', checked: rule.enabled, 'aria-label': 'Aktiv' });
    toggle.addEventListener('change', () => toggleRule(rule, toggle));

    const trigger =
      rule.match_type === 'any'
        ? el('span', { text: '⚡ Jeder Kommentar' })
        : el('span', {}, `⚡ ${MATCH_LABELS[rule.match_type]}: `, ...rule.keywords.map((k) => el('span', { class: 'chip', text: k })));

    const actions = [];
    if (rule.dm_enabled) actions.push('✉️ DM');
    if (rule.reply_enabled) {
      actions.push(
        `💬 Antwort (${plural(rule.reply_variants.length, 'Variante', 'Varianten')}${rule.dm_enabled && rule.reply_only_when_quiet !== false ? ', bei Andrang nur DM' : ''})`,
      );
    }

    const scope = rule.media_ids.length === 0 ? '🖼️ Alle Beiträge' : `🖼️ ${plural(rule.media_ids.length, 'Beitrag', 'Beiträge')}`;
    const s = rule.stats;

    list.append(
      el(
        'div',
        { class: `rule${rule.enabled ? '' : ' disabled'}` },
        el('label', { class: 'switch', title: rule.enabled ? 'Aktiv' : 'Pausiert' }, toggle, el('span')),
        el(
          'div',
          {},
          el('div', { class: 'rule-title', text: rule.name }),
          el(
            'div',
            { class: 'rule-meta' },
            trigger,
            el('span', { text: scope }),
            el('span', { text: actions.join(' + ') }),
            el('span', { text: `📊 ${s.matched}× ausgelöst · ${plural(s.dms_sent, 'DM', 'DMs')} · ${plural(s.replies_sent, 'Antwort', 'Antworten')}` }),
            s.dms_pending ? el('span', { class: 'muted', text: `⏳ ${s.dms_pending} DM${s.dms_pending === 1 ? '' : 's'} in der Warteschlange` }) : null,
            s.dms_failed ? el('span', { class: 'error', text: `⚠️ ${s.dms_failed} DM${s.dms_failed === 1 ? '' : 's'} fehlgeschlagen` }) : null,
          ),
        ),
        el(
          'div',
          { class: 'rule-actions' },
          el('button', { class: 'btn btn-sm', text: 'Bearbeiten', onclick: () => openEditor(rule) }),
          el('button', { class: 'btn btn-sm btn-ghost', text: 'Kopieren', onclick: () => duplicateRule(rule) }),
          el('button', { class: 'btn btn-sm btn-ghost btn-danger', text: 'Löschen', onclick: () => deleteRule(rule) }),
        ),
      ),
    );
  }
}

function ruleToPayload(rule) {
  const { id, stats, created_at, updated_at, ...rest } = rule;
  return rest;
}

async function toggleRule(rule, input) {
  try {
    await api('PUT', `/rules/${rule.id}`, { ...ruleToPayload(rule), enabled: input.checked });
    toast(input.checked ? `„${rule.name}“ ist aktiv` : `„${rule.name}“ ist pausiert`);
    loadRules();
  } catch (err) {
    input.checked = !input.checked;
    toast(err.message, true);
  }
}

async function duplicateRule(rule) {
  try {
    await api('POST', '/rules', { ...ruleToPayload(rule), name: `${rule.name} (Kopie)`.slice(0, 100), enabled: false });
    toast('Kopie erstellt (pausiert)');
    loadRules();
  } catch (err) {
    toast(err.message, true);
  }
}

async function deleteRule(rule) {
  if (!confirm(`Automation „${rule.name}“ wirklich löschen?`)) return;
  try {
    await api('DELETE', `/rules/${rule.id}`);
    toast('Automation gelöscht');
    loadRules();
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------------------------------------------------------------------------
// Editor
// ---------------------------------------------------------------------------

const form = $('#rule-form');

function setField(name, value) {
  const fields = form.elements[name];
  if (fields instanceof RadioNodeList) {
    for (const f of fields) f.checked = f.value === value;
  } else if (fields.type === 'checkbox') {
    fields.checked = !!value;
  } else {
    fields.value = value ?? '';
  }
}

function openEditor(rule) {
  state.editingId = rule ? rule.id : null;
  $('#editor-title').textContent = rule ? 'Automation bearbeiten' : 'Neue Automation';
  $('#editor-errors').classList.add('hidden');
  form.reset();

  const r = rule || {
    name: '',
    enabled: true,
    match_type: 'contains',
    keywords: [],
    media_ids: [],
    reply_enabled: true,
    reply_variants: [],
    dm_enabled: true,
    dm_text: '',
    dm_button_title: '',
    dm_button_url: '',
    once_per_user: true,
    reply_only_when_quiet: true,
    delay_seconds: 10,
    priority: 100,
  };
  setField('name', r.name);
  setField('enabled', r.enabled);
  setField('match_type', r.match_type);
  setField('keywords', r.keywords.join(', '));
  setField('scope', r.media_ids.length ? 'some' : 'all');
  setField('media_ids', r.media_ids.join(', '));
  setField('reply_enabled', r.reply_enabled);
  setField('reply_variants', r.reply_variants.join('\n'));
  setField('dm_enabled', r.dm_enabled);
  setField('dm_text', r.dm_text);
  setField('dm_button_title', r.dm_button_title);
  setField('dm_button_url', r.dm_button_url);
  setField('once_per_user', r.once_per_user);
  setField('reply_only_when_quiet', r.reply_only_when_quiet !== false);
  setField('delay_seconds', r.delay_seconds);
  setField('priority', r.priority);

  $('#media-grid').replaceChildren();
  $('#media-status').textContent = '';
  $('#button-hint').classList.toggle('hidden', !state.status?.limits?.buttons_unsupported);
  updateEditorVisibility();
  showTab('editor');
  if (r.media_ids.length) loadMedia();
}

function updateEditorVisibility() {
  const matchType = form.elements.match_type.value;
  $('#keywords-field').classList.toggle('hidden', matchType === 'any');
  $('#media-picker').classList.toggle('hidden', form.elements.scope.value !== 'some');
  $('#dm-fields').classList.toggle('hidden', !form.elements.dm_enabled.checked);
  $('#reply-fields').classList.toggle('hidden', !form.elements.reply_enabled.checked);
}

form.addEventListener('change', (e) => {
  updateEditorVisibility();
  if (e.target.name === 'scope' && e.target.value === 'some' && !state.media) loadMedia();
});

$('#new-rule-btn').addEventListener('click', () => openEditor(null));
$('#editor-cancel').addEventListener('click', () => showTab('rules'));

function selectedMediaIds() {
  return form.elements.media_ids.value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function loadMedia() {
  const status = $('#media-status');
  status.textContent = 'Lade Beiträge …';
  try {
    state.media = await api('GET', '/media');
    status.textContent = state.media.length ? `${state.media.length} Beiträge – anklicken zum Auswählen` : 'Keine Beiträge gefunden.';
    renderMediaGrid();
  } catch (err) {
    status.textContent = err.message;
  }
}

function renderMediaGrid() {
  const grid = $('#media-grid');
  grid.replaceChildren();
  const selected = new Set(selectedMediaIds());
  for (const m of state.media || []) {
    const thumb = m.media_type === 'VIDEO' ? m.thumbnail_url : m.media_url || m.thumbnail_url;
    const item = el(
      'button',
      { type: 'button', class: `media-item${selected.has(m.id) ? ' selected' : ''}`, title: m.caption || m.id },
      thumb ? el('img', { src: thumb, alt: '', loading: 'lazy' }) : el('div', { class: 'placeholder', text: m.media_type }),
      el('div', { class: 'cap', text: m.caption || formatDate(Date.parse(m.timestamp)) }),
    );
    item.addEventListener('click', () => {
      const ids = new Set(selectedMediaIds());
      if (ids.has(m.id)) ids.delete(m.id);
      else ids.add(m.id);
      form.elements.media_ids.value = [...ids].join(', ');
      item.classList.toggle('selected', ids.has(m.id));
    });
    grid.append(item);
  }
}

$('#load-media-btn').addEventListener('click', loadMedia);
form.elements.media_ids.addEventListener('input', () => state.media && renderMediaGrid());

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = form.elements;
  const scopeSome = f.scope.value === 'some';
  const payload = {
    name: f.name.value,
    enabled: f.enabled.checked,
    match_type: f.match_type.value,
    keywords: f.keywords.value,
    media_ids: scopeSome ? selectedMediaIds() : [],
    reply_enabled: f.reply_enabled.checked,
    reply_variants: f.reply_variants.value,
    dm_enabled: f.dm_enabled.checked,
    dm_text: f.dm_text.value,
    dm_button_title: f.dm_button_title.value,
    dm_button_url: f.dm_button_url.value,
    once_per_user: f.once_per_user.checked,
    reply_only_when_quiet: f.reply_only_when_quiet.checked,
    delay_seconds: f.delay_seconds.value,
    priority: f.priority.value,
  };

  const errorsEl = $('#editor-errors');
  const showErrors = (list) => {
    errorsEl.replaceChildren(el('ul', {}, list.map((m) => el('li', { text: m }))));
    errorsEl.classList.remove('hidden');
    window.scrollTo(0, 0);
  };
  if (scopeSome && payload.media_ids.length === 0) {
    showErrors(['Bitte mindestens einen Beitrag auswählen – oder „Alle Beiträge“ wählen.']);
    return;
  }

  try {
    if (state.editingId) {
      const saved = await api('PUT', `/rules/${state.editingId}`, payload);
      toast(
        saved.pending_updated > 0
          ? `Gespeichert ✓ – auch die ${saved.pending_updated} wartenden Nachrichten verwenden jetzt den neuen Text und Link.`
          : 'Automation gespeichert ✓',
      );
    } else {
      await api('POST', '/rules', payload);
      toast('Automation gespeichert ✓');
    }
    showTab('rules');
  } catch (err) {
    showErrors(err.details && err.details.length ? err.details : [err.message]);
  }
});

// ---------------------------------------------------------------------------
// Aktivität
// ---------------------------------------------------------------------------

const STATUS_BADGES = {
  matched: ['b-ok', '✓ Automation ausgelöst'],
  no_match: ['b-muted', 'Keine passende Automation'],
  skipped: ['b-warn', 'Übersprungen'],
  ignored: ['b-muted', 'Ignoriert'],
};

const JOB_LABELS = { dm: '✉️ DM', reply: '💬 Antwort' };

function jobBadge(job) {
  const label = JOB_LABELS[job.type] || job.type;
  switch (job.status) {
    case 'done':
      return el('span', { class: 'badge b-ok', text: `${label} gesendet` });
    case 'pending':
      return el('span', {
        class: 'badge b-info',
        text: job.attempts > 0 ? `${label}: neuer Versuch ${relativeTime(job.run_at)}` : `${label} geplant (${relativeTime(job.run_at)})`,
      });
    case 'running':
      return el('span', { class: 'badge b-info', text: `${label} wird gesendet …` });
    default:
      return el('span', { class: 'badge b-err', text: `${label} fehlgeschlagen` });
  }
}

function renderStats() {
  const s = state.status;
  const box = $('#stats');
  box.replaceChildren();
  if (!s) return;
  const items = [
    [s.comments_total, 'Kommentare empfangen'],
    [s.jobs.done, 'Nachrichten gesendet'],
    [s.jobs.pending + s.jobs.running, 'In der Warteschlange'],
    [s.jobs.failed, 'Fehlgeschlagen'],
  ];
  for (const [num, lbl] of items) box.append(el('div', { class: 'stat' }, el('div', { class: 'num', text: num }), el('div', { class: 'lbl', text: lbl })));
  renderLimitNotice();
}

/** Hinweise, wenn Instagram bremst bzw. Nachrichten wegen des Limits nachgeholt werden können. */
function renderLimitNotice() {
  const box = $('#limit-notice');
  box.replaceChildren();
  const limits = state.status?.limits;
  if (!limits) return;
  const waiting = (state.status.jobs.pending || 0) + (state.status.jobs.running || 0);
  if (limits.paused_until && limits.paused_until > Date.now()) {
    const time = new Date(limits.paused_until).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    box.append(
      el('div', { class: 'banner banner-info' }, `⏸️ Instagram bremst kurz (zu viele Anfragen). Um ${time} Uhr geht es automatisch weiter – du musst nichts tun.`),
    );
  } else if (waiting > 10 && limits.pacing_seconds >= 5) {
    const perMinute = 60 / limits.pacing_seconds;
    const pace = perMinute >= 1 ? `etwa ${Math.round(perMinute)} Nachrichten pro Minute` : `etwa 1 Nachricht alle ${Math.round(limits.pacing_seconds / 60)} Min.`;
    const restMin = Math.ceil((waiting * limits.pacing_seconds) / 60);
    const rest = restMin < 60 ? `ca. ${restMin} Min.` : `ca. ${Math.floor(restMin / 60)} Std. ${restMin % 60} Min.`;
    box.append(
      el(
        'div',
        { class: 'banner banner-info' },
        `📤 Die Warteschlange wird gleichmäßig abgearbeitet: ${pace} – so viel, wie Instagram erlaubt. Voraussichtlich fertig in ${rest}`,
      ),
    );
  }
  if (limits.retryable_failed > 0) {
    const btn = el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Alle erneut senden' });
    btn.addEventListener('click', () =>
      withBusy(btn, async () => {
        try {
          const res = await api('POST', '/jobs/retry-failed', {});
          toast(`${plural(res.count, 'Nachricht wird', 'Nachrichten werden')} nach und nach erneut gesendet`);
          loadActivity();
        } catch (err) {
          toast(err.message, true);
        }
      }),
    );
    box.append(
      el(
        'div',
        { class: 'banner banner-warn row gap wrap' },
        el('span', {
          text: `⚠️ ${plural(limits.retryable_failed, 'Nachricht ist', 'Nachrichten sind')} wegen eines Instagram-Limits fehlgeschlagen und ${limits.retryable_failed === 1 ? 'kann' : 'können'} nachgeholt werden.`,
        }),
        btn,
      ),
    );
  }
}

async function retryJob(job) {
  try {
    await api('POST', `/jobs/${job.id}/retry`, {});
    toast('Wird erneut gesendet');
    loadActivity();
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadActivity() {
  const list = $('#activity-list');
  let data;
  try {
    [data] = await Promise.all([api('GET', `/comments?limit=${state.activityCount}`), loadStatus()]);
  } catch (err) {
    list.replaceChildren(el('p', { class: 'error', text: err.message }));
    return false;
  }
  renderStats();
  renderActivityMeta();
  list.replaceChildren();
  if (data.items.length === 0) {
    list.append(
      el(
        'div',
        { class: 'card empty' },
        el('div', { class: 'big', text: '📭' }),
        el('p', { text: 'Noch keine Kommentare empfangen. Sobald der Webhook eingerichtet ist, erscheinen sie hier.' }),
      ),
    );
  }
  for (const c of data.items) {
    const [cls, label] = STATUS_BADGES[c.status] || ['b-muted', c.status];
    const foot = el('div', { class: 'event-foot' }, el('span', { class: `badge ${cls}`, text: label }));
    if (c.rule_name) foot.append(el('span', { class: 'chip', text: c.rule_name }));
    if (c.note) foot.append(el('span', { class: 'muted', text: c.note }));
    for (const job of c.jobs) {
      foot.append(jobBadge(job));
      if (job.status === 'failed') {
        foot.append(el('button', { class: 'btn btn-sm', text: 'Erneut senden', onclick: () => retryJob(job) }));
      }
      if (job.last_error && job.status !== 'done') foot.append(el('div', { class: 'job-error', text: `${JOB_LABELS[job.type]}: ${job.last_error}` }));
    }
    list.append(
      el(
        'div',
        { class: 'event' },
        el(
          'div',
          { class: 'event-head' },
          el('span', {}, el('span', { class: 'event-user', text: `@${c.from_username || 'unbekannt'}` }), c.parent_id ? ' · Antwort im Thread' : ''),
          el('span', { title: formatDate(c.received_at), text: relativeTime(c.received_at) }),
        ),
        el('div', { class: 'event-text', text: c.text || '(leer)' }),
        foot,
      ),
    );
  }
  $('#more-activity').classList.toggle('hidden', data.items.length >= data.total || state.activityCount >= 200);
  return true;
}

/** "Stand: …" und wann zuletzt bei Instagram nach neuen Kommentaren geschaut wurde. */
function renderActivityMeta() {
  const box = $('#activity-meta');
  if (!box) return;
  const time = new Date().toLocaleTimeString('de-DE');
  const p = state.status?.polling;
  let text = `Stand: ${time}.`;
  if (p?.enabled) {
    text += p.last_run_at
      ? ` Bei Instagram zuletzt nach neuen Kommentaren geschaut: ${relativeTime(p.last_run_at)} (automatisch etwa jede Minute, bei viel Betrieb seltener).`
      : ' Das Tool schaut automatisch etwa jede Minute bei Instagram nach neuen Kommentaren.';
  }
  box.textContent = text;

  // Übersicht der letzten Stunde (echte Zahlen von Instagram)
  const h = state.status?.limits?.last_hour;
  if (h && h.total > 0) {
    const parts = [
      plural(h.dm, 'DM', 'DMs'),
      plural(h.reply, 'öffentliche Antwort', 'öffentliche Antworten'),
      `${h.poll}× nachgeschaut`,
    ];
    if (h.rejected) parts.push(`${h.rejected}× von Instagram gebremst`);
    const lanes = state.status.limits.lanes || [];
    const laneText = (l) => {
      const bits = [];
      if (lanes.length > 1) bits.push(`${l.sent_last_hour} gesendet`);
      bits.push(l.paused_until ? 'gerade gebremst' : `Tempo: 1 Nachricht alle ${l.interval_seconds} s`);
      if (l.estimated_limit) bits.push(`Limit ca. ${l.estimated_limit}/Std.`);
      return lanes.length > 1 ? `${l.name}: ${bits.join(', ')}` : bits.join(' · ');
    };
    const perApp = lanes.length ? ` · ${lanes.map(laneText).join(' · ')}` : '';
    box.append(
      el('br'),
      el('strong', { text: 'Letzte Stunde: ' }),
      `${parts.join(' · ')} – insgesamt ${h.total} Anfragen an Instagram${perApp}.`,
    );
  }
}

function startActivityPolling() {
  loadActivity();
  state.activityTimer = setInterval(() => {
    if (!document.hidden) loadActivity();
  }, 10000);
}

function stopActivityPolling() {
  clearInterval(state.activityTimer);
  state.activityTimer = null;
}

$('#refresh-activity').addEventListener('click', (e) =>
  withBusy(e.currentTarget, async () => {
    const ok = await loadActivity();
    if (ok) toast('Aktualisiert ✓');
  }),
);
$('#more-activity').addEventListener('click', () => {
  state.activityCount = Math.min(state.activityCount + 30, 200);
  loadActivity();
});

// ---------------------------------------------------------------------------
// Testen
// ---------------------------------------------------------------------------

$('#test-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = $('#test-result');
  out.replaceChildren();
  let res;
  try {
    res = await api('POST', '/test', {
      text: $('#test-text').value,
      username: $('#test-username').value,
      media_id: $('#test-media').value,
    });
  } catch (err) {
    out.append(el('p', { class: 'error', text: err.message }));
    return;
  }

  if (!res.matched) {
    out.append(
      el(
        'div',
        { class: 'card' },
        el('h2', { text: '✗ Keine Automation würde reagieren' }),
        res.hint ? el('p', { class: 'muted', text: res.hint }) : el('p', { class: 'muted', text: 'Prüfe Schlüsselwörter, Auslöser-Art und ausgewählte Beiträge.' }),
      ),
    );
    return;
  }

  const preview = el('div', { class: 'preview' });
  if (res.actions.dm) {
    const bubble = el('div', { class: 'bubble bubble-dm' }, res.actions.dm.text);
    if (res.actions.dm.button) bubble.append(el('span', { class: 'bubble-btn', text: res.actions.dm.button.title }));
    preview.append(el('div', { class: 'muted', text: '✉️ Direktnachricht' }), bubble);
  }
  if (res.actions.reply) {
    preview.append(el('div', { class: 'muted', text: '💬 Öffentliche Antwort (eine zufällige Variante)' }), el('div', { class: 'bubble', text: res.actions.reply.message }));
  }
  out.append(
    el(
      'div',
      { class: 'card' },
      el('h2', { text: `✓ „${res.rule.name}“ würde reagieren` }),
      el(
        'p',
        { class: 'muted' },
        res.keyword === '*' ? 'Auslöser: jeder Kommentar' : `Erkanntes Schlüsselwort: „${res.keyword}“`,
        ` · Verzögerung ca. ${res.delay_seconds} s`,
        res.rule.once_per_user ? ' · nur einmal pro Person' : '',
      ),
      preview,
    ),
  );
});

// ---------------------------------------------------------------------------
// Einstellungen
// ---------------------------------------------------------------------------

function check(ok, yes, no) {
  return el('span', { class: `badge ${ok ? 'b-ok' : 'b-err'}`, text: ok ? `✓ ${yes}` : `✗ ${no}` });
}

async function renderSettings() {
  await loadStatus();
  const s = state.status;
  const box = $('#settings-content');
  box.replaceChildren();
  if (!s) return;
  const acc = s.account;

  // --- Mit Meta verbinden (Unified login) ---
  let oauth = { app_id: '', config_id: '', redirect_uri: `${location.origin}/auth/callback`, has_secret: false };
  try {
    oauth = await api('GET', '/oauth/settings');
  } catch {
    /* Standardwerte */
  }
  const appIdInput = el('input', { type: 'text', inputmode: 'numeric', value: oauth.app_id, placeholder: 'z. B. 1004342882734337', autocomplete: 'off' });
  const appSecretInput = el('input', {
    type: 'password',
    placeholder: oauth.has_secret ? '•••••••• (gespeichert – leer lassen, um ihn zu behalten)' : '32 Zeichen, z. B. 3f9c…',
    autocomplete: 'off',
  });
  const configIdInput = el('input', { type: 'text', inputmode: 'numeric', value: oauth.config_id, placeholder: 'z. B. 1234567890123456', autocomplete: 'off' });
  const redirectInput = el('input', { type: 'text', value: oauth.redirect_uri });
  const copyRedirectBtn = el('button', { class: 'btn', type: 'button', text: 'Kopieren' });
  copyRedirectBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(redirectInput.value);
      toast('Kopiert ✓');
    } catch {
      redirectInput.select();
    }
  });
  // Liegt die Weiterleitungs-URL nicht auf diesem Tool (z. B. https://localhost, weil Meta https verlangt),
  // kann der Browser nach der Anmeldung nicht automatisch zurückkommen -> Adresse von Hand einfügen.
  const isManual = () => {
    try {
      return new URL(redirectInput.value).origin !== location.origin;
    } catch {
      return true;
    }
  };
  const loginBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Bei Meta anmelden' });
  loginBtn.addEventListener('click', () =>
    withBusy(loginBtn, async () => {
      // Im Hand-Modus in neuem Tab öffnen, damit dieses Fenster mit dem Einfügefeld offen bleibt.
      // (Tab sofort beim Klick öffnen, sonst blockiert der Browser das Pop-up.)
      const tab = isManual() ? window.open('about:blank', '_blank') : null;
      if (tab) tab.opener = null;
      try {
        const res = await api('POST', '/oauth/start', {
          app_id: appIdInput.value,
          app_secret: appSecretInput.value,
          config_id: configIdInput.value,
          redirect_uri: redirectInput.value,
        });
        if (tab) {
          tab.location.href = res.login_url;
          toast('Meta wurde in einem neuen Tab geöffnet');
          pasteInput.focus();
        } else {
          window.location.href = res.login_url;
        }
      } catch (err) {
        if (tab) tab.close();
        toast(err.message, true);
      }
    }),
  );
  const pasteInput = el('input', { type: 'text', placeholder: 'https://…?code=…', autocomplete: 'off' });
  const pasteBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Verbinden' });
  pasteBtn.addEventListener('click', () =>
    withBusy(pasteBtn, async () => {
      try {
        const res = await api('POST', '/oauth/exchange', { input: pasteInput.value });
        toast(`Verbunden mit @${res.username} ✓`);
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );

  const step2Text = el('p', { class: 'hint' });
  const updateStep2 = () => {
    step2Text.textContent = isManual()
      ? 'Nach der Anmeldung bei Meta landet der neue Tab auf der Weiterleitungs-Adresse – die Seite ist evtl. leer, zeigt „Success“ oder einen Fehler. Das ist normal! ' +
        'Kopiere die komplette Adresse aus der Adresszeile dieses Tabs (sie enthält „?code=“) und füge sie hier ein:'
      : 'Normalerweise kommst du nach der Anmeldung automatisch hierher zurück. Falls stattdessen eine Fehlerseite erscheint, kopiere die komplette Adresse aus der Adresszeile und füge sie hier ein:';
  };
  redirectInput.addEventListener('input', updateStep2);
  updateStep2();

  box.append(
    el(
      'div',
      { class: 'card' },
      el('h2', { text: 'Mit Meta verbinden (für neue Apps mit „Unified login“)' }),
      el('p', {
        class: 'hint',
        text: 'Trage die Werte aus dem Meta-Entwicklerportal ein, melde dich bei Meta an – danach holt das Tool den Token selbst ab.',
      }),
      el(
        'div',
        { class: 'grid-2' },
        el('div', {}, el('label', {}, 'App-ID ', el('span', { class: 'muted', text: '(App-Einstellungen → Grundlegendes)' })), appIdInput),
        el('div', {}, el('label', {}, 'App-Geheimschlüssel ', el('span', { class: 'muted', text: '(gleiche Seite, „Anzeigen“)' })), appSecretInput),
      ),
      el('label', {}, 'Konfigurations-ID ', el('span', { class: 'muted', text: '(bei „API setup with Unified login“ nach dem Erstellen der Konfiguration)' })),
      configIdInput,
      el('label', {}, 'Weiterleitungs-URL ', el('span', { class: 'muted', text: '(genau so bei Meta unter „Neue Weiterleitungs-URL registrieren“ eintragen)' })),
      el('div', { class: 'copy-row' }, redirectInput, copyRedirectBtn),
      el('h3', { class: 'step', text: 'Schritt 1' }),
      el('div', { class: 'row gap wrap' }, loginBtn),
      el('h3', { class: 'step', text: 'Schritt 2' }),
      step2Text,
      el('div', { class: 'copy-row' }, pasteInput, pasteBtn),
    ),
  );

  // --- Konto ---
  const unified = acc.api_mode === 'facebook';
  const tokenInput = el('input', { type: 'password', placeholder: 'IGAA… oder EAA…', autocomplete: 'off' });
  const accountIdInput = el('input', { type: 'text', inputmode: 'numeric', placeholder: 'z. B. 17841400000000000', autocomplete: 'off' });
  const saveBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Speichern & prüfen' });
  saveBtn.addEventListener('click', () =>
    withBusy(saveBtn, async () => {
      try {
        const res = await api('POST', '/account/token', { access_token: tokenInput.value, account_id: accountIdInput.value });
        toast(`Verbunden mit @${res.username} ✓`);
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );
  const refreshBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Token jetzt verlängern' });
  refreshBtn.addEventListener('click', () =>
    withBusy(refreshBtn, async () => {
      try {
        await api('POST', '/account/refresh-token', {});
        toast('Token verlängert ✓');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );
  const reloadBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Verbindung prüfen' });
  reloadBtn.addEventListener('click', () =>
    withBusy(reloadBtn, async () => {
      try {
        await api('POST', '/account/reload', {});
        toast('Verbindung funktioniert ✓');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );

  const tokenRows = unified
    ? [el('dt', { text: 'Gültig bis' }), el('dd', { text: 'läuft nicht ab (System-User-Token)' })]
    : [
        el('dt', { text: 'Zuletzt verlängert' }),
        el('dd', { text: acc.token_refreshed_at ? formatDate(acc.token_refreshed_at) : 'noch nie (passiert automatisch wöchentlich)' }),
        el('dt', { text: 'Gültig bis' }),
        el('dd', { text: acc.token_expires_at ? formatDate(acc.token_expires_at) : 'unbekannt (60 Tage ab Erstellung)' }),
      ];

  const accountInfo = acc.connected
    ? el(
        'dl',
        { class: 'kv' },
        el('dt', { text: 'Konto' }),
        el('dd', { text: acc.username ? `@${acc.username}${acc.name ? ` (${acc.name})` : ''}` : 'Token gespeichert, Konto unbekannt' }),
        el('dt', { text: 'Instagram-Konto-ID' }),
        el('dd', { text: acc.user_id || '–' }),
        el('dt', { text: 'Verbindungsart' }),
        el('dd', { text: unified ? 'Unified login (graph.facebook.com)' : 'Instagram-Login (graph.instagram.com)' }),
        el('dt', { text: 'Token gespeichert' }),
        el('dd', { text: formatDate(acc.token_saved_at) }),
        ...tokenRows,
        acc.token_refresh_error && !unified ? el('dt', { text: 'Letzter Fehler' }) : null,
        acc.token_refresh_error && !unified ? el('dd', { class: 'error', text: acc.token_refresh_error }) : null,
      )
    : el('p', { class: 'muted', text: 'Noch kein Konto verbunden.' });

  box.append(
    el(
      'div',
      { class: 'card' },
      el('h2', {}, 'Instagram-Konto ', check(acc.connected, 'verbunden', 'nicht verbunden')),
      accountInfo,
      acc.connected ? el('div', { class: 'row gap wrap' }, reloadBtn, unified ? null : refreshBtn) : null,
      el('label', { text: acc.connected ? 'Neuen Access Token eintragen' : 'Access Token eintragen' }),
      el('div', { class: 'copy-row' }, tokenInput, saveBtn),
      el('label', {}, 'Instagram-Konto-ID ', el('span', { class: 'muted', text: '(nur bei „Unified login“ nötig, falls das Konto nicht automatisch gefunden wird)' })),
      accountIdInput,
      el('p', {
        class: 'hint',
        text:
          'Den Token erzeugst du im Meta-Entwicklerportal unter „Anwendungsfälle → Anpassen“: bei neuen Apps über „API setup with Unified login“ (Token läuft nicht ab), ' +
          'bei älteren Apps über „API-Einrichtung mit Instagram-Login → Zugriffsschlüssel generieren“ (wird automatisch alle 7 Tage verlängert). Das Tool erkennt die Art automatisch.',
      }),
    ),
  );

  // --- Zweite Meta-App ---
  if (acc.connected) box.append(await renderSecondAppCard());

  // --- Webhook ---
  const urlInput = el('input', { type: 'text', readonly: true, value: s.webhook.url });
  const copyBtn = el('button', { class: 'btn', type: 'button', text: 'Kopieren' });
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(s.webhook.url);
      toast('Kopiert ✓');
    } catch {
      urlInput.select();
    }
  });
  const subscribeBtn = el('button', { class: 'btn', type: 'button', text: 'Kommentar-Webhooks abonnieren' });
  subscribeBtn.addEventListener('click', () =>
    withBusy(subscribeBtn, async () => {
      try {
        await api('POST', '/account/subscribe', {});
        toast('Webhooks für Kommentare abonniert ✓');
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );

  box.append(
    el(
      'div',
      { class: 'card' },
      el('h2', { text: s.polling.enabled ? 'Webhook (optional – im Abfrage-Modus nicht nötig)' : 'Webhook' }),
      el('label', { text: 'Rückruf-URL (im Meta-Entwicklerportal eintragen)' }),
      el('div', { class: 'copy-row' }, urlInput, copyBtn),
      el('p', { class: 'hint', text: 'Muss eine öffentlich erreichbare https-Adresse sein. Als „Überprüfungstoken“ trägst du den Wert von IG_VERIFY_TOKEN ein.' }),
      el(
        'div',
        { class: 'row gap wrap' },
        check(s.webhook.app_secret_set, 'IG_APP_SECRET gesetzt', 'IG_APP_SECRET fehlt'),
        check(s.webhook.verify_token_set, 'IG_VERIFY_TOKEN gesetzt', 'IG_VERIFY_TOKEN fehlt'),
      ),
      el('p', { class: 'hint', text: 'Nach dem Verbinden des Kontos einmal abonnieren, damit Instagram neue Kommentare meldet:' }),
      subscribeBtn,
    ),
  );

  // --- Abfrage-Modus ---
  const pollBtn = el('button', { class: 'btn', type: 'button', text: 'Jetzt nach neuen Kommentaren schauen' });
  pollBtn.addEventListener('click', () =>
    withBusy(pollBtn, async () => {
      try {
        const res = await api('POST', '/poll-now', {});
        toast(`${plural(res.checked, 'Beitrag', 'Beiträge')} geprüft, ${plural(res.new, 'neuer Kommentar', 'neue Kommentare')}`);
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );
  box.append(
    el(
      'div',
      { class: 'card' },
      el('h2', {}, 'Abfrage-Modus ', check(s.polling.enabled, `aktiv (alle ${s.polling.interval_seconds} s)`, 'aus')),
      el('p', {
        class: 'hint',
        text:
          'Holt neue Kommentare regelmäßig selbst ab – praktisch, solange deine Meta-App noch nicht live ist bzw. keinen „Advanced Access“ für Kommentar-Webhooks hat, und als Absicherung zum Webhook. ' +
          'Einschalten mit der Umgebungsvariable POLL_INTERVAL_SECONDS (z. B. 60).',
      }),
      s.limits && s.limits.usage_percent !== null
        ? el('p', {
            class: 'hint',
            text: `Aktuelle Auslastung des Instagram-Kontingents: ${Math.round(s.limits.usage_percent)} %. Je höher die Auslastung, desto gleichmäßiger und langsamer sendet das Tool und desto seltener fragt es nach neuen Kommentaren – so bleibt genug für die DMs.`,
          })
        : null,
      s.polling.enabled && s.polling.since
        ? el('p', { class: 'hint', text: `Berücksichtigt Kommentare ab ${formatDate(s.polling.since)} (ältere bekommen keine nachträglichen Antworten).` })
        : null,
      s.polling.enabled ? pollBtn : null,
    ),
  );

  // --- Updates ---
  box.append(renderUpdateCard());

  // --- Anleitung ---
  box.append(
    el(
      'div',
      { class: 'card' },
      el('h2', { text: 'Einrichtung in Kurzform' }),
      el(
        'ol',
        { class: 'steps' },
        el('li', { text: 'Instagram-Konto auf Business- oder Creator-Konto umstellen.' }),
        el('li', { text: 'Auf developers.facebook.com eine App vom Typ „Business“ anlegen und das Produkt „Instagram“ hinzufügen.' }),
        el('li', { text: 'Unter „API-Einrichtung mit Instagram-Login“ dein Konto hinzufügen und einen Access Token generieren – hier oben eintragen.' }),
        el('li', { text: 'Webhook konfigurieren: obige URL + Verify Token eintragen, dann das Feld „comments“ abonnieren.' }),
        el('li', { text: 'App-Geheimschlüssel (Instagram-App-Secret) als IG_APP_SECRET hinterlegen.' }),
        el('li', { text: 'Oben auf „Kommentar-Webhooks abonnieren“ klicken – fertig! Unter „Testen“ kannst du deine Automationen ausprobieren.' }),
      ),
      el('p', { class: 'hint', text: `Graph-API-Version: ${s.graph_version} · Ausführliche Anleitung: README.md` }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Zweite Meta-App (mehr Kontingent)
// ---------------------------------------------------------------------------

async function renderSecondAppCard() {
  let a;
  try {
    a = await api('GET', '/app2');
  } catch (err) {
    return el('div', { class: 'card' }, el('h2', { text: 'Zweite Meta-App' }), el('p', { class: 'error', text: err.message }));
  }
  const card = el('div', { class: 'card' });
  card.append(
    el('h2', {}, 'Zweite Meta-App (mehr Tempo) ', a.connected ? check(a.enabled, a.enabled ? 'aktiv' : 'pausiert', 'pausiert') : null),
    el('p', {
      class: 'hint',
      text:
        'Instagram vergibt das Kontingent pro App. Mit einer zweiten App-Registrierung für dasselbe Instagram-Konto verteilt das Tool die DMs auf beide und schafft bis zu doppelt so viele pro Stunde. ' +
        'Metas Obergrenze von 750 DMs pro Stunde und Konto wird dabei eingehalten.',
    }),
    el('p', {
      class: 'banner banner-warn',
      text: '⚠️ Grauzone: Meta verbietet das nicht ausdrücklich, kann aber Apps einschränken, die Limits umgehen. Du nutzt das auf eigenes Risiko – hier jederzeit pausierbar.',
    }),
  );

  if (a.connected) {
    const toggle = el('button', { class: 'btn btn-sm', type: 'button', text: a.enabled ? 'Pausieren' : 'Aktivieren' });
    toggle.addEventListener('click', () =>
      withBusy(toggle, async () => {
        try {
          await api('POST', '/app2/enabled', { enabled: !a.enabled });
          toast(a.enabled ? 'Zweite App pausiert' : 'Zweite App aktiv ✓');
          renderSettings();
        } catch (err) {
          toast(err.message, true);
        }
      }),
    );
    const remove = el('button', { class: 'btn btn-sm btn-ghost btn-danger', type: 'button', text: 'Entfernen' });
    remove.addEventListener('click', async () => {
      if (!confirm('Zweite App wirklich entfernen? (Die App bei Meta bleibt bestehen.)')) return;
      try {
        await api('POST', '/app2/remove', {});
        toast('Zweite App entfernt');
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    });
    card.append(
      el('p', {}, `Verbunden mit @${a.username || '?'}`, a.connected_at ? el('span', { class: 'muted', text: ` · seit ${formatDate(a.connected_at)}` }) : ''),
      el('div', { class: 'row gap wrap' }, toggle, remove),
    );
    return card;
  }

  const appId = el('input', { type: 'text', inputmode: 'numeric', value: a.app_id, placeholder: 'App-ID der zweiten App', autocomplete: 'off' });
  const secret = el('input', { type: 'password', placeholder: a.has_secret ? '•••••••• (gespeichert)' : 'App-Geheimschlüssel der zweiten App', autocomplete: 'off' });
  const configId = el('input', { type: 'text', inputmode: 'numeric', value: a.config_id, placeholder: 'Konfigurations-ID der zweiten App', autocomplete: 'off' });
  const redirect = el('input', { type: 'text', value: a.redirect_uri });
  const paste = el('input', { type: 'text', placeholder: 'https://…?code=…', autocomplete: 'off' });
  const login = el('button', { class: 'btn btn-primary', type: 'button', text: 'Bei Meta anmelden' });
  login.addEventListener('click', () =>
    withBusy(login, async () => {
      const tab = window.open('about:blank', '_blank');
      if (tab) tab.opener = null;
      try {
        const res = await api('POST', '/app2/start', { app_id: appId.value, app_secret: secret.value, config_id: configId.value, redirect_uri: redirect.value });
        if (tab) tab.location.href = res.login_url;
        else window.location.href = res.login_url;
        toast('Meta wurde in einem neuen Tab geöffnet');
      } catch (err) {
        if (tab) tab.close();
        toast(err.message, true);
      }
    }),
  );
  const connect = el('button', { class: 'btn btn-primary', type: 'button', text: 'Verbinden' });
  connect.addEventListener('click', () =>
    withBusy(connect, async () => {
      try {
        const res = await api('POST', '/app2/exchange', { input: paste.value });
        toast(`Zweite App verbunden mit @${res.username} ✓`);
        renderSettings();
      } catch (err) {
        toast(err.message, true);
      }
    }),
  );
  card.append(
    el(
      'div',
      { class: 'grid-2' },
      el('div', {}, el('label', { text: 'App-ID (zweite App)' }), appId),
      el('div', {}, el('label', { text: 'App-Geheimschlüssel (zweite App)' }), secret),
    ),
    el('label', { text: 'Konfigurations-ID (zweite App)' }),
    configId,
    el('label', { text: 'Weiterleitungs-URL (genau so bei der zweiten App eintragen)' }),
    redirect,
    el('h3', { class: 'step', text: 'Schritt 1' }),
    login,
    el('h3', { class: 'step', text: 'Schritt 2' }),
    el('p', { class: 'hint', text: 'Nach der Anmeldung die komplette Adresse aus der Adresszeile des neuen Tabs (enthält „?code=“) hier einfügen. Wähle bei Meta dasselbe Instagram-Konto wie bei der ersten App.' }),
    el('div', { class: 'copy-row' }, paste, connect),
  );
  return card;
}

// ---------------------------------------------------------------------------
// Updates
// ---------------------------------------------------------------------------

function renderUpdateCard() {
  const card = el('div', { class: 'card', id: 'update-card' });
  const fill = () => {
    const u = state.update;
    card.replaceChildren(el('h2', { text: 'Updates' }));
    if (!u) {
      card.append(el('p', { class: 'hint', text: 'Noch nicht geprüft.' }));
    } else {
      card.append(el('p', {}, 'Installierte Version: ', el('strong', { text: u.current })));
      if (u.error) card.append(el('p', { class: 'error', text: u.error }));
      else if (!u.update_available) card.append(el('p', { class: 'hint', text: '✓ Du hast die neueste Version.' }));
      else {
        card.append(
          el('p', {}, '🆕 Neue Version ', el('strong', { text: u.latest }), u.date ? ` vom ${new Date(u.date).toLocaleDateString('de-DE')}` : '', ':'),
          el('ul', { class: 'notes' }, u.notes.map((n) => el('li', { text: n }))),
        );
        if (u.can_self_update) {
          const installBtn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Jetzt aktualisieren' });
          installBtn.addEventListener('click', () => installUpdate(installBtn, card));
          card.append(installBtn);
        } else {
          card.append(el('p', { class: 'hint', text: 'Auf Windows bitte die neue Version als ZIP herunterladen (Anleitung „Tool aktualisieren“).' }));
        }
      }
    }
    const checkBtn = el('button', { class: 'btn btn-sm', type: 'button', text: 'Nach Updates suchen' });
    checkBtn.addEventListener('click', () =>
      withBusy(checkBtn, async () => {
        await checkForUpdate(true);
        fill();
        if (state.update && !state.update.update_available && !state.update.error) toast('Du hast die neueste Version ✓');
      }),
    );
    card.append(el('div', { class: 'row gap wrap' }, checkBtn));
  };
  fill();
  return card;
}

async function installUpdate(button, card) {
  if (!confirm('Update jetzt installieren? Das Tool ist dabei ca. eine Minute nicht erreichbar.')) return;
  button.disabled = true;
  button.textContent = 'Wird installiert …';
  const status = el('p', { class: 'hint', text: 'Neue Version wird heruntergeladen und installiert. Bitte warten …' });
  card.append(status);
  let res;
  try {
    res = await api('POST', '/update/install', {});
  } catch (err) {
    button.disabled = false;
    button.textContent = 'Jetzt aktualisieren';
    status.textContent = '';
    toast(err.message, true);
    return;
  }
  if (!res.restarting) {
    status.textContent = `✓ Version ${res.version} installiert. Jetzt bitte im Infomaniak-Manager auf „Neu starten“ klicken, danach diese Seite neu laden.`;
    button.remove();
    return;
  }
  status.textContent = '✓ Installiert. Das Tool startet neu …';
  // Warten, bis die neue Version läuft, dann Seite neu laden.
  const deadline = Date.now() + 3 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const health = await (await fetch('/health', { cache: 'no-store' })).json();
      if (health.version === res.version) {
        toast(`Aktualisiert auf Version ${res.version} ✓`);
        setTimeout(() => location.reload(), 800);
        return;
      }
    } catch {
      /* Server startet gerade neu */
    }
  }
  status.textContent = 'Das Tool braucht ungewöhnlich lange. Bitte im Infomaniak-Manager prüfen und ggf. „Neu starten“ klicken.';
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

(async () => {
  const params = new URLSearchParams(location.search);
  const oauthOk = params.get('oauth') === 'ok';
  const oauthError = params.get('oauth_error');
  if (oauthOk || oauthError) history.replaceState(null, '', location.pathname);
  try {
    const { authenticated } = await api('GET', '/session');
    if (authenticated) {
      await showApp();
      if (oauthOk || oauthError) {
        showTab('settings');
        if (oauthOk) toast(`Verbunden mit @${params.get('username') || 'Instagram'} ✓`);
        else toast(oauthError, true);
      }
    } else showLogin();
  } catch {
    showLogin();
  }
})();
