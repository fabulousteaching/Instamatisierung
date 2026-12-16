'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase } = require('../src/db');
const { handleComment } = require('../src/automation');
const { Poller } = require('../src/poller');
const { Worker } = require('../src/worker');
const { InstagramClient } = require('../src/instagram');

const silent = { log() {}, warn() {}, error() {} };

function setup({ mediaIds = [], quiet = true } = {}) {
  const store = openDatabase(':memory:');
  store.setSetting('access_token', 'T');
  store.setSetting('ig_user_id', '1000');
  store.createRule({
    name: 'Advent', enabled: true, match_type: 'contains', keywords: ['einmaleins'], media_ids: mediaIds,
    reply_enabled: true, reply_variants: ['Schau in deine DMs'], dm_enabled: true, dm_text: 'Hier!',
    dm_button_title: '', dm_button_url: '', once_per_user: false, delay_seconds: 0, priority: 100,
    reply_only_when_quiet: quiet,
  });
  return store;
}
const comment = (i) => ({ id: `c${i}`, account_id: '1000', text: 'Einmaleins', from_id: `${i + 10}`, from_username: `u${i}`, media_id: 'm1' });

test('Bei viel Andrang nur DM (wenn eingestellt), sonst DM + Antwort', () => {
  const store = setup();
  for (let i = 0; i < 8; i++) handleComment(store, comment(i));
  assert.equal(store.jobCounts().pending, 16, '8 Kommentare = 8 DMs + 8 Antworten');
  const busy = handleComment(store, comment(99));
  assert.equal(busy.jobs.length, 1, 'ab 15 wartenden nur noch die DM');
  assert.match(store.listComments({ limit: 100 }).find((c) => c.id === 'c99').note, /Antwort ausgelassen/);

  const store2 = setup({ quiet: false });
  for (let i = 0; i < 20; i++) handleComment(store2, comment(i));
  assert.equal(handleComment(store2, comment(99)).jobs.length, 2, 'Option aus: immer DM + Antwort');
});

test('Bestehende Datenbank bekommt die neue Option automatisch (eingeschaltet)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'insta-mig-'));
  const file = path.join(dir, 'alt.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    match_type TEXT NOT NULL DEFAULT 'contains', keywords TEXT NOT NULL DEFAULT '[]', media_ids TEXT NOT NULL DEFAULT '[]',
    reply_enabled INTEGER NOT NULL DEFAULT 1, reply_variants TEXT NOT NULL DEFAULT '[]', dm_enabled INTEGER NOT NULL DEFAULT 0,
    dm_text TEXT NOT NULL DEFAULT '', dm_button_title TEXT NOT NULL DEFAULT '', dm_button_url TEXT NOT NULL DEFAULT '',
    once_per_user INTEGER NOT NULL DEFAULT 1, delay_seconds INTEGER NOT NULL DEFAULT 10, priority INTEGER NOT NULL DEFAULT 100,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO rules (name, keywords, reply_variants, dm_enabled, dm_text, created_at, updated_at)
    VALUES ('Alt', '["info"]', '["Hi"]', 1, 'Hallo', 1, 1);`);
  old.close();
  const store = openDatabase(file);
  const rule = store.listRules()[0];
  assert.equal(rule.name, 'Alt');
  assert.equal(rule.reply_only_when_quiet, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Abfrage-Modus fragt bei langer Warteschlange seltener nach', async () => {
  const store = setup({ mediaIds: ['m7'] });
  let calls = 0;
  const client = {
    getMediaComments: async () => {
      calls++;
      return { count: 1, comments: [] };
    },
  };
  const poller = new Poller({ store, client, intervalMs: 60000, logger: silent });
  for (let i = 0; i < 10; i++) await poller.poll();
  assert.equal(calls, 10, 'leere Warteschlange: jede Minute');

  for (let i = 0; i < 100; i++) handleComment(store, { ...comment(i), media_id: 'm7' });
  assert.ok(store.jobCounts().pending >= 100, 'über 100 Nachrichten warten');
  calls = 0;
  for (let i = 0; i < 10; i++) await poller.poll();
  assert.equal(calls, 2, 'ab 100 wartenden: nur alle 5 Minuten');
});

test('Anzahl und neueste Kommentare in EINER Anfrage', async () => {
  const urls = [];
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA-X',
    fetchImpl: async (url) => {
      const u = new URL(url);
      urls.push(u.pathname + (u.searchParams.get('after') ? `?after=${u.searchParams.get('after')}` : ''));
      if (u.pathname === '/v25.0/m1') {
        return new Response(
          JSON.stringify({
            comments_count: 120,
            comments: {
              data: [{ id: '120', timestamp: '2026-12-16T10:00:00+0000' }, { id: '119', timestamp: '2026-12-16T09:59:00+0000' }],
              paging: { cursors: { after: 'A' }, next: 'x' },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: [{ id: '118', timestamp: '2026-12-16T09:58:00+0000' }] }), { status: 200 });
    },
  });
  const r1 = await client.getMediaComments('m1', { isKnown: (id) => id === '119' });
  assert.equal(r1.count, 120);
  assert.deepEqual(r1.comments.map((c) => c.id), ['120', '119']);
  assert.deepEqual(urls, ['/v25.0/m1'], 'nur 1 Anfrage, da schon Bekanntes auf Seite 1');

  urls.length = 0;
  const r2 = await client.getMediaComments('m1', { isKnown: () => false });
  assert.deepEqual(r2.comments.map((c) => c.id), ['120', '119', '118']);
  assert.deepEqual(urls, ['/v25.0/m1', '/v25.0/m1/comments?after=A'], 'nur alles neu -> nächste Seite');
});

test('Abfrage-Modus fällt auf getrennte Abfragen zurück, falls Instagram die kombinierte ablehnt', async () => {
  const store = setup({ mediaIds: ['m7'] });
  const calls = [];
  const client = {
    getMediaComments: async () => {
      calls.push('combined');
      const e = new Error('(#100) Tried accessing nonexisting field');
      e.code = 100;
      throw e;
    },
    getCommentCount: async () => {
      calls.push('count');
      return 1;
    },
    listComments: async () => {
      calls.push('comments');
      return [];
    },
  };
  const poller = new Poller({ store, client, intervalMs: 60000, logger: silent });
  await poller.poll();
  await poller.poll();
  assert.deepEqual(calls, ['combined', 'count', 'comments', 'count'], 'danach nur noch getrennt');
});

test('Freies Kontingent geht an die DMs', () => {
  const store = setup();
  for (let i = 0; i < 50; i++) handleComment(store, comment(i));
  let others = 100;
  const client = { usageInfo: () => null, estimatedHourlyLimit: () => 200, callsLastHour: () => others };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent });
  const busyPolling = worker.currentIntervalMs(100);
  others = 10;
  const quietPolling = worker.currentIntervalMs(100);
  assert.ok(quietPolling < busyPolling, 'weniger Abfragen -> schnellere DMs');
  assert.equal(Math.round(quietPolling / 1000), Math.round(3600 / 184), 'bei 10 anderen Anfragen: 184 DMs pro Stunde möglich (97 % von 200 minus 10)');
});

test('Lehnt Instagram Buttons ab, wird danach direkt Text mit Link gesendet (1 statt 2 Anfragen)', async () => {
  const store = openDatabase(':memory:');
  store.setSetting('ig_user_id', '1000');
  store.createRule({
    name: 'Btn', enabled: true, match_type: 'contains', keywords: ['einmaleins'], media_ids: [], reply_enabled: false,
    reply_variants: [], dm_enabled: true, dm_text: 'Hier!', dm_button_title: 'Download', dm_button_url: 'https://example.com',
    once_per_user: false, delay_seconds: 0, priority: 100,
  });
  for (let i = 0; i < 3; i++) handleComment(store, comment(i), { now: 0 });
  const sent = [];
  const client = {
    sendPrivateReply: async (id, p) => {
      if (p.button) {
        const e = new Error('Template not supported');
        e.code = 100;
        throw e;
      }
      sent.push(p.text);
      return {};
    },
  };
  let calls = 0;
  const counting = { sendPrivateReply: (...a) => (calls++, client.sendPrivateReply(...a)) };
  const worker = new Worker({ store, client: counting, minIntervalMs: 0, logger: silent, now: () => 60000 });
  await worker.tick();
  assert.equal(sent.length, 3);
  assert.equal(sent[0], 'Hier!\n\nDownload: https://example.com');
  assert.equal(calls, 4, '1. DM: Button + Text, danach nur noch Text');
  assert.ok(worker.buttonsUnsupported());
});

test('Kann die Person gar keine DMs empfangen, wird der Button nicht fälschlich abgeschaltet', async () => {
  const store = openDatabase(':memory:');
  store.setSetting('ig_user_id', '1000');
  store.createRule({
    name: 'Btn', enabled: true, match_type: 'contains', keywords: ['einmaleins'], media_ids: [], reply_enabled: false,
    reply_variants: [], dm_enabled: true, dm_text: 'Hier!', dm_button_title: 'Download', dm_button_url: 'https://example.com',
    once_per_user: false, delay_seconds: 0, priority: 100,
  });
  handleComment(store, comment(1), { now: 0 });
  const client = {
    sendPrivateReply: async () => {
      const e = new Error('This person isn’t available right now');
      e.code = 551;
      throw e;
    },
  };
  const worker = new Worker({ store, client, minIntervalMs: 0, logger: silent, now: () => 60000 });
  await worker.tick();
  assert.equal(store.jobCounts().failed, 1);
  assert.equal(worker.buttonsUnsupported(), false);
});

test('Ohne Angaben von Meta tastet sich das Tool an ein höheres Limit heran', () => {
  let now = Date.now();
  const client = new InstagramClient({ version: 'v25.0', getToken: () => 'IGAA', now: () => now });
  client.considerRaisingLimit(200, now);
  assert.equal(client.estimatedHourlyLimit(), 240, '+20 %');
  client.considerRaisingLimit(200, now + 60 * 1000);
  assert.equal(client.estimatedHourlyLimit(), 240, 'nicht öfter als alle 10 Min.');
  now += 11 * 60 * 1000;
  client.considerRaisingLimit(200, now);
  assert.equal(client.estimatedHourlyLimit(), 288);
  now += 16 * 60 * 1000;
  client.lastHeaderAt = now - 60 * 1000; // Meta hat vor 1 Min. Angaben geliefert -> genau rechnen statt tasten
  client.considerRaisingLimit(200, now);
  assert.equal(client.estimatedHourlyLimit(), 288);
});

test('Übersicht der letzten Stunde zählt Anfragen nach Art', async () => {
  let n = 0;
  const client = new InstagramClient({
    version: 'v25.0',
    getToken: () => 'IGAA',
    fetchImpl: async () =>
      ++n === 3
        ? new Response(JSON.stringify({ error: { message: '(#4) limit', code: 4 } }), { status: 403 })
        : new Response('{}', { status: 200 }),
  });
  await client.sendPrivateReply('c1', { text: 'x' });
  await client.replyToComment('c1', 'y');
  await client.sendPrivateReply('c2', { text: 'x' }).catch(() => {});
  await client.getCommentCount('1790');
  const s = client.statsLastHour();
  assert.deepEqual({ dm: s.dm, reply: s.reply, poll: s.poll, rejected: s.rejected, total: s.total }, { dm: 2, reply: 1, poll: 1, rejected: 1, total: 4 });
});
