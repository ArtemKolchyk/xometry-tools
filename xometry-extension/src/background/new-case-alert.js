// New case alert: уведомление Windows и звук о новых кейсах в очереди. Подключается из service-worker.js (importScripts).
// Два способа найти новый кейс (уведомляет тот, кто нашёл первым; повтор того же кейса отсекает NCA_ALERTED_KEY):
//   • API (есть доступ Salesforce API): раз в intervalMin минут (chrome.alarms) — результаты list view целиком
//     (/listviews/<id>/results, до 2000 строк). Не нужны ни открытая вкладка, ни перезагрузка, ни сортировка.
//     Какой список — последний открытый Case list view (XT_NCA_WATCH от content script).
//   • Страница (src/content/salesforce-new-case-alert.js): строки открытого списка после перезагрузки (Auto refresh).
// Запомненные кейсы — общая запись xt:queueSeen:<filterName> со страницей: заголовок вкладки «(2) New cases»
// ведёт content script по её полю unseen. apiAt — когда API последний раз видел список (свой отсчёт «первого раза»).
// Уведомления — опциональное разрешение notifications (кнопка в popup); без него остаются звук и заголовок вкладки.
// Звук — offscreen-документ (src/offscreen/chime.html): фоновая вкладка сама играть звук не может.
'use strict';

const NCA_SCRIPT = 'sf-new-case-alert';
const NCA_ALERTED_KEY = 'xt:newCaseAlerted';   // caseId → когда уведомили: список в двух вкладках — одно уведомление
const NCA_ALERTED_MS = 24 * 60 * 60 * 1000;
const NCA_NOTIF_PREFIX = 'xt-newcase:';
const NCA_MAX_SEPARATE = 3;   // больше новых кейсов сразу — одно общее уведомление
const NCA_DEFAULTS = { notify: true, sound: true, title: true, onlyNew: true, skipItar: true, intervalMin: 2 };   // как в registry.js

async function ncaOptions() {
  const key = `xt:options:${NCA_SCRIPT}`;
  return { ...NCA_DEFAULTS, ...((await chrome.storage.sync.get(key))[key] || {}) };
}

// ---------------- Звук ----------------
const CHIME_URL = 'src/offscreen/chime.html';

async function playChime() {
  const has = chrome.runtime.getContexts
    ? (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0 : false;
  if (!has) {
    try {
      await chrome.offscreen.createDocument({
        url: CHIME_URL, reasons: ['AUDIO_PLAYBACK'], justification: 'Plays the new case alert sound',
      });
    } catch (e) {
      if (!/single offscreen|already/i.test(e.message)) throw e;
    }
  }
  await chrome.runtime.sendMessage({ type: 'XT_CHIME' }).catch(() => {});
}

// ---------------- Уведомления ----------------
// id уведомления → что открыть по клику (storage.session: service worker засыпает между уведомлением и кликом)
async function rememberTarget(id, target) {
  const key = `xt:notif:${id}`;
  await chrome.storage.session.set({ [key]: target }).catch(() => {});
}

async function notify(cases, total, list, tab, listUrl) {
  if (!chrome.notifications) return false;   // разрешение не выдано
  const icon = chrome.runtime.getURL('icons/icon128.png');
  const from = list ? `Salesforce · ${list}` : 'Salesforce';
  if (total <= NCA_MAX_SEPARATE) {
    for (const c of cases) {
      const id = `${NCA_NOTIF_PREFIX}${c.id}:${Date.now()}`;
      await rememberTarget(id, { url: c.url, windowId: tab && tab.windowId });
      await chrome.notifications.create(id, {
        type: 'basic', iconUrl: icon, silent: true, priority: 2,
        title: `New case${c.number ? ` ${c.number}` : ''}`,
        message: c.subject || 'Click to open the case',
        contextMessage: from,
      });
    }
  } else {
    const id = `${NCA_NOTIF_PREFIX}list:${Date.now()}`;
    // Нашла страница — открыть её вкладку; нашёл API — открыть список по ссылке
    await rememberTarget(id, tab ? { tabId: tab.id, windowId: tab.windowId } : { url: listUrl || '' });
    await chrome.notifications.create(id, {
      type: 'basic', iconUrl: icon, silent: true, priority: 2,
      title: `${total} new cases`,
      message: cases.slice(0, 4).map((c) => [c.number, c.subject].filter(Boolean).join(' · ')).join('\n'),
      contextMessage: `${from} · click to open the list`,
    });
  }
  return true;
}

async function newCasesArrived(msg, tab) {
  const opts = await ncaOptions();
  // Защита от повтора: тот же кейс уже был в уведомлении (список открыт в двух вкладках)
  const items = await chrome.storage.local.get(NCA_ALERTED_KEY);
  const alerted = items[NCA_ALERTED_KEY] || {};
  const now = Date.now();
  Object.keys(alerted).forEach((id) => { if (now - alerted[id] > NCA_ALERTED_MS) delete alerted[id]; });
  const cases = (Array.isArray(msg.cases) ? msg.cases : [])
    .filter((c) => c && typeof c.id === 'string' && !alerted[c.id.slice(0, 15)])
    .map((c) => ({
      id: c.id, number: String(c.number || '').slice(0, 20), subject: String(c.subject || '').slice(0, 120),
      // Только кейс Salesforce: ссылку уведомления собираем сами, а не берём любую из сообщения
      url: /^https:\/\/[a-z0-9-]+(\.sandbox)?\.lightning\.force\.com\/lightning\/r\/Case\/[A-Za-z0-9]{15,18}\/view$/i
        .test(String(c.url)) ? c.url : '',
    }));
  if (!cases.length) return 0;
  cases.forEach((c) => { alerted[c.id.slice(0, 15)] = now; });
  await chrome.storage.local.set({ [NCA_ALERTED_KEY]: alerted });
  const total = Math.max(cases.length, Math.min(Number(msg.total) || 0, cases.length + 100));

  if (opts.notify) {
    await notify(cases, total, String(msg.list || '').slice(0, 80), tab, msg.listUrl)
      .catch((e) => console.warn('[XT] notify', e));
  }
  if (opts.sound) await playChime().catch((e) => console.warn('[XT] chime', e));
  usageCount(NCA_SCRIPT, 'alert').catch(() => {});   // usage-stats.js
  return cases.length;
}

// ---------------- Проверка через Salesforce API ----------------
const NCA_ALARM = 'xt-new-case-alert';
const NCA_WATCH_KEY = 'xt:ncaWatch';     // { filter, label, listUrl, viewId } — последний открытый Case list view
const NCA_STATUS_KEY = 'xt:ncaStatus';   // { mode, at, label, size, error } — для настроек в popup
const NCA_LOGIN_WARNED_KEY = 'xt:ncaLoginWarned';
const NCA_LOGIN_WARN_MS = 6 * 60 * 60 * 1000;
const NCA_STALE_MS = 3 * 60 * 60 * 1000;     // как STALE_MS в content script
const NCA_FORGET_MS = 2 * 24 * 60 * 60 * 1000;
const LIST_VIEW_ID_RE = /^00B[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const LIST_URL_RE = /^https:\/\/[a-z0-9-]+(\.sandbox)?\.lightning\.force\.com\/lightning\/o\/Case\/list\b/i;

const ncaSetStatus = (status) => chrome.storage.local.set({ [NCA_STATUS_KEY]: { ...status, at: Date.now() } }).catch(() => {});

// Включён ли опрос: скрипт включён, доступ API выдан, список известен. Интервал — из настроек (1–5 мин)
async function ncaSchedule() {
  const [on, api, items, opts] = await Promise.all([
    scriptEnabled(NCA_SCRIPT),   // service-worker.js
    chrome.permissions.contains(SF_API_ACCESS).catch(() => false),   // usage-stats.js
    chrome.storage.local.get(NCA_WATCH_KEY),
    ncaOptions(),
  ]);
  if (!on || !api || !items[NCA_WATCH_KEY]) {
    await chrome.alarms.clear(NCA_ALARM);
    if (on && !api) await ncaSetStatus({ mode: 'page' });
    return;
  }
  const period = Math.min(5, Math.max(1, Math.round(Number(opts.intervalMin)) || 2));
  const alarm = await chrome.alarms.get(NCA_ALARM);
  if (!alarm || alarm.periodInMinutes !== period) {
    await chrome.alarms.create(NCA_ALARM, { periodInMinutes: period, delayInMinutes: 0.1 });
  }
}

// filterName из адреса — Id list view (00B…) или его developerName: тогда ищем Id среди list view кейсов
async function ncaViewId(session, filter) {
  if (LIST_VIEW_ID_RE.test(filter)) return filter;
  let path = '/sobjects/Case/listviews';
  while (path) {
    const data = await sfFetch(session, path);   // service-worker.js
    const found = (data.listviews || []).find((v) => v.developerName === filter);
    if (found) return found.id;
    path = data.nextRecordsUrl || null;
  }
  throw new Error(`List view "${filter}" not found: open a Case list view (not Recently Viewed)`);
}

// Строки list view: { id, number, subject, status, itar } по столбцам ответа (Id в ответе есть всегда, скрытым)
function ncaRows(data) {
  const itarCol = (data.columns || []).find((c) => /ITAR/i.test(c.label || ''));
  return (data.records || []).map((rec) => {
    const v = {};
    (rec.columns || []).forEach((c) => { v[c.fieldNameOrPath] = c.value; });
    return {
      id: v.Id,
      number: v.CaseNumber || '',
      subject: v.Subject || '',
      status: v.Status || '',
      itar: itarCol ? String(v[itarCol.fieldNameOrPath]) === 'true' : false,
    };
  }).filter((r) => r.id);
}

async function ncaLoginWarning(message) {
  const items = await chrome.storage.local.get(NCA_LOGIN_WARNED_KEY);
  if (Date.now() - (items[NCA_LOGIN_WARNED_KEY] || 0) < NCA_LOGIN_WARN_MS) return;
  await chrome.storage.local.set({ [NCA_LOGIN_WARNED_KEY]: Date.now() });
  if (!chrome.notifications) return;
  await chrome.notifications.create(`${NCA_NOTIF_PREFIX}login:${Date.now()}`, {
    type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), priority: 1,
    title: 'New case alert paused', message: 'Log in to Salesforce to keep getting new case alerts.',
    contextMessage: message.slice(0, 80),
  }).catch(() => {});
}

let ncaBusy = false;

async function ncaPoll() {
  if (ncaBusy) return;
  ncaBusy = true;
  try {
    const watch = (await chrome.storage.local.get(NCA_WATCH_KEY))[NCA_WATCH_KEY];
    if (!watch || !(await scriptEnabled(NCA_SCRIPT))) return;
    const prefs = (await chrome.storage.sync.get('xt:prefs'))['xt:prefs'] || {};
    if (prefs.paused) return;

    let session;
    let data;
    try {
      session = await sfSession(watch.listUrl);   // service-worker.js
      if (!watch.viewId) {
        watch.viewId = await ncaViewId(session, watch.filter);
        await chrome.storage.local.set({ [NCA_WATCH_KEY]: watch });
      }
      data = await sfFetch(session, `/sobjects/Case/listviews/${watch.viewId}/results?limit=2000`);
    } catch (e) {
      await ncaSetStatus({ mode: 'api', label: watch.label, error: e.message });
      if (/session expired|log in to Salesforce/i.test(e.message)) await ncaLoginWarning(e.message);
      return;
    }
    await chrome.storage.local.remove(NCA_LOGIN_WARNED_KEY);
    // Точное название списка — из ответа (заголовок вкладки бывает общим: «Cases | Salesforce»)
    if (data.label && data.label !== watch.label) {
      watch.label = String(data.label).slice(0, 80);
      await chrome.storage.local.set({ [NCA_WATCH_KEY]: watch });
    }

    const rows = ncaRows(data);
    const opts = await ncaOptions();
    const key = `xt:queueSeen:${watch.filter}`;
    const now = Date.now();
    const rec = (await chrome.storage.local.get(key))[key] || {};
    const first = !rec.apiAt || now - rec.apiAt > NCA_STALE_MS;
    const seen = { ...(rec.seen || {}) };
    const added = first ? [] : rows.filter((r) => !seen[r.id]);
    rows.forEach((r) => { seen[r.id] = now; });
    Object.keys(seen).forEach((id) => { if (now - seen[id] > NCA_FORGET_MS) delete seen[id]; });

    const wanted = added.filter((r) => (!opts.onlyNew || /\bnew\b/i.test(r.status))
      && !(opts.skipItar && r.itar && !prefs.itarUser));
    const origin = new URL(watch.listUrl).origin;
    const alerted = wanted.length ? await newCasesArrived({
      list: watch.label,
      listUrl: watch.listUrl,
      total: wanted.length,
      cases: wanted.slice(0, 20).map((r) => ({ ...r, url: `${origin}/lightning/r/Case/${r.id}/view` })),
    }, null) : 0;

    // Запись общая со страницей: прочитать заново — content script мог её обновить, пока шёл запрос
    const latest = (await chrome.storage.local.get(key))[key] || {};
    await chrome.storage.local.set({ [key]: {
      ...latest,
      at: latest.at || now,
      apiAt: now,
      seen: { ...(latest.seen || {}), ...seen },
      unseen: (latest.unseen || 0) + (alerted || 0),
    } });
    await ncaSetStatus({ mode: 'api', label: watch.label, size: rows.length, more: rows.length >= 2000 });
  } finally {
    ncaBusy = false;
  }
}

// Страница списка сообщает, какой list view открыт: его и отслеживаем через API
async function ncaWatch(msg, pageUrl) {
  if (!LIST_URL_RE.test(pageUrl)) return;
  const filter = String(msg.filter || '');
  if (!filter || filter === 'default' || /^__/.test(filter)) return;   // Recently Viewed и т.п. — не list view
  const items = await chrome.storage.local.get(NCA_WATCH_KEY);
  const old = items[NCA_WATCH_KEY];
  const label = String(msg.label || '').slice(0, 80);
  // Тот же список — ничего не менять (название после первой проверки берётся из ответа API)
  if (old && old.filter === filter) return;
  await chrome.storage.local.set({ [NCA_WATCH_KEY]: { filter, label, listUrl: pageUrl.split('#')[0], viewId: null } });
  await ncaSchedule();
  ncaPoll().catch((e) => console.warn('[XT] new case poll', e));
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === NCA_ALARM) ncaPoll().catch((e) => console.warn('[XT] new case poll', e));
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && (changes['xt:enabled'] || changes['xt:prefs'] || changes[`xt:options:${NCA_SCRIPT}`])) {
    ncaSchedule().catch(() => {});
  }
});
chrome.permissions.onAdded.addListener(() => { ncaSchedule().catch(() => {}); });
chrome.permissions.onRemoved.addListener(() => { ncaSchedule().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { ncaSchedule().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { ncaSchedule().catch(() => {}); });

// Проверка из настроек скрипта в popup: уведомление и звук как настоящие
async function testAlert() {
  const opts = await ncaOptions();
  const shown = opts.notify ? await notify([{ id: 'test', number: '00000000', subject: 'Test: this is how a new case looks', url: '' }],
    1, 'Test', null) : false;
  if (opts.sound) await playChime();
  return { notification: shown, sound: !!opts.sound, needsPermission: opts.notify && !chrome.notifications };
}

if (chrome.notifications) {
  chrome.notifications.onClicked.addListener(onNotificationClick);
}
// Разрешение выдали в popup — слушатель нужен сразу, без перезапуска
chrome.permissions.onAdded.addListener(() => {
  if (chrome.notifications && !chrome.notifications.onClicked.hasListener(onNotificationClick)) {
    chrome.notifications.onClicked.addListener(onNotificationClick);
  }
});

async function onNotificationClick(id) {
  if (!id.startsWith(NCA_NOTIF_PREFIX)) return;
  const key = `xt:notif:${id}`;
  const target = (await chrome.storage.session.get(key))[key] || {};
  chrome.notifications.clear(id).catch(() => {});
  chrome.storage.session.remove(key).catch(() => {});
  try {
    if (target.url) {
      const t = await chrome.tabs.create({ url: target.url, active: true, ...(target.windowId ? { windowId: target.windowId } : {}) });
      await chrome.windows.update(t.windowId, { focused: true });
      usageCount(NCA_SCRIPT, 'open').catch(() => {});
    } else if (target.tabId) {
      await chrome.tabs.update(target.tabId, { active: true });
      if (target.windowId) await chrome.windows.update(target.windowId, { focused: true });
      usageCount(NCA_SCRIPT, 'open').catch(() => {});
    }
  } catch (e) {
    console.warn('[XT] new case notification click', e);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'XT_NEW_CASES' && sender.tab) {
    newCasesArrived(msg, sender.tab).then(() => sendResponse({ ok: true, data: true }),
      (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg && msg.type === 'XT_NCA_WATCH' && sender.tab && sender.url) {
    ncaWatch(msg, sender.url).catch((e) => console.warn('[XT] new case watch', e));
    return false;
  }
  if (msg && msg.type === 'XT_NEW_CASES_TEST' && !sender.tab) {
    testAlert().then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});
