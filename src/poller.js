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
    this.slowCounter = 0;
    this.lastSkipLog = 0;
    this.lastRun = null;
    this.countErrors = 0;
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

  /**
   * Welche Beiträge geprüft werden und wie viele Kommentare sie gerade haben.
   * Nur Beiträge, für die eine aktive Automation gilt – das spart Anfragen bei Instagram.
   * @returns {Promise<Map<string, number|null>>}
   */
  async mediaToCheck() {
    this.countErrors = 0;
    const rules = this.store.listEnabledRules();
    const counts = new Map();
    if (rules.length === 0) return counts;

    if (rules.some((r) => r.media_ids.length === 0)) {
      for (const m of await this.client.listMedia(this.mediaCount)) {
        counts.set(String(m.id), typeof m.comments_count === 'number' ? m.comments_count : null);
      }
    }
    for (const id of new Set(rules.flatMap((r) => r.media_ids))) {
      if (counts.has(id)) continue;
      try {
        counts.set(id, this.client.getCommentCount ? await this.client.getCommentCount(id) : null);
      } catch (err) {
        if (err.rateLimited) throw err;
        this.countErrors++;
        this.logger.warn(`Beitrag ${id} nicht abrufbar: ${err}`);
      }
    }
    return counts;
  }

  /** Müssen die Kommentare dieses Beitrags neu geladen werden? */
  needsFetch(mediaId, count, now) {
    if (count === 0) return false;
    const seen = this.media.get(mediaId);
    if (!seen || count === null) return true;
    return count !== seen.count || now - seen.fetchedAt >= FULL_REFRESH_MS;
  }

  skipBecauseOfLimit(force) {
    const usage = this.client.usageInfo ? this.client.usageInfo(this.now()) : null;
    if (!usage) return null;
    if (usage.percent >= USAGE_STOP_PERCENT) {
      if (this.now() - this.lastSkipLog > 10 * 60 * 1000) {
        this.lastSkipLog = this.now();
        this.logger.warn('Instagram bremst gerade – Abfrage kurz pausiert, DMs haben Vorrang.');
      }
      return 'limit';
    }
    if (force) return null;
    if (usage.percent >= USAGE_SLOWER_PERCENT) return this.slowCounter++ % 5 === 0 ? null : 'slow';
    if (usage.percent >= USAGE_SLOW_PERCENT) return this.slowCounter++ % 2 === 0 ? null : 'slow';
    return null;
  }

  /** @param {{force?: boolean}} [opts] force = alle Beiträge neu laden (Knopf „Jetzt nach neuen Kommentaren schauen“) */
  async poll({ force = false } = {}) {
    if (this.busy || !this.store.getSetting('access_token')) return { checked: 0, new: 0 };
    const skipped = this.skipBecauseOfLimit(force);
    if (skipped) return { checked: 0, new: 0, skipped };

    this.busy = true;
    try {
      const now = this.now();
      let since = Number(this.store.getSetting('poll_since') || 0);
      if (!since) {
        since = now;
        this.store.setSetting('poll_since', since);
      }
      const cutoff = Math.max(since, now - MAX_AGE_MS);
      const accountId = this.store.getSetting('ig_user_id');

      let counts;
      try {
        counts = await this.mediaToCheck();
      } catch (err) {
        if (err.rateLimited) return { checked: 0, new: 0, skipped: 'limit' };
        throw err;
      }

      let checked = 0;
      let fresh = 0;
      let failed = this.countErrors;
      for (const [mediaId, count] of counts) {
        if (!force && !this.needsFetch(mediaId, count, now)) continue;
        let comments;
        try {
          comments = flattenComments(
            await this.client.listComments(mediaId, { since: cutoff, isKnown: (id) => this.store.hasComment(id) }),
          );
        } catch (err) {
          this.logger.warn(`Kommentare für Beitrag ${mediaId} nicht abrufbar: ${err}`);
          failed++;
          if (err.rateLimited) break;
          continue;
        }
        this.media.set(mediaId, { count, fetchedAt: now });
        checked++;
        for (const c of comments) {
          const ts = Date.parse(c.timestamp);
          if (!c.id || !Number.isFinite(ts) || ts < cutoff) continue;
          if (this.store.hasComment(String(c.id))) continue;
          const outcome = handleComment(this.store, {
            id: String(c.id),
            account_id: accountId,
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
