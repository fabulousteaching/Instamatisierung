'use strict';

/**
 * Zweite Meta-App: eine zusätzliche App-Registrierung für dasselbe Instagram-Konto.
 * Instagram vergibt das Anfrage-Kontingent pro App – mit einer zweiten App verteilt das Tool
 * die DMs auf beide und schafft so mehr pro Stunde. Metas Obergrenze pro Konto
 * (750 private Antworten pro Stunde) gilt weiterhin und wird vom Versand eingehalten.
 */

const PREFIX = 'app2_';
const KEYS = ['access_token', 'api_mode', 'ig_user_id', 'username', 'enabled', 'connected_at'];

function secondAppConnected(store) {
  return !!store.getSetting(`${PREFIX}access_token`);
}

function secondAppEnabled(store) {
  return secondAppConnected(store) && store.getSetting(`${PREFIX}enabled`) !== '0';
}

function secondAppStatus(store) {
  return {
    connected: secondAppConnected(store),
    enabled: secondAppEnabled(store),
    username: store.getSetting(`${PREFIX}username`),
    connected_at: Number(store.getSetting(`${PREFIX}connected_at`)) || null,
  };
}

/**
 * Prüft den Token der zweiten App und speichert ihn – nur wenn er zu DEMSELBEN
 * Instagram-Konto gehört wie die Haupt-App.
 */
async function saveSecondAppToken(store, client2, token, now = Date.now()) {
  const mainId = store.getSetting('ig_user_id');
  const mainUser = store.getSetting('ig_username');
  if (!mainId) throw new Error('Bitte zuerst die Haupt-App mit Instagram verbinden.');
  let account;
  try {
    account = await client2.resolveAccount(token, mainId);
  } catch {
    account = await client2.resolveAccount(token, null);
  }
  const sameAccount =
    String(account.user_id) === String(mainId) ||
    (mainUser && account.username && account.username.toLowerCase() === mainUser.toLowerCase());
  if (!sameAccount) {
    throw new Error(
      `Die zweite App ist mit @${account.username || account.user_id} verbunden, nicht mit @${mainUser || mainId}. ` +
        'Bitte bei Meta dasselbe Instagram-Konto auswählen.',
    );
  }
  store.transaction(() => {
    store.setSetting(`${PREFIX}access_token`, token);
    store.setSetting(`${PREFIX}api_mode`, account.mode ?? null);
    store.setSetting(`${PREFIX}ig_user_id`, account.user_id ?? mainId);
    store.setSetting(`${PREFIX}username`, account.username ?? mainUser);
    store.setSetting(`${PREFIX}enabled`, '1');
    store.setSetting(`${PREFIX}connected_at`, now);
  });
  return account;
}

function setSecondAppEnabled(store, enabled) {
  if (!secondAppConnected(store)) throw new Error('Es ist keine zweite App verbunden.');
  store.setSetting(`${PREFIX}enabled`, enabled ? '1' : '0');
}

function removeSecondApp(store) {
  store.transaction(() => {
    for (const k of KEYS) store.setSetting(`${PREFIX}${k}`, null);
    for (const k of ['fb_app_id', 'fb_config_id', 'fb_redirect_uri', 'fb_app_secret', 'oauth_state']) {
      store.setSetting(`${PREFIX}${k}`, null);
    }
  });
}

module.exports = {
  PREFIX,
  secondAppConnected,
  secondAppEnabled,
  secondAppStatus,
  saveSecondAppToken,
  setSecondAppEnabled,
  removeSecondApp,
};
