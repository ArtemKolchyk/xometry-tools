// Статистика использования: раз в час — какие скрипты включены и сколько раз пользовались их кнопками.
// Подключается из service-worker.js (importScripts). Отправляется только: случайный ID браузера, имя пользователя
// Salesforce (если выдан доступ Salesforce API — чтобы понимать, кому помочь со скриптами), версия расширения,
// Pause all, админский режим, список включённых скриптов и счётчики действий. Никаких кейсов, деталей,
// партнёров, клиентов и текстов.
// Выключается в popup → Settings → Usage stats (xt:prefs.usageStats, по умолчанию включено).
// Приёмник — веб-приложение Google Apps Script (stats/usage-stats.gs).
'use strict';

const STATS_URL = 'https://script.google.com/macros/s/AKfycbyferHengyBZoqLvqA7bxX-QErLt0cYhXK6DRn-JykyMJnoc9JLyjHAblKYcwvFZyeM/exec';
const STATS_ID_KEY = 'xt:statsId';
const STATS_SENT_KEY = 'xt:statsSentAt';
const STATS_COUNTS_KEY = 'xt:statsCounts';   // { scriptId: { action: n } } — ещё не отправленные
const STATS_NAME_KEY = 'xt:statsName';   // { name, at } — имя пользователя Salesforce
const STATS_EVERY_MS = 60 * 60 * 1000;
const STATS_NAME_EVERY_MS = 24 * 60 * 60 * 1000;

// Скрипты со счётчиками действий (XT.usage.track в content scripts и usageCount ниже). Остальные ничего не ждут
// от пользователя (ERP sidebar, Queue summary…): для них в таблице только «включён».
const STATS_TRACKED = [
  'sf-take-case', 'sf-child-case', 'sf-case-shipping-block', 'sf-case-quick-text', 'sf-case-erp-button',
  'sf-case-cc-check', 'sf-case-info-panel', 'partner-rating', 'qcc-quick-verdict', 'qcc-part-info', 'auto-refresh',
  'sf-new-case-alert',
];
const STATS_NAME_RE = /^[a-z0-9-]{1,40}$/;
// Доступ Salesforce API (опциональные разрешения скриптов в registry.js); его же проверяет service-worker.js
const SF_API_ACCESS = { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] };

// Включённые скрипты — как их видит XT.settings.watch (src/common/settings.js): переключатель с учётом
// значения по умолчанию, Pause all и админского режима
function enabledScripts(saved, prefs) {
  const { scripts, scriptAvailable } = globalThis.XT.registry;
  return scripts
    .filter((s) => !s.stub)
    .filter((s) => (s.id in saved ? !!saved[s.id] : s.defaultEnabled !== false))
    .filter((s) => scriptAvailable(s, !!prefs.adminMode))
    .map((s) => s.id);
}

async function statsOn() {
  const items = await chrome.storage.sync.get('xt:prefs');
  return (items['xt:prefs'] || {}).usageStats !== false;
}

// Записи счётчиков по очереди: сообщения приходят одновременно, а storage — «прочитать и записать»
let countsQueue = Promise.resolve();
function updateCounts(fn) {
  countsQueue = countsQueue.then(async () => {
    const items = await chrome.storage.local.get(STATS_COUNTS_KEY);
    const counts = items[STATS_COUNTS_KEY] || {};
    fn(counts);
    await chrome.storage.local.set({ [STATS_COUNTS_KEY]: counts });
  }).catch(() => {});
  return countsQueue;
}

// +1 к действию скрипта
async function usageCount(script, action) {
  if (!STATS_TRACKED.includes(script) || !STATS_NAME_RE.test(String(action))) return;
  if (!(await statsOn())) return;
  await updateCounts((c) => {
    c[script] = c[script] || {};
    c[script][action] = (c[script][action] || 0) + 1;
  });
  sendUsageStats().catch(() => {});
}

// Имя пользователя Salesforce — раз в сутки, если выдан доступ Salesforce API (без него имени нет, только ID)
async function usageHello(pageUrl) {
  if (!chrome.cookies || !(await statsOn())) return;
  const items = await chrome.storage.local.get(STATS_NAME_KEY);
  const known = items[STATS_NAME_KEY];
  if (!known || Date.now() - (known.at || 0) > STATS_NAME_EVERY_MS) {
    try {
      const me = await sfMe(await sfSession(pageUrl));   // service-worker.js
      if (me && me.name) await chrome.storage.local.set({ [STATS_NAME_KEY]: { name: me.name, at: Date.now() } });
    } catch (e) {
      // Не вошёл в Salesforce / нет доступа — попробуем при следующей странице
    }
  }
  sendUsageStats().catch(() => {});
}

async function sendUsageStats({ force = false } = {}) {
  if (!STATS_URL) return;
  const sync = await chrome.storage.sync.get(['xt:enabled', 'xt:prefs']);
  const prefs = sync['xt:prefs'] || {};
  if (prefs.usageStats === false) return;

  const local = await chrome.storage.local.get([STATS_ID_KEY, STATS_SENT_KEY, STATS_COUNTS_KEY, STATS_NAME_KEY]);
  if (!force && Date.now() - (local[STATS_SENT_KEY] || 0) < STATS_EVERY_MS) return;
  let id = local[STATS_ID_KEY];
  if (!id) {
    id = crypto.randomUUID();
    await chrome.storage.local.set({ [STATS_ID_KEY]: id });
  }
  // Отметка до отправки: несколько пробуждений service worker подряд не отправят дважды
  await chrome.storage.local.set({ [STATS_SENT_KEY]: Date.now() });

  const counts = local[STATS_COUNTS_KEY] || {};
  const body = {
    id,
    name: (local[STATS_NAME_KEY] || {}).name || '',
    version: chrome.runtime.getManifest().version,
    paused: !!prefs.paused,
    admin: !!prefs.adminMode,
    sfApi: await chrome.permissions.contains(SF_API_ACCESS).catch(() => false),
    enabled: enabledScripts(sync['xt:enabled'] || {}, prefs),
    tracked: STATS_TRACKED,
    counts,
  };
  try {
    // no-cors + text/plain: без отдельного разрешения на домен Google; ответ не читаем
    await fetch(STATS_URL, {
      method: 'POST', mode: 'no-cors', credentials: 'omit',
      headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body),
    });
  } catch (e) {
    // Нет сети — попробуем в следующий раз, счётчики остаются
    await chrome.storage.local.remove(STATS_SENT_KEY);
    return;
  }
  // Отправленное вычитаем (за время отправки могли прибавиться новые действия)
  await updateCounts((c) => {
    Object.entries(counts).forEach(([script, actions]) => {
      Object.entries(actions).forEach(([action, n]) => {
        if (!c[script]) return;
        c[script][action] = (c[script][action] || 0) - n;
        if (c[script][action] <= 0) delete c[script][action];
      });
      if (c[script] && !Object.keys(c[script]).length) delete c[script];
    });
  });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'XT_USAGE') usageCount(String(msg.script), String(msg.action)).catch(() => {});
  if (msg && msg.type === 'XT_USAGE_HELLO' && sender.url) usageHello(sender.url).catch(() => {});
  return false;
});

// Доступ выдали: имя узнать при следующей странице Salesforce и отправить статистику сразу (флаг sfApi)
chrome.permissions.onAdded.addListener(() => {
  chrome.storage.local.remove([STATS_NAME_KEY, STATS_SENT_KEY]).catch(() => {});
});

// При каждом пробуждении service worker (он просыпается от сообщений страниц) — проверка раз в час
sendUsageStats().catch(() => {});
chrome.runtime.onStartup.addListener(() => { sendUsageStats().catch(() => {}); });
// После обновления расширения — сразу, чтобы в таблице была новая версия
chrome.runtime.onInstalled.addListener(() => { sendUsageStats({ force: true }).catch(() => {}); });
