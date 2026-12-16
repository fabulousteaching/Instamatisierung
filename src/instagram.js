'use strict';

/**
 * Schlanker Client für die Instagram-APIs von Meta. Unterstützt zwei Varianten:
 *
 * 1. "instagram" – Instagram API mit Instagram-Login (ältere Apps)
 *    Host graph.instagram.com, Token beginnt mit "IG…", Endpunkte über /me.
 *    Berechtigungen: instagram_business_basic, instagram_business_manage_comments,
 *    instagram_business_manage_messages
 *
 * 2. "facebook" – "API setup with Unified login" (neue Apps seit Ende Oktober 2026)
 *    bzw. Facebook-Login. Host graph.facebook.com, meist ein System-User-Token ("EAA…"),
 *    Endpunkte über die Instagram-Konto-ID.
 *    Berechtigungen: instagram_basic, instagram_manage_comments, instagram_manage_messages,
 *    business_management
 *
 * Welche Variante gilt, wird beim Speichern des Tokens automatisch erkannt.
 */

// Fehlercodes der Graph API, bei denen sich ein erneuter Versuch lohnt
// (Rate-Limits, temporäre Störungen).
const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 368, 613]);

// Fehlercodes für "zu viele Anfragen" (App-, Nutzer- und Business-Limits).
// Hier lohnt sich ein erneuter Versuch erst nach längerer Wartezeit.
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014]);

/** Wie lange eine gemessene Auslastung als aktuell gilt. */
const USAGE_TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Kleinste Annahme fürs Stundenlimit – schützt davor, sich bei einer Fehlmessung selbst auszubremsen. */
const MIN_HOURLY_LIMIT = 60;

/**
 * Liest die Auslastungs-Angaben, die Meta bei jeder Antwort mitschickt
 * (X-App-Usage bzw. X-Business-Use-Case-Usage, Werte in Prozent des Limits).
 */
function parseUsageHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  let percent = null;
  let regainMinutes = 0;
  const bump = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    for (const key of ['call_count', 'total_cputime', 'total_time']) {
      const v = Number(entry[key]);
      if (Number.isFinite(v)) percent = Math.max(percent ?? 0, v);
    }
    const regain = Number(entry.estimated_time_to_regain_access);
    if (Number.isFinite(regain)) regainMinutes = Math.max(regainMinutes, regain);
  };
  try {
    const app = headers.get('x-app-usage');
    if (app) bump(JSON.parse(app));
  } catch {
    /* ignorieren */
  }
  try {
    const buc = headers.get('x-business-use-case-usage');
    if (buc) for (const list of Object.values(JSON.parse(buc))) for (const e of [].concat(list)) bump(e);
  } catch {
    /* ignorieren */
  }
  return percent === null ? null : { percent, regainMinutes };
}

const IG_USER_FIELDS = 'id,username,name,profile_picture_url';

class GraphApiError extends Error {
  constructor(
    message,
    { status = 0, code = null, subcode = null, transient = false, rateLimited = false, regainMinutes = 0, fbtraceId = null } = {},
  ) {
    super(message);
    this.name = 'GraphApiError';
    this.status = status;
    this.code = code;
    this.subcode = subcode;
    this.transient = transient || rateLimited;
    this.rateLimited = rateLimited;
    this.regainMinutes = regainMinutes;
    this.fbtraceId = fbtraceId;
  }

  toString() {
    const parts = [this.message];
    if (this.code !== null) parts.push(`Code ${this.code}${this.subcode ? `/${this.subcode}` : ''}`);
    if (this.status) parts.push(`HTTP ${this.status}`);
    return parts.join(' · ');
  }
}

/** Erkennt anhand des Tokens, welche API-Variante gilt. */
function detectMode(token) {
  return /^IG/.test(String(token || '').trim()) ? 'instagram' : 'facebook';
}

class InstagramClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl          Host für Instagram-Login, z. B. https://graph.instagram.com
   * @param {string} opts.facebookBaseUrl  Host für Unified/Facebook-Login, z. B. https://graph.facebook.com
   * @param {string} opts.version          z. B. v25.0
   * @param {() => string|null} opts.getToken      aktueller Access Token
   * @param {() => string|null} [opts.getMode]     "instagram" oder "facebook"
   * @param {() => string|null} [opts.getAccountId] Instagram-Konto-ID (für "facebook")
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({
    baseUrl = 'https://graph.instagram.com',
    facebookBaseUrl = 'https://graph.facebook.com',
    version,
    getToken,
    getMode = () => null,
    getAccountId = () => null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    now = () => Date.now(),
  }) {
    this.baseUrl = baseUrl;
    this.facebookBaseUrl = facebookBaseUrl;
    this.version = version;
    this.getToken = getToken;
    this.getMode = getMode;
    this.getAccountId = getAccountId;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.usage = null; // { percent, regainMinutes, at }
    this.now = now;
    this.callLog = []; // { t, kind, rejected } aller Anfragen der letzten Stunde
    this.limitEstimate = null; // geschätzte erlaubte Anfragen pro Stunde
    this.lastLimitHitAt = 0;
    this.lastHeaderAt = 0;
    this.lastProbeAt = 0;
  }

  /** Anzahl eigener Anfragen in der letzten Stunde (Instagram zählt eine rollierende Stunde). */
  callsLastHour(now = this.now()) {
    while (this.callLog.length && now - this.callLog[0].t >= HOUR_MS) this.callLog.shift();
    return this.callLog.length;
  }

  /** Gelerntes Wissen über das Instagram-Limit – zum Speichern, damit es einen Neustart überlebt. */
  exportState(now = this.now()) {
    this.callsLastHour(now);
    return {
      savedAt: now,
      limitEstimate: this.limitEstimate,
      lastLimitHitAt: this.lastLimitHitAt,
      lastProbeAt: this.lastProbeAt,
      callLog: this.callLog.map((c) => [c.t, c.kind, c.rejected ? 1 : 0]),
    };
  }

  importState(state, now = this.now()) {
    if (!state || typeof state !== 'object') return;
    if (now - Number(state.savedAt || 0) > 6 * HOUR_MS) return; // zu alt – lieber neu lernen
    if (Number.isFinite(state.limitEstimate) && state.limitEstimate > 0) this.limitEstimate = state.limitEstimate;
    this.lastLimitHitAt = Number(state.lastLimitHitAt) || 0;
    this.lastProbeAt = Number(state.lastProbeAt) || 0;
    if (Array.isArray(state.callLog)) {
      this.callLog = state.callLog
        .filter((e) => Array.isArray(e) && now - e[0] < HOUR_MS)
        .map(([t, kind, rejected]) => ({ t, kind, rejected: !!rejected }))
        .sort((a, b) => a.t - b.t);
    }
  }

  /** Übersicht der letzten Stunde: Anfragen nach Art und wie oft Instagram gebremst hat. */
  statsLastHour(now = this.now()) {
    this.callsLastHour(now);
    const stats = { total: 0, dm: 0, reply: 0, poll: 0, other: 0, rejected: 0 };
    for (const c of this.callLog) {
      stats.total++;
      stats[c.kind] = (stats[c.kind] || 0) + 1;
      if (c.rejected) stats.rejected++;
    }
    return stats;
  }

  /**
   * Ohne Auslastungs-Angaben von Meta weiß das Tool nicht, ob mehr erlaubt wäre. Ist viel zu tun und hat
   * Instagram 15 Minuten lang nicht gebremst, wird die Annahme vorsichtig um 15 % erhöht ("Herantasten").
   * Bremst Instagram, lernt das Tool die Grenze sofort neu (learnLimit).
   */
  considerRaisingLimit(defaultLimit, now = this.now()) {
    const quietFor = 10 * 60 * 1000;
    if (now - this.lastHeaderAt < USAGE_TTL_MS) return; // Meta liefert Angaben – dann wird genau gerechnet
    if (now - this.lastLimitHitAt < quietFor || now - this.lastProbeAt < quietFor) return;
    this.limitEstimate = Math.round((this.limitEstimate || defaultLimit) * 1.2);
    this.lastProbeAt = now;
  }

  /**
   * Geschätztes Stundenlimit (Anfragen pro Stunde) – gelernt aus Metas Auslastungs-Angaben
   * bzw. aus dem Moment, in dem Instagram bremst. null, solange unbekannt.
   */
  estimatedHourlyLimit() {
    return this.limitEstimate;
  }

  learnLimit({ percent = null, limited = false }) {
    const now = this.now();
    if (limited) this.lastLimitHitAt = now;
    else if (percent !== null) this.lastHeaderAt = now;
    // Die eigene Zählung kennt nur Anfragen seit dem Start dieses Prozesses. Instagram zählt aber
    // auch die Anfragen von davor (z. B. vor einem Neustart/Update) mit – in der ersten Stunde kann
    // die Schätzung daher zu niedrig ausfallen. Deshalb nie unter MIN_HOURLY_LIMIT schätzen,
    // so kann sich das Tool nicht selbst ausbremsen.
    const calls = this.callsLastHour(now);
    let estimate = null;
    if (limited) estimate = calls;
    else if (percent !== null && percent >= 10 && calls >= 3) estimate = calls / (percent / 100);
    if (!estimate || !Number.isFinite(estimate)) return;
    estimate = Math.max(MIN_HOURLY_LIMIT, estimate);
    // Beim Bremsen sofort übernehmen, sonst sanft angleichen.
    this.limitEstimate = limited || !this.limitEstimate ? Math.round(estimate) : Math.round(this.limitEstimate * 0.7 + estimate * 0.3);
  }

  /** Letzte gemessene Auslastung des Instagram-Kontingents (Prozent), oder null, wenn unbekannt/veraltet. */
  usageInfo(now = this.now()) {
    let info = this.usage;
    if (!info || now - info.at > USAGE_TTL_MS) info = null;
    // Nach Ablauf der angekündigten Wartezeit gilt das Limit als wieder frei.
    else if (info.limitedUntil && now >= info.limitedUntil) info = null;
    // Zusätzlich selbst mitzählen: eigene Anfragen der letzten Stunde im Verhältnis zum gelernten Limit.
    if (this.limitEstimate) {
      const own = Math.round((this.callsLastHour(now) / this.limitEstimate) * 100);
      if (!info) info = { percent: own, regainMinutes: 0, at: now, estimated: true };
      else if (own > info.percent) info = { ...info, percent: own };
    }
    return info;
  }

  recordUsage(usage, { limited = false, now = this.now() } = {}) {
    if (!usage && !limited) return;
    const percent = limited ? 100 : usage.percent;
    const regainMinutes = usage?.regainMinutes || 0;
    this.usage = {
      percent,
      regainMinutes,
      at: now,
      // Ohne Angabe von Meta gilt die Sperre nach 2 Minuten als vorbei (dann wird vorsichtig weitergemacht).
      limitedUntil: limited ? now + Math.max(regainMinutes, 2) * 60000 : null,
    };
  }

  mode() {
    return this.getMode() || detectMode(this.getToken());
  }

  /** Pfad-Präfix für Konto-Endpunkte: "/me" bzw. "/<Instagram-Konto-ID>". */
  accountPath() {
    if (this.mode() === 'instagram') return '/me';
    const id = this.getAccountId();
    if (!id) throw new GraphApiError('Instagram-Konto-ID fehlt. Bitte Token in den Einstellungen neu speichern.');
    return `/${encodeURIComponent(id)}`;
  }

  async request(method, path, { query = {}, json, token, mode, versioned = true, noToken = false } = {}) {
    const accessToken = noToken ? null : token ?? this.getToken();
    if (!noToken && !accessToken) {
      throw new GraphApiError('Kein Instagram Access Token hinterlegt. Bitte in den Einstellungen eintragen.');
    }

    const base = (mode ?? this.mode()) === 'instagram' ? this.baseUrl : this.facebookBaseUrl;
    const prefix = versioned ? `/${this.version}` : '';
    const url = new URL(`${base}${prefix}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    if (accessToken) url.searchParams.set('access_token', accessToken);

    const init = { method, headers: {}, signal: AbortSignal.timeout(this.timeoutMs) };
    if (json !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    }

    const kind = /\/messages$/.test(path) ? 'dm' : /\/replies$/.test(path) ? 'reply' : method === 'GET' && /^\/\d+(\/comments)?$/.test(path) ? 'poll' : 'other';
    const entry = { t: this.now(), kind, rejected: false };
    this.callLog.push(entry);
    let res;
    try {
      res = await this.fetch(url, init);
    } catch (err) {
      // Netzwerkfehler / Timeout -> später nochmal versuchen
      throw new GraphApiError(`Netzwerkfehler: ${err.message}`, { transient: true });
    }

    const usage = parseUsageHeaders(res.headers);
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    if (!res.ok || (body && body.error)) {
      const e = (body && body.error) || {};
      const code = typeof e.code === 'number' ? e.code : null;
      const rateLimited = RATE_LIMIT_CODES.has(code) || res.status === 429;
      const transient = res.status >= 500 || e.is_transient === true || TRANSIENT_CODES.has(code);
      if (rateLimited) {
        entry.rejected = true;
        this.recordUsage(usage, { limited: true });
        this.learnLimit({ limited: true });
      } else this.recordUsage(usage);
      throw new GraphApiError(e.error_user_msg || e.message || `HTTP ${res.status}`, {
        status: res.status,
        code,
        subcode: e.error_subcode ?? null,
        transient,
        rateLimited,
        regainMinutes: rateLimited ? this.usage.regainMinutes : 0,
        fbtraceId: e.fbtrace_id ?? null,
      });
    }
    this.recordUsage(usage);
    if (usage) this.learnLimit({ percent: usage.percent });
    return body;
  }

  /**
   * Prüft einen Token und ermittelt das Instagram-Konto.
   * @returns {Promise<{mode, user_id, id, username, name, profile_picture_url}>}
   */
  async resolveAccount(token, accountId) {
    const mode = detectMode(token);

    if (mode === 'instagram') {
      const me = await this.request('GET', '/me', {
        query: { fields: 'id,user_id,username,name,account_type,profile_picture_url' },
        token,
        mode,
      });
      return { mode, ...me, user_id: me.user_id ?? me.id };
    }

    // Unified login / Facebook-Login
    // Ungültiger Token (Code 190) oder Netzwerkprobleme sofort melden; andere Fehler
    // (z. B. fehlende Berechtigung für diesen Suchweg) nur überspringen.
    const tolerate = (err) => {
      if (err.code === 190 || err.transient || err.code === null) throw err;
      return null;
    };
    let id = accountId ? String(accountId).trim() : null;
    if (!id) {
      const assigned = await this.request('GET', '/me/assigned_instagram_accounts', {
        query: { fields: 'id,username' },
        token,
        mode,
      }).catch(tolerate);
      id = assigned?.data?.[0]?.id ?? null;
    }
    if (!id) {
      const pages = await this.request('GET', '/me/accounts', {
        query: { fields: 'instagram_business_account{id}' },
        token,
        mode,
      }).catch(tolerate);
      id = pages?.data?.find((p) => p.instagram_business_account)?.instagram_business_account.id ?? null;
    }
    if (!id) {
      throw new GraphApiError(
        'Instagram-Konto nicht automatisch gefunden. Bitte zusätzlich die Instagram-Konto-ID eintragen ' +
          '(steht im Meta-Portal bei „API setup with Unified login“ bzw. in den Unternehmenseinstellungen unter Instagram-Konten).',
      );
    }
    const account = await this.request('GET', `/${encodeURIComponent(id)}`, { query: { fields: IG_USER_FIELDS }, token, mode });
    return { mode, ...account, user_id: account.id };
  }

  /** Die letzten Beiträge des Kontos (für die Auswahl in einer Automation). */
  async listMedia(limit = 30) {
    const body = await this.request('GET', `${this.accountPath()}/media`, {
      query: {
        fields: 'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,comments_count',
        limit,
      },
    });
    return body?.data ?? [];
  }

  /** Anzahl der Kommentare eines Beitrags (1 günstige Anfrage). */
  async getCommentCount(mediaId) {
    const body = await this.request('GET', `/${encodeURIComponent(mediaId)}`, { query: { fields: 'comments_count' } });
    return typeof body?.comments_count === 'number' ? body.comments_count : null;
  }

  /**
   * Kommentare (inkl. Antworten im Thread) eines Beitrags – für den Abfrage-Modus.
   * Instagram liefert die neuesten zuerst. Weitere Seiten werden nur geladen, solange darauf
   * noch ausschließlich neue Kommentare stehen: Sobald ein schon bekannter Kommentar (isKnown)
   * oder einer älter als `since` auftaucht, ist Schluss – das spart viele Anfragen.
   */
  async listComments(mediaId, { limit = 50, since = 0, maxPages = 5, isKnown = null, after: startAfter } = {}) {
    const fields = 'id,text,timestamp,username,from,parent_id';
    const all = [];
    let after = startAfter;
    for (let page = 0; page < maxPages; page++) {
      const body = await this.request('GET', `/${encodeURIComponent(mediaId)}/comments`, {
        query: { fields: `${fields},replies.limit(50){${fields}}`, limit, after },
      });
      const data = body?.data ?? [];
      all.push(...data);
      after = body?.paging?.cursors?.after;
      if (!body?.paging?.next || !after || data.length === 0) break;
      // Neueste zuerst sortiert und schon bei älteren Kommentaren angekommen? Dann reicht es.
      const times = data.map((c) => Date.parse(c.timestamp)).filter(Number.isFinite);
      const newestFirst = times.length < 2 || times[0] >= times[times.length - 1];
      if (newestFirst && Math.min(...times) < since) break;
      if (newestFirst && isKnown && data.some((c) => c.id && isKnown(String(c.id)))) break;
    }
    return all;
  }

  /**
   * Anzahl UND neueste Kommentare eines Beitrags in einer einzigen Anfrage (spart Kontingent).
   * Weitere Seiten werden nur geladen, wenn die erste Seite ausschließlich neue Kommentare enthält.
   * @returns {Promise<{count: number|null, comments: object[]}>}
   */
  async getMediaComments(mediaId, { since = 0, isKnown = null, maxPages = 5 } = {}) {
    const fields = 'id,text,timestamp,username,from,parent_id';
    const body = await this.request('GET', `/${encodeURIComponent(mediaId)}`, {
      query: { fields: `comments_count,comments.limit(50){${fields},replies.limit(50){${fields}}}` },
    });
    const count = typeof body?.comments_count === 'number' ? body.comments_count : null;
    const first = body?.comments ?? {};
    const data = first.data ?? [];
    const comments = [...data];
    const after = first.paging?.cursors?.after;
    if (data.length > 0 && first.paging?.next && after && maxPages > 1) {
      const times = data.map((c) => Date.parse(c.timestamp)).filter(Number.isFinite);
      const newestFirst = times.length < 2 || times[0] >= times[times.length - 1];
      const reachedOld = newestFirst && Math.min(...times) < since;
      const reachedKnown = newestFirst && isKnown && data.some((c) => c.id && isKnown(String(c.id)));
      if (!reachedOld && !reachedKnown) {
        comments.push(...(await this.listComments(mediaId, { since, isKnown, maxPages: maxPages - 1, after })));
      }
    }
    return { count, comments };
  }

  /** Öffentliche Antwort unter einen Kommentar. */
  replyToComment(commentId, message) {
    return this.request('POST', `/${encodeURIComponent(commentId)}/replies`, { query: { message } });
  }

  /**
   * Private Antwort (DM) an die Person, die kommentiert hat.
   * Pro Kommentar ist nur EINE private Antwort möglich, innerhalb von 7 Tagen.
   */
  sendPrivateReply(commentId, { text, button }) {
    const message = button
      ? {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'button',
              text,
              buttons: [{ type: 'web_url', url: button.url, title: button.title }],
            },
          },
        }
      : { text };
    return this.request('POST', `${this.accountPath()}/messages`, {
      json: { recipient: { comment_id: commentId }, message },
    });
  }

  /** Abonniert die Kommentar-Webhooks für das verbundene Konto. */
  subscribeWebhooks(fields = ['comments']) {
    return this.request('POST', `${this.accountPath()}/subscribed_apps`, {
      query: { subscribed_fields: fields.join(',') },
    });
  }

  /** Tauscht den Code aus der Meta-Anmeldung (Unified login) gegen einen Token. */
  exchangeCode({ appId, appSecret, redirectUri, code }) {
    return this.request('GET', '/oauth/access_token', {
      query: { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code },
      mode: 'facebook',
      noToken: true,
    });
  }

  /** Verlängert einen Long-Lived Token um weitere 60 Tage (nur Instagram-Login). */
  refreshToken() {
    if (this.mode() !== 'instagram') {
      throw new GraphApiError('Dieser Token (Unified/Facebook-Login) muss nicht verlängert werden.');
    }
    return this.request('GET', '/refresh_access_token', {
      query: { grant_type: 'ig_refresh_token' },
      versioned: false,
    });
  }
}

module.exports = { InstagramClient, GraphApiError, detectMode, parseUsageHeaders, RATE_LIMIT_CODES };
