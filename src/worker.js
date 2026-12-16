'use strict';

const { refreshTokenIfDue } = require('./account');
const { buildActions } = require('./matcher');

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

/** Metas Obergrenze für private Antworten (DMs auf Kommentare) pro Instagram-Konto und Stunde – gilt für alle Apps zusammen. */
const ACCOUNT_DM_CAP_PER_HOUR = 750;
const ACCOUNT_DM_CAP_SHARE = 0.98;

/**
 * Eine "Bahn" = eine Meta-App mit eigenem Kontingent. Jede Bahn hat ihr eigenes Tempo und ihre
 * eigene Pause; alle holen sich die Nachrichten aus derselben Warteschlange (jede nur einmal).
 */
class Lane {
  constructor(client, name, worker) {
    this.client = client;
    this.name = name;
    this.worker = worker;
    this.lastCallAt = 0;
    this.pausedUntil = 0;
    this.limitStreak = 0;
    this.sendLog = [];
  }

  sendsLastHour(now) {
    while (this.sendLog.length && now - this.sendLog[0] >= 60 * MINUTE) this.sendLog.shift();
    return this.sendLog.length;
  }

  /** Abstand zwischen zwei Sendungen dieser Bahn (ms), abhängig von ihrer Instagram-Auslastung. */
  intervalMs(queued, now) {
    const { client } = this;
    const usage = client.usageInfo ? client.usageInfo(now) : null;
    const percent = usage ? usage.percent : null;
    const learned = client.estimatedHourlyLimit ? client.estimatedHourlyLimit() : null;
    // Echter Instagram-Client: von Anfang an gleichmäßig senden (mit Standardwert, bis das Limit gelernt ist).
    const limit = learned || (client.estimatedHourlyLimit ? DEFAULT_HOURLY_LIMIT : null);
    let interval;
    if (limit) {
      // Gleichmäßig über die Stunde verteilen; was der Abfrage-Modus nicht braucht, geht an die DMs.
      // Andere Anfragen = Nachschauen & Sonstiges (nicht DMs/Antworten) – zählt auch, was vor einem Neustart geschah.
      let others;
      if (client.statsLastHour) {
        const st = client.statsLastHour(now);
        others = (st.poll || 0) + (st.other || 0);
      } else {
        const allCalls = client.callsLastHour ? client.callsLastHour(now) : this.sendsLastHour(now);
        others = Math.max(0, allCalls - this.sendsLastHour(now));
      }
      const budget = Math.min(limit * TOTAL_SHARE, Math.max(limit * MIN_SEND_SHARE, limit * TOTAL_SHARE - others));
      const evenly = (60 * 60 * 1000) / Math.max(1, budget);
      const quiet = (percent === null || percent < 30) && queued <= SMALL_QUEUE;
      interval = quiet ? 0 : evenly;
    } else {
      interval = pacingMs(percent);
    }
    return Math.min(MAX_INTERVAL_MS, Math.max(this.worker.minIntervalMs, interval));
  }

  canSend(queued, now) {
    return now >= this.pausedUntil && now >= this.lastCallAt + this.intervalMs(queued, now);
  }
}

/**
 * Arbeitet die Warteschlange ab: verschickt DMs und öffentliche Antworten,
 * wiederholt bei temporären Fehlern und hält Abstand zwischen API-Aufrufen.
 * Mit einer zweiten Meta-App (extraClients) wird auf mehrere Bahnen verteilt.
 */
class Worker {
  constructor({
    store,
    client,
    extraClients = () => [],
    minIntervalMs = 2000,
    maxAttempts = 3,
    logger = console,
    now = () => Date.now(),
  }) {
    this.store = store;
    this.client = client;
    this.extraClients = extraClients;
    this.minIntervalMs = minIntervalMs;
    this.maxAttempts = maxAttempts;
    this.logger = logger;
    this.now = now;
    this.busy = false;
    this.timers = [];
    this.primary = new Lane(client, 'App 1', this);
    this.extraLanes = new Map(); // client -> Lane
    this.dmLog = []; // Zeitpunkte aller DMs (alle Apps) der letzten Stunde
  }

  /** Alle aktiven Bahnen (Haupt-App + ggf. zweite App). */
  lanes() {
    const extras = (this.extraClients() || []).map((c, i) => {
      if (!this.extraLanes.has(c)) this.extraLanes.set(c, new Lane(c, `App ${i + 2}`, this));
      return this.extraLanes.get(c);
    });
    return [this.primary, ...extras];
  }

  // --- Kompatibilität / Anzeige (Haupt-Bahn) ---
  get pausedUntil() {
    return this.primary.pausedUntil;
  }

  sendsLastHour(now = this.now()) {
    return this.primary.sendsLastHour(now);
  }

  dmsLastHour(now = this.now()) {
    while (this.dmLog.length && now - this.dmLog[0] >= 60 * MINUTE) this.dmLog.shift();
    return this.dmLog.length;
  }

  accountCapReached(now = this.now()) {
    return this.dmsLastHour(now) >= ACCOUNT_DM_CAP_PER_HOUR * ACCOUNT_DM_CAP_SHARE;
  }

  /**
   * Gemeinsamer Abstand zwischen zwei Sendungen über alle Bahnen (ms) – für die Anzeige von Tempo und Restzeit.
   * @param {number} [queued] Anzahl wartender Nachrichten (Standard: aktuell fällige)
   */
  currentIntervalMs(queued) {
    const now = this.now();
    const count = queued ?? this.store.countDueJobs(now);
    const rates = this.lanes().map((l) => 1 / Math.max(1, l.intervalMs(count, now)));
    let interval = 1 / rates.reduce((a, b) => a + b, 0);
    // Metas Obergrenze pro Konto: höchstens 750 DMs pro Stunde, egal wie viele Apps.
    interval = Math.max(interval, (60 * MINUTE) / (ACCOUNT_DM_CAP_PER_HOUR * ACCOUNT_DM_CAP_SHARE));
    return Math.round(interval < this.minIntervalMs ? this.minIntervalMs : interval);
  }

  /** Darf gerade irgendeine Bahn senden? */
  canSendNow() {
    return !!this.readyLane(this.store.countDueJobs(this.now()));
  }

  readyLane(queued) {
    const now = this.now();
    if (this.accountCapReached(now)) return null;
    return this.lanes().find((l) => l.canSend(queued, now)) || null;
  }

  /** Ist der Versand gerade komplett pausiert (alle Bahnen gebremst)? */
  pauseInfo() {
    const now = this.now();
    const lanes = this.lanes();
    if (lanes.every((l) => l.pausedUntil > now)) return { paused_until: Math.min(...lanes.map((l) => l.pausedUntil)) };
    return null;
  }

  /** Übersicht je App für das Dashboard. */
  laneInfo() {
    const now = this.now();
    return this.lanes().map((l) => ({
      name: l.name,
      paused_until: l.pausedUntil > now ? l.pausedUntil : null,
      sent_last_hour: l.client.statsLastHour ? (l.client.statsLastHour(now).dm || 0) + (l.client.statsLastHour(now).reply || 0) : l.sendsLastHour(now),
      rejected_last_hour: l.client.statsLastHour ? l.client.statsLastHour(now).rejected || 0 : 0,
      estimated_limit: l.client.estimatedHourlyLimit ? l.client.estimatedHourlyLimit() : null,
      interval_seconds: Math.round(l.intervalMs(this.store.countDueJobs(now), now) / 1000),
    }));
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
      const due = this.store.countDueJobs(this.now());
      // Viel zu tun? Dann vorsichtig ausprobieren, ob Instagram mehr erlaubt als angenommen.
      if (due > SMALL_QUEUE) {
        for (const l of this.lanes()) l.client.considerRaisingLimit?.(DEFAULT_HOURLY_LIMIT, this.now());
      }
      let lane;
      let job;
      while ((lane = this.readyLane(this.store.countDueJobs(this.now()))) && (job = this.store.claimNextJob(this.now()))) {
        await this.process(job, lane);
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

  async throttle(lane) {
    // Grundabstand zwischen zwei Aufrufen derselben Bahn (das Tempo je nach Auslastung regelt canSend).
    const wait = lane.lastCallAt + this.minIntervalMs - this.now();
    if (wait > 0 && wait <= 10000) await sleep(wait);
    lane.lastCallAt = this.now();
    lane.sendLog.push(lane.lastCallAt);
  }

  async process(job, lane = this.primary) {
    try {
      const result = await this.execute(job, lane);
      this.store.completeJob(job.id, lane === this.primary ? result : { ...result, via: lane.name });
      lane.limitStreak = 0;
    } catch (err) {
      const message = errorText(err);
      if (err && err.rateLimited) {
        // Diese App wird gebremst: nur diese Bahn kurz pausieren. Die Nachricht geht zurück in die
        // Warteschlange – ist eine andere App frei, übernimmt die sie gleich.
        lane.limitStreak++;
        const base = LIMIT_PAUSE_MIN[Math.min(lane.limitStreak - 1, LIMIT_PAUSE_MIN.length - 1)] * MINUTE;
        const pause = Math.max(base, Math.min((err.regainMinutes || 0) * MINUTE, 60 * MINUTE));
        const now = this.now();
        lane.pausedUntil = now + pause;
        const otherFree = this.lanes().some((l) => l !== lane && l.pausedUntil <= now);
        if (now - job.created_at < MAX_RETRY_AGE_MS) {
          // Freie andere App: Nachricht behält ihren Platz vorne in der Warteschlange.
          this.store.retryJob(job.id, message, otherFree ? Math.min(job.run_at, now) : now + pause);
          this.logger.warn(
            `Instagram bremst ${lane.name} – kurze Pause bis ${new Date(lane.pausedUntil).toLocaleTimeString('de-DE')}` +
              (otherFree ? ', die andere App macht weiter.' : ', danach geht es weiter.'),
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

  /**
   * Inhalt der Nachricht mit dem AKTUELLEN Text/Link der Automation – so gelten Änderungen an der
   * Automation auch für Nachrichten, die schon in der Warteschlange stehen. Gibt es die Automation
   * oder diese Aktion nicht mehr, wird der beim Einreihen gespeicherte Inhalt verwendet.
   */
  currentPayload(job) {
    if (!job.rule_id || !this.store.getRule) return job.payload;
    const rule = this.store.getRule(job.rule_id);
    const comment = this.store.getComment ? this.store.getComment(job.comment_id) : null;
    if (!rule || !comment) return job.payload;
    const actions = buildActions(rule, comment);
    return (job.type === 'dm' ? actions.dm : actions.reply) || job.payload;
  }

  async execute(job, lane = this.primary) {
    const payload = this.currentPayload(job);
    const { client } = lane;
    if (job.type === 'reply') {
      await this.throttle(lane);
      const res = await client.replyToComment(job.comment_id, payload.message);
      return { id: res?.id ?? null };
    }

    if (job.type === 'dm') {
      let templateError = null;
      if (payload.button && !this.buttonsUnsupported()) {
        await this.throttle(lane);
        try {
          const res = await client.sendPrivateReply(job.comment_id, payload);
          this.dmLog.push(this.now());
          return { message_id: res?.message_id ?? null };
        } catch (err) {
          // Falls Instagram die Button-Vorlage ablehnt: als reinen Text mit Link senden.
          if (err.transient) throw err;
          templateError = err;
          this.logger.warn(`Button-Nachricht abgelehnt (${errorText(err)}), sende Text mit Link.`);
        }
      }
      await this.throttle(lane);
      const text = payload.button ? `${payload.text}\n\n${payload.button.title}: ${payload.button.url}` : payload.text;
      const res = await client.sendPrivateReply(job.comment_id, { text });
      this.dmLog.push(this.now());
      // Hat der Text geklappt, der Button aber nicht, liegt es am Button: ab jetzt direkt Text senden.
      if (templateError) this.markButtonsUnsupported();
      return { message_id: res?.message_id ?? null, fallback: payload.button ? 'text' : undefined };
    }

    throw new Error(`Unbekannter Job-Typ: ${job.type}`);
  }
}

module.exports = { Worker, retryableFailures, retryRateLimitFailures, pacingMs, ACCOUNT_DM_CAP_PER_HOUR };
