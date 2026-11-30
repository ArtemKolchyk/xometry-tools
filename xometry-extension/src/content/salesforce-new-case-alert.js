// New case alert: в списке кейсов Salesforce появился кейс, которого раньше не было, — уведомление.
// Это проверка по странице. При доступе Salesforce API основную работу делает background
// (src/background/new-case-alert.js): весь list view через API, без перезагрузки; сюда он узнаёт, какой список
// открыт (XT_NCA_WATCH), а счётчик для заголовка кладёт в ту же запись xt:queueSeen:<список>.
// Список сам не обновляется: новые кейсы появляются после перезагрузки (Auto refresh) или Refresh списка.
// Номера кейсов списка запоминаются в chrome.storage.local (xt:queueSeen:<список>), поэтому сравнение
// переживает перезагрузку страницы. Первый взгляд на список (или после долгого перерыва, STALE_MS) — только
// запоминаем, без уведомлений: иначе пришло бы по уведомлению на каждый кейс очереди.
// Уведомление Windows и звук — background (XT_NEW_CASES: там же защита от повторов, если список открыт в двух
// вкладках); заголовок вкладки «(2) New cases» — здесь, пока вкладку не открыли.
// В отличие от Queue summary работает и в фоновой вкладке: очередь обычно открыта именно там.
(function () {
  'use strict';

  const SCRIPT_ID = 'sf-new-case-alert';
  const LIST_PATH = '/lightning/o/Case/list';
  const KEY_PREFIX = 'xt:queueSeen:';
  const SCAN_MS = 3000;
  const STALE_MS = 3 * 60 * 60 * 1000;    // список не видели дольше — запомнить заново, без уведомлений
  const FORGET_MS = 2 * 24 * 60 * 60 * 1000;   // кейс вернулся в очередь позже — снова «новый»
  const SEEN_AFTER_MS = 3000;   // вкладку открыли и смотрят столько — счётчик в заголовке сбрасывается
  const { deepQueryAll, deepText, isVisible, headerLabels, isCheckedCell, rowCells } = XT.dom;

  const SUBJECT_HEADER_RE = /^Subject$/i;
  const NUMBER_HEADER_RE = /^Case Number$/i;
  const STATUS_HEADER_RE = /^Status$/i;
  const ITAR_HEADER_RE = /ITAR/i;
  const NEW_STATUS_RE = /\bnew\b/i;
  const TITLE_PREFIX_RE = /^\(\d+\) New cases? — /;

  let opts = { ...XT.registry.getScript(SCRIPT_ID).options };
  let itarUser = false;

  const HIDDEN_SEL = '.slds-assistive-text, .assistiveText, button, [role="button"]';
  function cellText(cell) {
    if (!cell) return '';
    const copy = cell.cloneNode(true);
    copy.querySelectorAll(HIDDEN_SEL).forEach((el) => el.remove());
    const text = copy.textContent.replace(/\s+/g, ' ').trim();
    return text || deepText(cell).replace(/\s+/g, ' ').trim();
  }

  // Таблица кейсов видимого списка (в консоли SF соседние вкладки остаются в DOM скрытыми)
  function findTable() {
    return deepQueryAll('table').filter(isVisible)
      .find((table) => headerLabels(table).some((l) => SUBJECT_HEADER_RE.test(l.trim()))) || null;
  }

  // Список: путь + filterName (у каждого list view свой набор запомненных кейсов)
  function listKey() {
    const filter = new URLSearchParams(location.search).get('filterName') || 'default';
    return `${KEY_PREFIX}${filter}`;
  }

  // Название списка для уведомления: заголовок страницы Salesforce («VQC Queue | Cases | Salesforce»)
  const listName = () => document.title.replace(TITLE_PREFIX_RE, '').split('|')[0].trim();

  function readRows(table) {
    const labels = headerLabels(table).map((l) => l.trim());
    const idx = (re) => labels.findIndex((l) => re.test(l));
    const numberIdx = idx(NUMBER_HEADER_RE);
    const subjectIdx = idx(SUBJECT_HEADER_RE);
    const statusIdx = idx(STATUS_HEADER_RE);
    const itarIdx = labels.findIndex((l) => ITAR_HEADER_RE.test(l));
    const rows = [];
    table.querySelectorAll('tbody tr').forEach((tr) => {
      const cells = rowCells(tr);
      if (!cells.length) return;
      const id = XT.caseHistory.rowCaseId(tr, tr.getAttribute('data-row-key-value'));
      if (!id) return;
      rows.push({
        id,
        number: numberIdx >= 0 ? cellText(cells[numberIdx]) : '',
        subject: subjectIdx >= 0 ? cellText(cells[subjectIdx]).slice(0, 120) : '',
        isNew: statusIdx >= 0 ? NEW_STATUS_RE.test(cellText(cells[statusIdx])) : null,   // null — нет столбца
        itar: itarIdx >= 0 && isCheckedCell(cells[itarIdx]),
      });
    });
    return rows;
  }

  const wanted = (r) => (!opts.onlyNew || r.isNew !== false) && !(opts.skipItar && r.itar && !itarUser);

  // ---------------- Сравнение со списком прошлого раза ----------------
  let lastSignature = '';
  let pendingSignature = '';   // таблица должна два скана подряд быть одинаковой: Salesforce дорисовывает строки
  let lastIds = [];            // строки прошлой проверки на этой странице

  // Прокрутили список вниз — Salesforce догрузил старые строки в конец: это не новые кейсы
  const appendedByScroll = (ids) => lastIds.length > 0 && ids.length > lastIds.length
    && lastIds.every((id, i) => ids[i] === id);

  async function process(rows) {
    const key = listKey();
    const now = Date.now();
    const rec = (await chrome.storage.local.get(key))[key];
    const ids = rows.map((r) => r.id);
    const fresh = !rec || now - (rec.at || 0) > STALE_MS;
    // Запомненное не сбрасываем и при «первом взгляде»: его же дополняет проверка через API (background)
    const seen = { ...((rec && rec.seen) || {}) };
    const added = fresh || appendedByScroll(ids) ? [] : rows.filter((r) => !seen[r.id]);
    lastIds = ids;
    rows.forEach((r) => { seen[r.id] = now; });
    Object.keys(seen).forEach((id) => { if (now - seen[id] > FORGET_MS) delete seen[id]; });

    const alert = added.filter(wanted);
    const unseen = (fresh ? 0 : rec.unseen || 0) + alert.length;
    // Остальные поля (apiAt) — от background: не терять
    await chrome.storage.local.set({ [key]: { ...(rec || {}), at: now, seen, unseen } });
    if (alert.length) {
      const base = `${location.origin}/lightning/r/Case/`;
      XT.sendToBackground({
        type: 'XT_NEW_CASES',
        list: listName(),
        cases: alert.slice(0, 20).map((r) => ({ id: r.id, number: r.number, subject: r.subject, url: `${base}${r.id}/view` })),
        total: alert.length,
      }).catch(() => {});
    }
    unseenCount = unseen;
    paintTitle();
  }

  // Какой list view открыт — background проверяет его через Salesforce API (если доступ выдан)
  let watchedKey = '';
  function reportList() {
    const key = listKey();
    const label = listName();
    if (`${key}|${label}` === watchedKey) return;
    watchedKey = `${key}|${label}`;
    XT.sendToBackground({ type: 'XT_NCA_WATCH', filter: key.slice(KEY_PREFIX.length), label }).catch(() => {});
  }

  function scan() {
    if (!location.pathname.startsWith(LIST_PATH)) { unseenCount = 0; paintTitle(); return; }
    const table = findTable();
    if (!table) return;
    reportList();
    const rows = readRows(table);
    if (!rows.length) return;
    const signature = `${listKey()}|${rows.map((r) => r.id).join(',')}`;
    if (signature === lastSignature) { markSeen(); return; }
    if (signature !== pendingSignature) { pendingSignature = signature; return; }
    lastSignature = signature;
    process(rows).catch((e) => console.warn('[XT] new case alert', e));
  }

  // ---------------- Заголовок вкладки ----------------
  let unseenCount = 0;
  let visibleSince = 0;

  function paintTitle() {
    const clean = document.title.replace(TITLE_PREFIX_RE, '');
    const want = opts.title && unseenCount > 0
      ? `(${unseenCount}) New case${unseenCount > 1 ? 's' : ''} — ${clean}` : clean;
    if (document.title !== want) document.title = want;
  }

  // Вкладку открыли и на неё смотрят — счётчик сбросить (и в storage: после перезагрузки не вернётся)
  function markSeen() {
    if (document.hidden || !document.hasFocus()) { visibleSince = 0; paintTitle(); return; }
    if (!visibleSince) visibleSince = Date.now();
    if (unseenCount && Date.now() - visibleSince >= SEEN_AFTER_MS) {
      unseenCount = 0;
      const key = listKey();
      chrome.storage.local.get(key).then((items) => {
        if (items[key]) chrome.storage.local.set({ [key]: { ...items[key], unseen: 0 } });
      }).catch(() => {});
    }
    paintTitle();
  }

  // ---------------- Запуск ----------------
  let timer = null;

  function start() {
    if (timer) return;
    lastSignature = '';
    pendingSignature = '';
    lastIds = [];
    watchedKey = '';
    scan();
    timer = setInterval(scan, SCAN_MS);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    unseenCount = 0;
    paintTitle();
  }

  // Новые кейсы нашла проверка через API — счётчик в заголовке этой вкладки
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !timer || !location.pathname.startsWith(LIST_PATH)) return;
    const change = changes[listKey()];
    if (!change || !change.newValue) return;
    unseenCount = change.newValue.unseen || 0;
    paintTitle();
  });

  XT.prefs.watch((p) => { itarUser = !!p.itarUser; });
  XT.options.watch(SCRIPT_ID, (o) => { opts = o; paintTitle(); });
  XT.settings.watch(SCRIPT_ID, (on) => (on ? start() : stop()));
})();
