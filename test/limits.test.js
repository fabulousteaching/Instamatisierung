'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { handleComment } = require('../src/automation');
const { Worker, retryableFailures, retryRateLimitFailures, pacingMs } = require('../src/worker');
const { Poller } = require('../src/poller');
const { InstagramClient, GraphApiError, parseUsageHeaders } = require('../src/instagram');

const silent = { log() {}, warn() {}, error() {} };
const MIN = 60 * 1000;

function setup({ mediaIds = [] } = {}) {
  const store = openDatabase(':memory:');
  store.setSetting('access_token', 'T');
  store.setSetting('ig_user_id', '1000');
  store.createRule({
    name: 'Freebie',
    enabled: true,
    match_type: 'contains',
    keywords: ['info'],
    media_ids: mediaIds,
    reply_enabled: true,
    reply_variants: ['Schau in deine DMs!'],
    dm_enabled: true,
    dm_text: 'Hier dein Link',
    dm_button_title: '',
    dm_button_url: '',
    once_per_user: false,
    delay_seconds: 0,
    priority: 100,
  });
  return store;
}

const comment = (id, from = '42') => ({ id, account_id: '1000', text: 'Info', from_id: from, from_username: `u${from}`, media_id: 'm1' });

test('Auslastungs-Header von Meta werden gelesen', () => {
  const h = new Headers({
    'x-app-usage': '{"call_count":42,"total_cputime":10,"total_time":12}',
    'x-business-use-case-usage': '{"1000":[{"type":"instagram","call_count":70,"total_cputime":5,"total_time":5,"estimated_time_to_regain_access":0}]}',
  });
  assert.deepEqual(parseUsageHeaders(h), { percent: 70, regainMinutes: 0 });
  assert.equal(parseUsageHeaders(new Headers()), null);
  assert.equal(parseUsageHeaders(new Headers({ 'x-app-usage': 'kaputt' })), null);
});

test('Limit-Fehler (#4) wird erkannt und die Auslastung auf 100 % gesetzt', async () => {
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA-X',
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: { message: '(#4) Application request limit reached', code: 4 } }), {
        status: 403,
        headers: { 'x-app-usage': '{"call_count":100}' },
      }),
  });
  const err = await client.replyToComment('c1', 'Hi').catch((e) => e);
  assert.equal(err.rateLimited, true);
  assert.equal(err.transient, true);
  assert.equal(err.regainMinutes, 0);
  assert.equal(client.usageInfo().percent, 100);
  const later = client.usageInfo(Date.now() + 3 * MIN);
  assert.ok(!later || later.percent < 100, 'nach kurzer Zeit wird vorsichtig weitergemacht');
  assert.equal(client.estimatedHourlyLimit(), 60, 'Schätzung nie unter 60 pro Stunde');
});

test('Worker: bei Instagram-Limit kurz pausieren statt aufzugeben', async () => {
  const store = setup();
  handleComment(store, comment('c1', '1'), { now: 0 });
  handleComment(store, comment('c2', '2'), { now: 0 });
  let now = 60 * 1000;
  let limited = true;
  const sent = [];
  const client = {
    sendPrivateReply: async (id) => {
      if (limited) throw new GraphApiError('(#4) Application request limit reached', { code: 4, rateLimited: true });
      sent.push(`dm:${id}`);
      return {};
    },
    replyToComment: async (id) => {
      sent.push(`reply:${id}`);
      return {};
    },
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => now });

  assert.equal(await worker.tick(), 1, 'nach dem Limit-Fehler wird sofort pausiert');
  assert.ok(worker.pauseInfo(), 'Versand pausiert');
  assert.equal(store.jobCounts().failed, 0, 'nichts endgültig fehlgeschlagen');
  assert.equal(await worker.tick(), 0, 'während der Pause wird nichts gesendet');

  limited = false;
  now += 2 * MIN + 1000; // kurze Pause (2 Min.) vorbei
  await worker.tick();
  assert.deepEqual(store.jobCounts(), { pending: 0, running: 0, done: 4, failed: 0 });
  assert.ok(sent.includes('dm:c1') && sent.includes('dm:c2'));
});

test('Worker: versucht es bei Limits weiter, bis die 7 Tage fast um sind', async () => {
  const store = setup();
  handleComment(store, comment('c1'), { now: 0 });
  const start = Date.now();
  let now = start;
  const client = {
    sendPrivateReply: async () => {
      throw new GraphApiError('(#4) Application request limit reached', { code: 4, rateLimited: true });
    },
    replyToComment: async () => ({}),
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => now });
  now = start + 3 * 24 * 60 * MIN; // nach 3 Tagen: weiter versuchen
  await worker.tick();
  assert.equal(store.jobCounts().failed, 0);
  now = start + 6.6 * 24 * 60 * MIN; // nach 6,6 Tagen: aufgeben (DM nicht mehr erlaubt)
  await worker.tick();
  assert.equal(store.jobCounts().failed, 1);
});

test('Tempo passt sich der Instagram-Auslastung an', async () => {
  assert.equal(pacingMs(null), 0);
  assert.equal(pacingMs(40), 0);
  assert.equal(pacingMs(60), 10000);
  assert.equal(pacingMs(90), 60000);

  const store = setup();
  handleComment(store, comment('c1', '1'), { now: 0 });
  handleComment(store, comment('c2', '2'), { now: 0 });
  let now = 60 * 1000;
  const sent = [];
  const client = {
    usageInfo: () => ({ percent: 90 }),
    sendPrivateReply: async (id) => sent.push(`dm:${id}`),
    replyToComment: async (id) => sent.push(`reply:${id}`),
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => now });
  await worker.tick();
  assert.deepEqual(sent, ['dm:c1'], 'bei 90 % nur eine Nachricht, dann Abstand');
  now += 30 * 1000;
  await worker.tick();
  assert.equal(sent.length, 1, 'nach 30 s noch nicht');
  now += 31 * 1000;
  await worker.tick();
  assert.deepEqual(sent, ['dm:c1', 'dm:c2'], 'nach einer Minute die nächste – durchgehend, ohne lange Sperre');
});

test('Wegen Limit fehlgeschlagene Nachrichten lassen sich gesammelt nachholen', () => {
  const store = setup();
  const now = Date.now();
  handleComment(store, comment('neu', '1'), { now: now - 60 * MIN });
  handleComment(store, comment('alt', '2'), { now: now - 8 * 24 * 60 * MIN });
  const jobs = store.listComments().flatMap((c) => c.jobs);
  const dmNeu = jobs.find((j) => j.comment_id === 'neu' && j.type === 'dm');
  const replyNeu = jobs.find((j) => j.comment_id === 'neu' && j.type === 'reply');
  const dmAlt = jobs.find((j) => j.comment_id === 'alt' && j.type === 'dm');
  store.failJob(dmNeu.id, '(#4) Application request limit reached · Code 4 · HTTP 403');
  store.failJob(replyNeu.id, 'Unsupported post request · Code 100 · HTTP 400');
  store.failJob(dmAlt.id, '(#4) Application request limit reached · Code 4 · HTTP 403');

  assert.deepEqual(
    retryableFailures(store, now).map((j) => j.id),
    [dmNeu.id],
    'nur Limit-Fehler, und DMs nur bis 7 Tage',
  );
  assert.equal(retryRateLimitFailures(store, { now }), 1);
  assert.equal(store.listComments().flatMap((c) => c.jobs).find((j) => j.id === dmNeu.id).status, 'pending');
});

test('Abfrage-Modus: nur Beiträge mit Automation, bei hoher Auslastung pausiert', async () => {
  const store = setup({ mediaIds: ['m7'] });
  let usage = null;
  const calls = [];
  let count = 0;
  const client = {
    usageInfo: () => usage,
    listMedia: async () => {
      calls.push('listMedia');
      return [];
    },
    getCommentCount: async (id) => {
      calls.push(`count:${id}`);
      return count;
    },
    listComments: async (id) => {
      calls.push(`comments:${id}`);
      return [];
    },
  };
  let now = Date.now();
  const poller = new Poller({ store, client, intervalMs: 60000, logger: silent, now: () => now });

  await poller.poll();
  assert.deepEqual(calls, ['count:m7'], 'kein listMedia (keine Automation für alle Beiträge), 0 Kommentare -> nichts laden');

  count = 1;
  calls.length = 0;
  await poller.poll();
  assert.deepEqual(calls, ['count:m7', 'comments:m7']);

  usage = { percent: 100 };
  calls.length = 0;
  now += 60000;
  assert.equal((await poller.poll()).skipped, 'limit');
  assert.deepEqual(calls, [], 'während Instagram bremst keine Abfrage');

  usage = { percent: 85 };
  const results = [];
  for (let i = 0; i < 5; i++) results.push((await poller.poll()).skipped ?? 'abgefragt');
  assert.equal(results.filter((r) => r === 'abgefragt').length, 1, 'bei 85 % nur jede 5. Abfrage');

  store.updateRule(1, { ...store.getRule(1), enabled: false });
  usage = null;
  calls.length = 0;
  await poller.poll();
  assert.deepEqual(calls, [], 'ohne aktive Automation keine Abfrage');
});

test('Kommentare werden seitenweise geladen, bis ältere erreicht sind', async () => {
  const pages = {
    undefined: { data: [{ id: '3', timestamp: '2026-12-16T10:03:00+0000' }, { id: '2', timestamp: '2026-12-16T10:02:00+0000' }], paging: { cursors: { after: 'A' }, next: 'x' } },
    A: { data: [{ id: '1', timestamp: '2026-12-16T09:00:00+0000' }], paging: { cursors: { after: 'B' }, next: 'x' } },
    B: { data: [{ id: '0', timestamp: '2026-12-15T09:00:00+0000' }] },
  };
  const seen = [];
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA-X',
    fetchImpl: async (url) => {
      const after = new URL(url).searchParams.get('after') ?? undefined;
      seen.push(after);
      return new Response(JSON.stringify(pages[after]), { status: 200 });
    },
  });
  const comments = await client.listComments('m1', { since: Date.parse('2026-12-16T09:30:00Z') });
  assert.deepEqual(comments.map((c) => c.id), ['3', '2', '1']);
  assert.deepEqual(seen, [undefined, 'A'], 'Seite B wird nicht mehr geladen');
});

test('Warteschlange: DMs vor öffentlichen Antworten', async () => {
  const store = setup();
  // Zwei Kommentare; die Antwort auf den ersten wäre zeitlich vor der DM des zweiten dran
  handleComment(store, comment('c1', '1'), { now: 0, random: () => 0.5 });
  handleComment(store, comment('c2', '2'), { now: 5000, random: () => 0.5 });
  const order = [];
  const client = {
    sendPrivateReply: async (id) => order.push(`dm:${id}`),
    replyToComment: async (id) => order.push(`reply:${id}`),
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => 60_000 });
  await worker.tick();
  assert.deepEqual(order, ['dm:c1', 'dm:c2', 'reply:c1', 'reply:c2']);
});

test('Viele Kommentare: nur neue Seiten laden, beim ersten bekannten Kommentar aufhören', async () => {
  const page = (from, n) => Array.from({ length: n }, (_, i) => ({ id: String(from - i), timestamp: new Date(Date.UTC(2026, 11, 16, 10, 0, 0) - (1000 - from + i) * 60000).toISOString() }));
  const pages = {
    undefined: { data: page(1000, 50), paging: { cursors: { after: 'A' }, next: 'x' } },
    A: { data: page(950, 50), paging: { cursors: { after: 'B' }, next: 'x' } },
    B: { data: page(900, 50), paging: { cursors: { after: 'C' }, next: 'x' } },
  };
  const requested = [];
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA-X',
    fetchImpl: async (url) => {
      const after = new URL(url).searchParams.get('after') ?? undefined;
      requested.push(after);
      return new Response(JSON.stringify(pages[after]), { status: 200 });
    },
  });
  // Kommentare bis Nr. 940 sind schon bekannt: Seite 1 (1000–951) nur neue, Seite 2 (950–901) enthält bekannte -> Schluss
  const known = (id) => Number(id) <= 940;
  const comments = await client.listComments('m1', { since: 0, isKnown: known });
  assert.deepEqual(requested, [undefined, 'A'], 'nur 2 statt 5 Seiten');
  assert.equal(comments.length, 100);

  requested.length = 0;
  await client.listComments('m1', { since: 0, isKnown: (id) => Number(id) <= 995 });
  assert.deepEqual(requested, [undefined], 'normaler Fall: nur 1 Seite pro Abfrage');
});


test('Nach einem Neustart bei vollem Kontingent bremst sich das Tool nicht selbst aus', async () => {
  let now = Date.now();
  let limited = true;
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA-X',
    now: () => now,
    fetchImpl: async () =>
      limited
        ? new Response(JSON.stringify({ error: { message: '(#4) Application request limit reached', code: 4 } }), { status: 403 })
        : new Response(JSON.stringify({ id: 'r1' }), { status: 200 }),
  });
  // Direkt nach dem Start: Instagram bremst (Kontingent noch von vor dem Neustart voll)
  await client.replyToComment('c1', 'Hi').catch(() => {});
  assert.equal(client.estimatedHourlyLimit(), 60, 'aus 1 Anfrage keine Fehlschätzung unter 60');

  // Auch später wird nie unter 60 pro Stunde geschätzt
  now += 61 * MIN;
  for (let i = 0; i < 5; i++) await client.replyToComment('c1', 'Hi').catch(() => {});
  assert.ok(client.estimatedHourlyLimit() >= 60);

  // Der Versand blockiert nie dauerhaft: Abstand höchstens 5 Minuten
  const store = setup();
  handleComment(store, comment('c9', '9'), { now: 0 });
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => now });
  assert.ok(worker.currentIntervalMs(100) <= 5 * MIN);
  limited = false;
  now += 6 * MIN;
  await worker.tick();
  assert.equal(store.jobCounts().done >= 1, true, 'Nachricht geht raus');
});

test('Gelerntes Wissen über das Limit überlebt einen Neustart', () => {
  const { saveClientState, loadClientState } = require('../src/persist');
  const store = openDatabase(':memory:');
  let now = Date.now();
  const before = new InstagramClient({ version: 'v25.0', getToken: () => 'IGAA', now: () => now });
  before.limitEstimate = 200;
  for (let i = 0; i < 150; i++) before.callLog.push({ t: now - (150 - i) * 20000, kind: i % 10 === 0 ? 'poll' : 'dm', rejected: false });
  saveClientState(store, 'client1', before, now);

  now += 30 * 1000; // Neustart
  const after = new InstagramClient({ version: 'v25.0', getToken: () => 'IGAA', now: () => now });
  loadClientState(store, 'client1', after, now);
  assert.equal(after.estimatedHourlyLimit(), 200);
  assert.ok(after.callsLastHour(now) >= 140, 'Anfragen der letzten Stunde bekannt');
  assert.equal(after.statsLastHour(now).poll, 15);

  // Zu alter Stand wird ignoriert
  const later = new InstagramClient({ version: 'v25.0', getToken: () => 'IGAA', now: () => now + 7 * 60 * MIN });
  loadClientState(store, 'client1', later, now + 7 * 60 * MIN);
  assert.equal(later.estimatedHourlyLimit(), null);
});
