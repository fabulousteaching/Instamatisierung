'use strict';

const { handleComment } = require('./automation');

/**
 * Abfrage-Modus (Polling): holt neue Kommentare regelmäßig selbst über die API,
 * statt auf Webhooks zu warten.
 *
 * Nützlich, solange die Meta-App noch nicht live ist bzw. keinen "Advanced Access"
 * für Kommentar-Webhooks hat – und als Absicherung, falls Webhooks verloren gehen.
 * Doppelte Kommentare (Webhook + Abfrage) werden automatisch erkannt.
 *
 * Es werden nur Kommentare verarbeitet, die NACH dem ersten Start des Abfrage-Modus
 * geschrieben wurden – alte Kommentare bekommen also keine nachträglichen Antworten.
 */

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Private Antworten gehen nur 7 Tage lang

function flattenComments(comments) {
  const out = [];
  for (const c of comments) {
    out.push(c);
    for (const r of c.replies?.data ?? []) out.push({ ...r, parent_id: r.parent_id ?? c.id });
  }
  return out;
}

/** Spätestens so oft werden Kommentare eines Beitrags neu geladen, auch wenn sich die Anzahl nicht geändert hat. */
const FULL_REFRESH_MS = 15 * 60 * 1000;
/** Ab dieser Auslastung (Prozent des Instagram-Limits) wird nur jedes 2. Mal abgefragt … */
const USAGE_SLOW_PERCENT = 50;
/** … ab dieser nur jedes 5. Mal – damit genug Kontingent für DMs und Antworten bleibt. */
const USAGE_SLOWER_PERCENT = 80;
/** Ab dieser (Instagram bremst gerade) gar nicht. */
const USAGE_STOP_PERCENT = 100;
/**
 * Bei langer Warteschlange seltener nachschauen: Neue Kommentare müssten ohnehin warten, und
 * eine Abfrage holt bis zu 50 neue auf einmal. So bleibt mehr Kontingent für die DMs.
 */
const BACKLOG_STEPS = [
  [300, 10], // ab 300 wartenden Nachrichten: alle 10 Abfrage-Takte (bei 60 s = alle 10 Min.)
  [100, 5], // ab 100: alle 5 Takte
  [30, 3], // ab 30: alle 3 Takte
];

class Poller {
  constructor({ store, client, intervalMs, mediaCount = 5, logger = console, now = () => Date.now() }) {
    this.store = store;
    this.client = client;
    this.intervalMs = intervalMs;
    this.mediaCount = mediaCount;
    this.logger = logger;
    this.now = now;
    this.timer = null;
    this.busy = false;
    this.media = new Map(); // Beitrags-ID -> { count, fetchedAt }
    this.tickCounter = 0;
    this.lastSkipLog = 0;
    this.lastRun = null;
    this.combinedFetch = true; // Anzahl + Kommentare in einer Anfrage (wird abgeschaltet, falls Instagram das ablehnt)
  }

  start() {
    if (!this.intervalMs) return;
    this.logger.log(`Abfrage-Modus aktiv: alle ${Math.round(this.intervalMs / 1000)} s nach neuen Kommentaren schauen.`);
    const run = () => this.poll().catch((err) => this.logger.warn(`Abfrage fehlgeschlagen: ${err}`));
    this.timer = setInterval(run, this.intervalMs);
    setTimeout(run, 3000).unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    return { last_run: this.lastRun };
  }

  /** Müssen die Kommentare dieses Beitrags neu geladen werden (bei bekannter Anzahl)? */
  needsFetch(mediaId, count, now) {
    if (count === 0) return false;
    const seen = this.media.get(mediaId);
    if (!seen || count === null) return true;
    return count !== seen.count || now - seen.fetchedAt >= FULL_REFRESH_MS;
  }

  /** Wie viele Takte zwischen zwei Abfragen liegen sollen (Auslastung + Warteschlange). 0 = gar nicht. */
  pollEvery() {
    const usage = this.client.usageInfo ? this.client.usageInfo(this.now()) : null;
    if (usage && usage.percent >= USAGE_STOP_PERCENT) return 0;
    let every = 1;
    if (usage && usage.percent >= USAGE_SLOWER_PERCENT) every = 5;
    else if (usage && usage.percent >= USAGE_SLOW_PERCENT) every = 2;
    const pending = this.store.jobCounts().pending;
    for (const [threshold, n] of BACKLOG_STEPS) {
      if (pending >= threshold) {
        every = Math.max(every, n);
        break;
      }
    }
    return every;
  }

  /** @param {{force?: boolean}} [opts] force = sofort und alle Beiträge neu laden (Knopf „Jetzt nach neuen Kommentaren schauen“) */
  async poll({ force = false } = {}) {
    if (this.busy || !this.store.getSetting('access_token')) return { checked: 0, new: 0 };
    const every = this.pollEvery();
    if (every === 0) {
      if (this.now() - this.lastSkipLog > 10 * 60 * 1000) {
        this.lastSkipLog = this.now();
        this.logger.warn('Instagram bremst gerade – Abfrage kurz pausiert, DMs haben Vorrang.');
      }
      return { checked: 0, new: 0, skipped: 'limit' };
    }
    if (!force && this.tickCounter++ % every !== 0) return { checked: 0, new: 0, skipped: 'slow' };

    const rules = this.store.listEnabledRules();
    if (rules.length === 0) return { checked: 0, new: 0 };

    this.busy = true;
    try {
      const now = this.now();
      let since = Number(this.store.getSetting('poll_since') || 0);
      if (!since) {
        since = now;
        this.store.setSetting('poll_since', since);
      }
      const cutoff = Math.max(since, now - MAX_AGE_MS);
      const isKnown = (id) => this.store.hasComment(id);

      // Welche Beiträge? Die neuesten (falls eine Automation für alle Beiträge gilt) + alle ausgewählten.
      const counts = new Map(); // id -> bekannte Anzahl (aus der Beitragsliste) oder undefined
      try {
        if (rules.some((r) => r.media_ids.length === 0)) {
          for (const m of await this.client.listMedia(this.mediaCount)) {
            counts.set(String(m.id), typeof m.comments_count === 'number' ? m.comments_count : null);
          }
        }
      } catch (err) {
        if (err.rateLimited) return { checked: 0, new: 0, skipped: 'limit' };
        throw err;
      }
      for (const id of new Set(rules.flatMap((r) => r.media_ids))) if (!counts.has(id)) counts.set(id, undefined);

      let checked = 0;
      let fresh = 0;
      let failed = 0;
      for (const [mediaId, known] of counts) {
        let comments;
        let count = known;
        try {
          if (known !== undefined) {
            // Anzahl schon aus der Beitragsliste bekannt -> nur bei Änderung laden
            if (!force && !this.needsFetch(mediaId, known, now)) continue;
            comments = await this.client.listComments(mediaId, { since: cutoff, isKnown });
          } else if (this.combinedFetch && this.client.getMediaComments) {
            // Anzahl + neueste Kommentare in EINER Anfrage
            try {
              ({ count, comments } = await this.client.getMediaComments(mediaId, { since: cutoff, isKnown }));
            } catch (err) {
              if (err.rateLimited || err.transient || err.code === null) throw err;
              this.logger.warn(`Kombinierte Abfrage nicht möglich (${err}), nutze getrennte Abfragen.`);
              this.combinedFetch = false;
              count = await this.client.getCommentCount(mediaId);
              comments = this.needsFetch(mediaId, count, now) || force ? await this.client.listComments(mediaId, { since: cutoff, isKnown }) : [];
            }
          } else {
            count = this.client.getCommentCount ? await this.client.getCommentCount(mediaId) : null;
            if (!force && !this.needsFetch(mediaId, count, now)) continue;
            comments = await this.client.listComments(mediaId, { since: cutoff, isKnown });
          }
        } catch (err) {
          this.logger.warn(`Kommentare für Beitrag ${mediaId} nicht abrufbar: ${err}`);
          failed++;
          if (err.rateLimited) break;
          continue;
        }
        this.media.set(mediaId, { count: count ?? null, fetchedAt: now });
        checked++;
        for (const c of flattenComments(comments)) {
          const ts = Date.parse(c.timestamp);
          if (!c.id || !Number.isFinite(ts) || ts < cutoff) continue;
          if (this.store.hasComment(String(c.id))) continue;
          const outcome = handleComment(this.store, {
            id: String(c.id),
            account_id: this.store.getSetting('ig_user_id'),
            text: c.text ?? '',
            parent_id: c.parent_id != null ? String(c.parent_id) : null,
            from_id: c.from?.id != null ? String(c.from.id) : null,
            from_username: c.from?.username ?? c.username ?? null,
            media_id: String(mediaId),
          });
          if (outcome.status !== 'duplicate') {
            fresh++;
            this.logger.log(`[Abfrage] Kommentar von @${c.from?.username ?? c.username ?? '?'} -> ${outcome.status}`);
          }
        }
      }
      if (failed === 0) this.lastRun = { at: now, checked, new: fresh };
      return { checked, new: fresh };
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { Poller, flattenComments };
