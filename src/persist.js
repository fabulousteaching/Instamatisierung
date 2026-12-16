'use strict';

/**
 * Speichert, was das Tool über das Instagram-Limit gelernt hat (geschätztes Limit, Anfragen der
 * letzten Stunde), in der Datenbank. So weiß es nach einem Neustart oder Update sofort wieder,
 * wie viel Kontingent noch frei ist – statt übervorsichtig neu zu lernen.
 */

function saveClientState(store, key, client, now = Date.now()) {
  if (!client || !client.exportState) return;
  store.setSetting(`limiter_${key}`, JSON.stringify(client.exportState(now)));
}

function loadClientState(store, key, client, now = Date.now()) {
  if (!client || !client.importState) return;
  try {
    const raw = store.getSetting(`limiter_${key}`);
    if (raw) client.importState(JSON.parse(raw), now);
  } catch {
    /* kaputter Eintrag – neu lernen */
  }
}

module.exports = { saveClientState, loadClientState };
