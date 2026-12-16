'use strict';

const { refreshTokenIfDue } = require('./account');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MINUTE = 60 * 1000;
/** Kurze Pausen bei "zu viele Anfragen" – je nachdem, wie oft Instagram direkt hintereinander bremst. */
const LIMIT_PAUSE_MIN = [2, 3, 5, 8, 10];
/** Bei Limits wird so lange weiter versucht – DMs gehen nur bis 7 Tage nach dem Kommentar. */
const MAX_RETRY_AGE_MS = 6.5 * 24 * 60 * MINUTE;

/**
 * Abstand zwischen zwei Sendungen je nach Auslastung des Instagram-Kontingents:
 * Je voller das Kontingent, desto gleichmäßiger und langsamer wird gesendet –
 * so läuft die Warteschlange durchgehend weiter, statt in eine lange Sperre zu laufen.
 */
/** Diesen Anteil des Stundenlimits nutzen alle Anfragen zusammen höchstens (Rest: Sicherheitspuffer). */
const TOTAL_SHARE = 0.97;
/** Mindestens diesen Anteil bekommen DMs und Antworten – auch wenn der Abfrage-Modus viel braucht. */
const MIN_SEND_SHARE = 0.6;
/** Bis zu so vielen fälligen Nachrichten wird bei geringer Auslastung sofort gesendet (kein Warten bei wenig Betrieb). */
const SMALL_QUEUE = 10;
const MAX_INTERVAL_MS = 5 * 60 * 1000;
/** Annahme, solange das Limit noch nicht gelernt ist (Metas Standard: 200 Anfragen pro Stunde und Nutzer). */
const DEFAULT_HOURLY_LIMIT = 200;

function pacingMs(percent) {
  if (percent === null || percent === undefined || percent < 50) return 0;
  if (percent < 70) return 10 * 1000;
  if (percent < 85) return 30 * 1000;
  if (percent < 95) return 60 * 1000;
  return 120 * 1000;
}

const RATE_LIMIT_ERROR = /Code (4|17|32|613|8000[1-9]|80014)\b|HTTP 429/;
/** DMs (private Antworten) gehen nur bis 7 Tage nach dem Kommentar – etwas Puffer lassen. */
const DM_MAX_AGE_MS = 6.5 * 24 * 60 * MINUTE;

/** Fehlgeschlagene Jobs, die wegen eines Instagram-Limits scheiterten und sich noch nachholen lassen. */
function retryableFailures(store, now = Date.now()) {
  return store
    .listFailedJobs()
    .filter((j) => RATE_LIMIT_ERROR.test(j.last_error || ''))
    .filter((j) => j.type !== 'dm' || now - j.received_at < DM_MAX_AGE_MS);
}

/** Plant alle nachholbaren Jobs neu ein – mit Abstand, damit Instagram nicht gleich wieder bremst. */
function retryRateLimitFailures(store, { now = Date.now(), spacingMs = 15000 } = {}) {
  const jobs = retryableFailures(store, now);
  jobs.forEach((j, i) => store.requeueJob(j.id, now + i * spacingMs));
  return jobs.length;
}

function errorText(err) {
  return String(err && err.toString ? err.toString() : err).slice(0, 1000);
}

/**
 * Arbeitet die Warteschlange ab: verschickt DMs und öffentliche Antworten,
 * wiederholt bei temporären Fehlern und hält Abstand zwischen API-Aufrufen.
 */
class Worker {
  constructor({ store, client, minIntervalMs = 2000, maxAttempts = 3, logger = console, now = () => Date.now() }) {
    this.store = store;
    this.client = client;
    this.minIntervalMs = minIntervalMs;
    this.maxAttempts = maxAttempts;
    this.logger = logger;
    this.now = now;
    this.lastCallAt = 0;
    this.busy = false;
    this.timers = [];
    this.pausedUntil = 0;
    this.limitStreak = 0;
    this.sendLog = []; // Zeitpunkte eigener Sendungen der letzten Stunde
  }

  sendsLastHour(now = this.now()) {
    while (this.sendLog.length && now - this.sendLog[0] >= 60 * MINUTE) this.sendLog.shift();
    return this.sendLog.length;
  }

  /** Aktueller Abstand zwischen zwei Sendungen (ms), abhängig von der Instagram-Auslastung. */
  /** @param {number} [queued] Anzahl wartender Nachrichten (Standard: aktuell fällige) */
  currentIntervalMs(queued) {
    const now = this.now();
    const usage = this.client.usageInfo ? this.client.usageInfo(now) : null;
    const percent = usage ? usage.percent : null;
    const learned = this.client.estimatedHourlyLimit ? this.client.estimatedHourlyLimit() : null;
    // Echter Instagram-Client: von Anfang an gleichmäßig senden (mit Standardwert, bis das Limit gelernt ist).
    const limit = learned || (this.client.estimatedHourlyLimit ? DEFAULT_HOURLY_LIMIT : null);
    let interval;
    if (limit) {
      // Limit bekannt: Nachrichten gleichmäßig über die Stunde verteilen, statt loszupreschen –
      // so ist das Kontingent nie auf einen Schlag leer und die Warteschlange läuft durchgehend.
      // Was der Abfrage-Modus gerade nicht braucht, steht den DMs zur Verfügung.
      const allCalls = this.client.callsLastHour ? this.client.callsLastHour(now) : this.sendsLastHour(now);
      const others = Math.max(0, allCalls - this.sendsLastHour(now));
      const budget = Math.min(limit * TOTAL_SHARE, Math.max(limit * MIN_SEND_SHARE, limit * TOTAL_SHARE - others));
      const evenly = (60 * 60 * 1000) / Math.max(1, budget);
      const count = queued ?? this.store.countDueJobs(now);
      const quiet = (percent === null || percent < 30) && count <= SMALL_QUEUE;
      interval = quiet ? 0 : evenly;
    } else {
      interval = pacingMs(percent);
    }
    return Math.min(MAX_INTERVAL_MS, Math.max(this.minIntervalMs, interval));
  }

  /** Darf gerade gesendet werden (keine Pause, genug Abstand zur letzten Sendung)? */
  canSendNow() {
    const now = this.now();
    if (now < this.pausedUntil) return false;
    return now >= this.lastCallAt + this.currentIntervalMs();
  }

  /** Ist der Versand gerade wegen eines Instagram-Limits pausiert? */
  pauseInfo() {
    return this.pausedUntil > this.now() ? { paused_until: this.pausedUntil } : null;
  }

  start() {
    this.store.resetRunningJobs();
    this.timers.push(setInterval(() => this.tick().catch((e) => this.logger.error(e)), 1000));
    const refresh = () => refreshTokenIfDue(this.store, this.client, { logger: this.logger }).catch(() => {});
    this.timers.push(setInterval(refresh, 60 * 60 * 1000));
    setTimeout(refresh, 5000).unref?.();
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** Verarbeitet alle fälligen Jobs. Gibt die Anzahl bearbeiteter Jobs zurück. */
  async tick() {
    if (this.busy) return 0;
    this.busy = true;
    let processed = 0;
    try {
      let job;
      // Viel zu tun? Dann vorsichtig ausprobieren, ob Instagram mehr erlaubt als angenommen.
      if (this.client.considerRaisingLimit && this.store.countDueJobs(this.now()) > SMALL_QUEUE) {
        this.client.considerRaisingLimit(DEFAULT_HOURLY_LIMIT, this.now());
      }
      while (this.canSendNow() && (job = this.store.claimNextJob(this.now()))) {
        await this.process(job);
        processed++;
      }
    } finally {
      this.busy = false;
    }
    return processed;
  }

  /** Lehnt Instagram Buttons in DMs ab? (gemerkt für 24 Std., danach wird es nochmal probiert) */
  buttonsUnsupported() {
    const at = Number(this.store.getSetting('dm_buttons_unsupported_at') || 0);
    return at > 0 && this.now() - at < 24 * 60 * MINUTE;
  }

  markButtonsUnsupported() {
    if (!this.buttonsUnsupported()) {
      this.store.setSetting('dm_buttons_unsupported_at', this.now());
      this.logger.warn('Instagram lehnt Buttons in DMs ab – Links werden ab jetzt direkt als Text gesendet.');
    }
  }

  async throttle() {
    // Grundabstand zwischen zwei Aufrufen (das Tempo je nach Auslastung regelt canSendNow).
    const wait = this.lastCallAt + this.minIntervalMs - this.now();
    if (wait > 0 && wait <= 10000) await sleep(wait);
    this.lastCallAt = this.now();
    this.sendLog.push(this.lastCallAt);
  }

  async process(job) {
    try {
      const result = await this.execute(job);
      this.store.completeJob(job.id, result);
      this.limitStreak = 0;
    } catch (err) {
      const message = errorText(err);
      if (err && err.rateLimited) {
        // Instagram bremst: kurz pausieren, dann gleichmäßig weitersenden. Die Nachricht bleibt vorne
        // in der Warteschlange und wird so lange versucht, wie sie noch zugestellt werden darf.
        this.limitStreak++;
        const base = LIMIT_PAUSE_MIN[Math.min(this.limitStreak - 1, LIMIT_PAUSE_MIN.length - 1)] * MINUTE;
        const pause = Math.max(base, Math.min((err.regainMinutes || 0) * MINUTE, 60 * MINUTE));
        const now = this.now();
        this.pausedUntil = now + pause;
        if (now - job.created_at < MAX_RETRY_AGE_MS) {
          this.store.retryJob(job.id, message, now + pause);
          this.logger.warn(
            `Instagram bremst – kurze Pause bis ${new Date(this.pausedUntil).toLocaleTimeString('de-DE')}, danach geht es weiter.`,
          );
        } else {
          this.store.failJob(job.id, message);
          this.logger.warn(`Job ${job.id} (${job.type}) ist zu alt für einen weiteren Versuch: ${message}`);
        }
        return;
      }
      if (err && err.transient && job.attempts < this.maxAttempts) {
        const backoff = 30000 * 2 ** (job.attempts - 1);
        this.store.retryJob(job.id, message, this.now() + backoff);
        this.logger.warn(`Job ${job.id} (${job.type}) fehlgeschlagen, neuer Versuch in ${backoff / 1000}s: ${message}`);
      } else {
        this.store.failJob(job.id, message);
        this.logger.warn(`Job ${job.id} (${job.type}) endgültig fehlgeschlagen: ${message}`);
      }
    }
  }

  async execute(job) {
    const { payload } = job;
    if (job.type === 'reply') {
      await this.throttle();
      const res = await this.client.replyToComment(job.comment_id, payload.message);
      return { id: res?.id ?? null };
    }

    if (job.type === 'dm') {
      let templateError = null;
      if (payload.button && !this.buttonsUnsupported()) {
        await this.throttle();
        try {
          const res = await this.client.sendPrivateReply(job.comment_id, payload);
          return { message_id: res?.message_id ?? null };
        } catch (err) {
          // Falls Instagram die Button-Vorlage ablehnt: als reinen Text mit Link senden.
          if (err.transient) throw err;
          templateError = err;
          this.logger.warn(`Button-Nachricht abgelehnt (${errorText(err)}), sende Text mit Link.`);
        }
      }
      await this.throttle();
      const text = payload.button ? `${payload.text}\n\n${payload.button.title}: ${payload.button.url}` : payload.text;
      const res = await this.client.sendPrivateReply(job.comment_id, { text });
      // Hat der Text geklappt, der Button aber nicht, liegt es am Button: ab jetzt direkt Text senden
      // (spart pro DM eine Anfrage – bei vielen DMs ein Vielfaches an Tempo).
      if (templateError) this.markButtonsUnsupported();
      return { message_id: res?.message_id ?? null, fallback: payload.button ? 'text' : undefined };
    }

    throw new Error(`Unbekannter Job-Typ: ${job.type}`);
  }
}

module.exports = { Worker, retryableFailures, retryRateLimitFailures, pacingMs };
