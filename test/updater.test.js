'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Updater, compareVersions, readLocalVersion } = require('../src/updater');

const silent = { log() {}, warn() {}, error() {} };
const release = (version) => async () => new Response(JSON.stringify({ version, date: '2026-12-16', notes: ['Neu: Knopf'] }), { status: 200 });

test('Versionsnummern werden richtig verglichen', () => {
  assert.equal(compareVersions('1.10.0', '1.9.3'), 1);
  assert.equal(compareVersions('1.1.0', '1.1.0'), 0);
  assert.equal(compareVersions('1.0.9', '1.1'), -1);
});

test('release.json und package.json haben dieselbe Version', () => {
  const rel = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'release.json'), 'utf8'));
  assert.equal(rel.version, readLocalVersion());
  assert.ok(Array.isArray(rel.notes) && rel.notes.length > 0);
});

test('Update-Prüfung erkennt neue Versionen und merkt sich das Ergebnis', async () => {
  let calls = 0;
  const fetchImpl = async (...a) => {
    calls++;
    return release('9.9.9')(...a);
  };
  const u = new Updater({ fetchImpl, logger: silent, platform: 'linux' });
  const r = await u.check();
  assert.equal(r.update_available, true);
  assert.equal(r.latest, '9.9.9');
  assert.deepEqual(r.notes, ['Neu: Knopf']);
  await u.check();
  assert.equal(calls, 1, 'zweite Prüfung kommt aus dem Zwischenspeicher');
  await u.check({ force: true });
  assert.equal(calls, 2);

  const same = new Updater({ fetchImpl: release(readLocalVersion()), logger: silent });
  assert.equal((await same.check()).update_available, false);

  // GitHub-Schnittstelle gesperrt (Limit) -> Ausweichweg über raw.githubusercontent.com
  const fallback = new Updater({
    fetchImpl: async (url, ...rest) =>
      String(url).includes('api.github.com') ? new Response('{}', { status: 403 }) : release('9.9.9')(url, ...rest),
    logger: silent,
  });
  const f = await fallback.check();
  assert.equal(f.latest, '9.9.9');
  assert.equal(f.error, null);

  const broken = new Updater({ fetchImpl: async () => new Response('nein', { status: 404 }), logger: silent });
  const b = await broken.check();
  assert.equal(b.update_available, false);
  assert.match(b.error, /HTTP 404/);
});

test('Installation: mit Wächter wird neu gestartet (Code 75), ohne nicht', async () => {
  const exits = [];
  let runs = 0;
  const run = async () => {
    runs++;
    await new Promise((r) => setTimeout(r, 20));
    return '✓ Fertig!';
  };
  const u = new Updater({ run, exit: (c) => exits.push(c), supervised: true, platform: 'linux', logger: silent });
  const first = u.install();
  await assert.rejects(() => u.install(), /läuft bereits/);
  const res = await first;
  assert.equal(res.ok, true);
  assert.equal(res.restarting, true);
  assert.equal(runs, 1);
  await new Promise((r) => setTimeout(r, 1700));
  assert.deepEqual(exits, [75]);

  const plain = new Updater({ run, exit: (c) => exits.push(c), supervised: false, platform: 'linux', logger: silent });
  assert.equal((await plain.install()).restarting, false);
  await new Promise((r) => setTimeout(r, 1700));
  assert.deepEqual(exits, [75], 'ohne Wächter kein Beenden');

  const win = new Updater({ run, platform: 'win32', logger: silent });
  await assert.rejects(() => win.install(), /Windows/);
});

test('Fehlgeschlagenes Update meldet die Ausgabe des Skripts', async () => {
  const run = async () => {
    const e = new Error('Update fehlgeschlagen (Code 1).');
    e.output = '✗ Download unvollständig';
    throw e;
  };
  const u = new Updater({ run, exit: () => assert.fail('darf nicht neu starten'), supervised: true, platform: 'linux', logger: silent });
  await assert.rejects(() => u.install(), (err) => err.output.includes('Download unvollständig'));
  assert.equal(u.installing, false);
});
