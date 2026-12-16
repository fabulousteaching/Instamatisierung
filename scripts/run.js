'use strict';

/**
 * Startet das Tool und hält es am Laufen ("Wächter").
 *
 * - Nach einem Update aus dem Dashboard beendet sich das Tool mit Code 75 –
 *   der Wächter startet es dann sofort mit der neuen Version neu.
 * - Stürzt das Tool ab, wird es nach kurzer Pause neu gestartet.
 * - Scheitert der Start mehrmals direkt hintereinander (z. B. falsche Einstellungen),
 *   gibt der Wächter auf, statt endlos neu zu starten.
 */

const path = require('node:path');
const { spawn } = require('node:child_process');

const RESTART_EXIT_CODE = 75;
const SERVER = path.join(__dirname, '..', 'src', 'server.js');

let child = null;
let stopping = false;
let quickFailures = 0;

function start() {
  const startedAt = Date.now();
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    stdio: 'inherit',
    env: { ...process.env, INSTAMATISIERUNG_SUPERVISED: '1' },
  });

  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) process.exit(code ?? 0);

    if (code === RESTART_EXIT_CODE) {
      console.log('↻ Neustart mit der neuen Version …');
      quickFailures = 0;
      start();
      return;
    }

    quickFailures = Date.now() - startedAt < 15000 ? quickFailures + 1 : 0;
    if (quickFailures >= 5) {
      console.error('✗ Das Tool startet wiederholt nicht. Bitte die Meldungen oben bzw. die Einstellungen (.env) prüfen.');
      process.exit(1);
    }
    const delay = Math.min(30000, 1000 * 2 ** quickFailures);
    console.error(`Tool beendet (${signal || `Code ${code}`}) – Neustart in ${Math.round(delay / 1000)} s …`);
    setTimeout(start, delay);
  });
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    stopping = true;
    if (child) child.kill(sig);
    else process.exit(0);
  });
}

start();
