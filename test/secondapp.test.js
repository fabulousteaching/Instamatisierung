'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../src/db');
const { handleComment } = require('../src/automation');
const { Worker, ACCOUNT_DM_CAP_PER_HOUR } = require('../src/worker');
const { GraphApiError } = require('../src/instagram');
const secondApp = require('../src/secondapp');

const silent = { log() {}, warn() {}, error() {} };
const MIN = 60 * 1000;

function setup(n) {
  const store = openDatabase(':memory:');
  store.setSetting('ig_user_id', '1000');
  store.setSetting('ig_username', 'meinkonto');
  store.createRule({
    name: 'Advent', enabled: true, match_type: 'contains', keywords: ['einmaleins'], media_ids: [], reply_enabled: false,
    reply_variants: [], dm_enabled: true, dm_text: 'Hier!', dm_button_title: '', dm_button_url: '', once_per_user: false,
    delay_seconds: 0, priority: 100,
  });
  for (let i = 0; i < n; i++) {
    handleComment(store, { id: `c${i}`, account_id: '1000', text: 'Einmaleins', from_id: `${i + 10}`, from_username: `u${i}`, media_id: 'm1' }, { now: 0 });
  }
  return store;
}

/** Fake-App mit hoher Auslastung (Tempo: 1 Nachricht pro Minute). */
function fakeApp(name, log, { limited = () => false } = {}) {
  return {
    name,
    usageInfo: () => ({ percent: 90 }),
    sendPrivateReply: async (id) => {
      if (limited()) throw new GraphApiError('(#4) Application request limit reached', { code: 4, rateLimited: true });
      log.push(`${name}:${id}`);
      return {};
    },
    replyToComment: async () => ({}),
  };
}

test('Mit zweiter App gehen doppelt so viele DMs raus – jede genau einmal', async () => {
  const run = async (withSecond) => {
    const store = setup(20);
    const log = [];
    const a1 = fakeApp('A1', log);
    const a2 = fakeApp('A2', log);
    let now = MIN;
    const worker = new Worker({ store, client: a1, extraClients: () => (withSecond ? [a2] : []), minIntervalMs: 0, logger: silent, now: () => now });
    for (let i = 0; i < 10 * 60; i++) {
      await worker.tick();
      now += 1000;
    }
    return log;
  };
  const one = await run(false);
  const two = await run(true);
  assert.ok(two.length >= one.length * 2 - 1, `eine App: ${one.length}, zwei Apps: ${two.length}`);
  const ids = two.map((x) => x.split(':')[1]);
  assert.equal(new Set(ids).size, ids.length, 'keine DM doppelt');
  assert.ok(two.some((x) => x.startsWith('A2:')), 'zweite App sendet mit');
});

test('Bremst Instagram eine App, übernimmt die andere sofort', async () => {
  const store = setup(3);
  const log = [];
  const a1 = fakeApp('A1', log, { limited: () => true });
  const a2 = fakeApp('A2', log);
  const worker = new Worker({ store, client: a1, extraClients: () => [a2], minIntervalMs: 0, logger: silent, now: () => MIN });
  await worker.tick();
  assert.deepEqual(log, ['A2:c0'], 'A1 gebremst, A2 übernimmt dieselbe Nachricht');
  assert.equal(worker.pauseInfo(), null, 'nicht komplett pausiert, A2 läuft');
});

test(`Metas Obergrenze von ${ACCOUNT_DM_CAP_PER_HOUR} DMs pro Stunde und Konto wird eingehalten`, async () => {
  const store = setup(5);
  const log = [];
  const worker = new Worker({ store, client: fakeApp('A1', log), extraClients: () => [fakeApp('A2', log)], minIntervalMs: 0, logger: silent, now: () => MIN });
  worker.dmLog = Array.from({ length: Math.ceil(ACCOUNT_DM_CAP_PER_HOUR * 0.98) }, () => MIN - 1000);
  await worker.tick();
  assert.equal(log.length, 0, 'Obergrenze erreicht -> warten');
});

test('Zweite App muss zum selben Instagram-Konto gehören', async () => {
  const store = setup(0);
  const client2 = { resolveAccount: async () => ({ mode: 'facebook', user_id: '1000', username: 'meinkonto' }) };
  await secondApp.saveSecondAppToken(store, client2, 'EAA-ZWEI');
  assert.equal(secondApp.secondAppEnabled(store), true);
  assert.equal(store.getSetting('app2_access_token'), 'EAA-ZWEI');

  secondApp.setSecondAppEnabled(store, false);
  assert.equal(secondApp.secondAppEnabled(store), false);
  secondApp.removeSecondApp(store);
  assert.equal(secondApp.secondAppConnected(store), false);

  const other = { resolveAccount: async () => ({ mode: 'facebook', user_id: '2000', username: 'fremd' }) };
  await assert.rejects(() => secondApp.saveSecondAppToken(store, other, 'EAA-X'), /dasselbe Instagram-Konto/);
  assert.equal(secondApp.secondAppConnected(store), false);
});
