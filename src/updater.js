'use strict';

/**
 * Updates aus dem Dashboard: prüft auf GitHub, ob es eine neue Version gibt,
 * und spielt sie auf Knopfdruck ein (über scripts/update.sh).
 *
 * Danach beendet sich das Tool mit Code 75; der Wächter (scripts/run.js)
 * startet es sofort mit der neuen Version neu.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const APP_DIR = path.join(__dirname, '..');
const REPO = 'fabulousteaching/Instamatisierung';
const BRANCH = process.env.INSTAMATISIERUNG_BRANCH || 'claude/charming-archimedes-mdvv6l';
// Direkt über die GitHub-Schnittstelle (immer aktuell); raw.githubusercontent.com als Ausweichweg
// (wird dort bis zu 5 Minuten zwischengespeichert).
const RELEASE_API_URL = `https://api.github.com/repos/${REPO}/contents/release.json?ref=${encodeURIComponent(BRANCH)}`;
const RELEASE_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/release.json`;
const CHECK_TTL_MS = 60 * 60 * 1000;
const RESTART_EXIT_CODE = 75;
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;

function readLocalVersion(appDir = APP_DIR) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Vergleicht Versionsnummern wie "1.10.0" und "1.9.3". */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** Führt scripts/update.sh aus und liefert dessen Ausgabe. */
function runUpdateScript(appDir = APP_DIR) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [path.join(appDir, 'scripts', 'update.sh')], { cwd: appDir, env: process.env });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => child.kill('SIGTERM'), UPDATE_TIMEOUT_MS);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(output);
      const err = new Error(`Update fehlgeschlagen (Code ${code}).`);
      err.output = output;
      reject(err);
    });
  });
}

class Updater {
  constructor({
    fetchImpl = globalThis.fetch,
    run = runUpdateScript,
    exit = (code) => process.exit(code),
    supervised = process.env.INSTAMATISIERUNG_SUPERVISED === '1',
    platform = process.platform,
    appDir = APP_DIR,
    logger = console,
    now = () => Date.now(),
  } = {}) {
    this.fetch = fetchImpl;
    this.run = run;
    this.exit = exit;
    this.supervised = supervised;
    this.platform = platform;
    this.appDir = appDir;
    this.logger = logger;
    this.now = now;
    this.runningVersion = readLocalVersion(appDir); // Version, mit der dieser Prozess gestartet wurde
    this.cache = null;
    this.installing = false;
  }

  canSelfUpdate() {
    return this.platform !== 'win32';
  }

  async check({ force = false } = {}) {
    if (!force && this.cache && this.now() - this.cache.at < CHECK_TTL_MS) {
      return { ...this.cache.data, installing: this.installing };
    }
    const current = this.runningVersion;
    let release = null;
    let error = null;
    const sources = [
      [RELEASE_API_URL, { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'instamatisierung-updater' }],
      [`${RELEASE_URL}?t=${this.now()}`, {}],
    ];
    for (const [url, headers] of sources) {
      try {
        const res = await this.fetch(url, { headers, signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        release = await res.json();
        error = null;
        break;
      } catch (err) {
        error = `Update-Infos konnten nicht abgerufen werden (${err.message}).`;
      }
    }
    const latest = release && typeof release.version === 'string' ? release.version : null;
    const data = {
      current,
      latest,
      date: release?.date ?? null,
      notes: Array.isArray(release?.notes) ? release.notes.slice(0, 20).map(String) : [],
      update_available: !!latest && compareVersions(latest, current) > 0,
      can_self_update: this.canSelfUpdate(),
      auto_restart: this.supervised,
      error,
    };
    if (!error) this.cache = { at: this.now(), data };
    return { ...data, installing: this.installing };
  }

  async install() {
    if (this.installing) throw new Error('Das Update läuft bereits.');
    if (!this.canSelfUpdate()) {
      throw new Error('Auf Windows bitte die neue Version als ZIP herunterladen (siehe Anleitung „Tool aktualisieren“).');
    }
    this.installing = true;
    try {
      const output = await this.run(this.appDir);
      this.cache = null;
      const installed = readLocalVersion(this.appDir);
      this.logger.log(`Update installiert (Version ${installed}).`);
      if (this.supervised) {
        // Antwort noch ausliefern lassen, dann neu starten.
        setTimeout(() => this.exit(RESTART_EXIT_CODE), 1500);
      }
      return { ok: true, version: installed, restarting: this.supervised, output: String(output).slice(-2000) };
    } catch (err) {
      this.logger.error(`Update fehlgeschlagen: ${err.message}\n${err.output || ''}`);
      err.output = String(err.output || '').slice(-2000);
      throw err;
    } finally {
      this.installing = false;
    }
  }
}

module.exports = { Updater, compareVersions, readLocalVersion, RESTART_EXIT_CODE, RELEASE_URL, RELEASE_API_URL };
