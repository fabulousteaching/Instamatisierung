'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { handleComment } = require('../src/automation');
const { Worker, retryableFailures, retryRateLimitFailures } = require('../src/worker');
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
  assert.equal(err.regainMinutes, 15);
  assert.equal(client.usageInfo().percent, 100);
  assert.equal(client.usageInfo(Date.now() + 16 * MIN), null, 'nach der Wartezeit gilt das Limit als frei');
});

test('Worker: bei Instagram-Limit lange warten und Versand pausieren statt aufzugeben', async () => {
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
  now += 6 * MIN; // Pause (5 Min.) vorbei
  await worker.tick();
  assert.deepEqual(store.jobCounts(), { pending: 0, running: 0, done: 4, failed: 0 });
  assert.ok(sent.includes('dm:c1') && sent.includes('dm:c2'));
});

test('Worker: gibt erst nach vielen Stunden auf', async () => {
  const store = setup();
  handleComment(store, comment('c1'), { now: 0 });
  let now = MIN;
  const client = {
    sendPrivateReply: async () => {
      throw new GraphApiError('(#4) Application request limit reached', { code: 4, rateLimited: true });
    },
    replyToComment: async () => ({}),
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => now });
  for (let i = 0; i < 20 && store.jobCounts().failed === 0; i++) {
    now += 13 * 60 * MIN;
    await worker.tick();
  }
  assert.equal(store.jobCounts().failed, 1);
  const dm = store.listComments()[0].jobs.find((j) => j.type === 'dm');
  assert.equal(dm.attempts, 8);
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

  usage = { percent: 85 };
  calls.length = 0;
  now += 60000;
  assert.equal((await poller.poll()).skipped, 'limit');
  assert.deepEqual(calls, [], 'bei 85 % Auslastung keine Abfrage');

  store.updateRule(1, { ...store.getRule(1), enabled: false });
  usage = null;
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
