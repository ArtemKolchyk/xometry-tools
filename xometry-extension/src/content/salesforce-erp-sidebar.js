// Salesforce Case Queue: ERP sidebar
// Перенос userscripts/salesforce-erp-sidebar.user.js (v0.4). DOM-логика и summarize не менялись;
// GM_* заменены на XT.* из src/common, запуск обёрнут в start()/stop() для переключателя в popup.

(function () {
  'use strict';

  const SCRIPT_ID = 'sf-erp-sidebar';

  // ======================= НАСТРОЙКИ =======================
  const CACHE_TTL_MIN = 30;      // через сколько минут данные считаются устаревшими
  const MAX_CONCURRENT = 2;      // сколько запросов в ERP одновременно
  const RETRY_DELAYS_MS = [3000, 10000];   // повторы при временных сбоях (таймаут, сеть, 5xx, 429)
  const CARD_WIDTH = 260;        // ширина карточки, px
  const DETAILS_WIDTH = 480;     // ширина панели More; выступает влево от карточки поверх таблицы
  const { JOB_ID_RE, deepQueryAll, deepText, parentAcrossShadow, isVisible, escapeHtml } = XT.dom;
  const LIST_PATH = '/lightning/o/Case/list';
  const ITAR_HEADER_RE = /ITAR/i;   // колонка с галочкой (Primary ITAR Field)
  const SUBJECT_HEADER_RE = /^Subject$/i;
  // ==========================================================

  const CACHE_PREFIX = XT.registry.getScript(SCRIPT_ID).cachePrefix; // 'erpjob6:'
  const PARTNER_CACHE_PREFIX = XT.registry.getScript(SCRIPT_ID).partnerCachePrefix;
  const CUSTOMER_CACHE_PREFIX = XT.registry.getScript(SCRIPT_ID).customerCachePrefix;
  const EXTRA_TTL_MIN = 12 * 60;   // партнёр и клиент меняются медленно
  const COLORS = {
    std: { bg: '#e3f5e8', border: '#2e844a', text: '#194e31' },
    nonstd: { bg: '#fff6d6', border: '#dd9e00', text: '#5c4300' },
    neutral: { bg: '#f3f3f3', border: '#c9c9c9', text: '#444' },
    error: { bg: '#fdeceb', border: '#ba0517', text: '#8e030f' },
  };

  // ---------------- Утилиты DOM (общие — в src/common/sf-dom.js) ----------------
  function findScroller(el) {
    let cur = parentAcrossShadow(el);
    while (cur && cur !== document.body) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && cur.scrollHeight > cur.clientHeight) return cur;
      cur = parentAcrossShadow(cur);
    }
    return null;
  }

  // ---------------- Кеш ----------------
  // chrome.storage.local + копия в памяти: cacheGet остаётся синхронным
  const cache = XT.createCache(CACHE_PREFIX);

  function cacheGet(jobId) {
    return cache.get(jobId);
  }
  function cacheSet(jobId, summary) {
    cache.set(jobId, { time: Date.now(), summary });
  }
  function isFresh(entry) {
    return entry && Date.now() - entry.time < CACHE_TTL_MIN * 60 * 1000;
  }
  function clearCache() {
    histState.clear();
    return Promise.all([cache.clear(), partnerInfo.clear(), customerInfo.clear(), histCache.clear()]);
  }

  // ---------------- Доп. данные для панели More (партнёр, клиент) ----------------
  // Запрашиваются только при открытии панели, отдельно от очереди джобов.
  // fetcher(key) резолвится объектом с данными; он кладётся в кеш вместе с time.
  // Клиенты грузятся для всех карточек, когда список Customers не пуст, поэтому запросы идут по очереди.
  const EXTRA_MAX_CONCURRENT = 2;
  const extraQueue = [];
  let extraActive = 0;
  function pumpExtra() {
    while (extraActive < EXTRA_MAX_CONCURRENT && extraQueue.length) {
      const { fn, resolve, reject } = extraQueue.shift();
      extraActive++;
      fn().then(resolve, reject).finally(() => { extraActive--; pumpExtra(); });
    }
  }
  const limited = (fn) => new Promise((resolve, reject) => { extraQueue.push({ fn, resolve, reject }); pumpExtra(); });

  function lazyInfo(prefix, fetcher) {
    const store = XT.createCache(prefix);
    const state = new Map();   // key -> { status:'loading'|'error', message }
    return {
      ready: store.ready,
      load(key, force = false) {
        if (!key) return;
        const entry = store.get(key);
        if (!force && (state.has(key) || (entry && Date.now() - entry.time < EXTRA_TTL_MIN * 60 * 1000))) return;
        state.set(key, { status: 'loading' });
        limited(() => fetcher(key, { fresh: force }))
          .then((data) => { store.set(key, { time: Date.now(), ...data }); state.delete(key); })
          .catch((err) => state.set(key, { status: 'error', message: err.message }))
          .finally(renderAll);
      },
      // Данные из кеша, либо { error } / { loading: true }
      get(key) {
        const entry = store.get(key);
        if (entry) return entry;
        const st = state.get(key);
        return st && st.status === 'error' ? { error: st.message } : { loading: true };
      },
      forget(key) { state.delete(key); },
      clear() { state.clear(); return store.clear(); },
    };
  }

  // vendor (acceptedVendor) -> { completedJobs }
  const partnerInfo = lazyInfo(PARTNER_CACHE_PREFIX, (vendor, opts) => XT.erp.partnerStats(vendor, opts));

  // jobId -> { company, contact, email, cm }: те же два GraphQL-запроса, что у плашки кейса
  // (XT.erp.jobOrderInfo), поэтому кейс, открытый из очереди, получает данные из кеша background.
  const customerInfo = lazyInfo(CUSTOMER_CACHE_PREFIX, async (jobId, opts) => {
    const i = await XT.erp.jobOrderInfo(jobId, opts);
    if (!i.hasOrder) throw new Error(i.orderError || 'No order for this job');
    return { company: i.company, contact: i.contact, email: i.email, cm: i.cm };
  });

  // ---------------- Case timeline (админский скрипт sf-case-timeline) ----------------
  // Свой переключатель, но рисуется на карточках этого скрипта. Ключ строки таблицы = ID кейса.
  const TIMELINE_ID = 'sf-case-timeline';
  const TIMELINE_EXTRA_WIDTH = 50;   // карточка шире, чтобы поместилась метка времени
  const HIST_TTL_OPEN_MIN = 5;       // кейс ещё в работе: перечитываем чаще
  const HIST_TTL_DONE_MIN = 60;      // уже ушёл в Pending
  const HIST_BATCH = XT.caseHistory.BATCH;   // кейсов в одном запросе к Salesforce API
  // Норма на первый цикл: 7 мин на деталь + 3 мин на письмо, округление вверх до 10 мин
  const NORM_MIN_PER_PART = 7;
  const NORM_MIN_EMAIL = 3;
  const NORM_ROUND_MIN = 10;
  const OVER_NORM_COLOR = '#ba0517';
  const normMs = (parts) =>
    Math.ceil((Math.max(1, parts) * NORM_MIN_PER_PART + NORM_MIN_EMAIL) / NORM_ROUND_MIN) * NORM_ROUND_MIN * 60000;
  const histCache = XT.createCache(XT.registry.getScript(TIMELINE_ID).cachePrefix);
  const histState = new Map();       // caseId -> { status: 'loading'|'error', message }
  let timelineOn = false;
  let warnedKeys = false;

  const findCaseId = XT.caseHistory.rowCaseId;   // ключ строки, data-recordid или ссылка на запись

  function histFresh(entry) {
    return entry && Date.now() - entry.time < (entry.pending ? HIST_TTL_DONE_MIN : HIST_TTL_OPEN_MIN) * 60000;
  }

  function fetchHistory(ids) {
    for (let i = 0; i < ids.length; i += HIST_BATCH) {
      const batch = ids.slice(i, i + HIST_BATCH);
      batch.forEach((id) => histState.set(id, { status: 'loading' }));
      XT.caseHistory.fetch(batch)
        .then((byCase) => batch.forEach((id) => { histCache.set(id, { time: Date.now(), ...byCase[id] }); histState.delete(id); }))
        .catch((err) => batch.forEach((id) => histState.set(id, { status: 'error', message: err.message })))
        .finally(renderAll);
    }
  }

  // Все видимые кейсы с устаревшей историей — одним запросом
  function loadHistory() {
    if (!timelineOn) return;
    const shown = rows.filter(showsCard);
    if (!warnedKeys && shown.length && !shown.some((r) => r.caseId)) {
      console.warn('[Case timeline] no Case ID found in table rows. Row sample:', shown[0].tr.outerHTML.slice(0, 2000));
      warnedKeys = true;
    }
    const ids = [...new Set(shown.map((r) => r.caseId).filter(Boolean))]
      .filter((id) => !histState.has(id) && !histFresh(histCache.get(id)));
    if (ids.length) fetchHistory(ids);
  }

  function refreshHistory(ids) {
    if (!timelineOn) return;
    ids.forEach((id) => histState.delete(id));
    fetchHistory(ids.filter(XT.caseHistory.isCaseId));
  }

  // ---------------- Pending без ответа (настройка ERP sidebar: pendingWait) ----------------
  // Уголок карточки: оранжевый — кейс в Pending без ответа дольше warnHours, красный — дольше alertHours.
  // Отсчёт — от нашего последнего письма или последнего перехода в Pending (что позже), считает background
  // (SF_PENDING_WAIT). Данные в памяти, обновляются раз в WAIT_TTL_MS: ответ пришёл — статус сменится, уголок уйдёт.
  const WAIT_TTL_MS = 5 * 60000;
  const WAIT_ERROR_RETRY_MS = 60000;
  // Фиолетовый / красный: не сливаются ни с жёлтой (Non-std), ни с зелёной (Standard) карточкой
  const WAIT_COLORS = { warn: '#7f3fd9', alert: '#ea001e' };
  let waitOpts = { ...(XT.registry.getScript(SCRIPT_ID).options || {}) };
  let waitOn = waitOpts.pendingWait !== false;
  const waitData = new Map();    // caseId (15 символов) -> { time, status, since }
  const waitState = new Map();   // caseId (15) -> { status: 'loading' | 'error', message, time }
  const id15 = (id) => String(id || '').slice(0, 15);

  function loadWait() {
    if (!waitOn) return;
    const now = Date.now();
    const ids = [...new Set(rows.filter(showsCard).map((r) => r.caseId).filter(Boolean))].filter((id) => {
      const st = waitState.get(id15(id));
      if (st && (st.status === 'loading' || now - st.time < WAIT_ERROR_RETRY_MS)) return false;
      const d = waitData.get(id15(id));
      return !d || now - d.time > WAIT_TTL_MS;
    });
    for (let i = 0; i < ids.length; i += HIST_BATCH) {
      const batch = ids.slice(i, i + HIST_BATCH);
      batch.forEach((id) => waitState.set(id15(id), { status: 'loading', time: now }));
      XT.sendToBackground({ type: 'SF_PENDING_WAIT', caseIds: batch })
        .then((byCase) => batch.forEach((id) => {
          const d = byCase[id15(id)];
          waitData.set(id15(id), { time: Date.now(), status: d ? d.status : '', since: d ? d.since : null });
          waitState.delete(id15(id));
        }))
        .catch((err) => batch.forEach((id) =>
          waitState.set(id15(id), { status: 'error', message: err.message, time: Date.now() })))
        .finally(renderAll);
    }
  }

  // → { level: 'warn' | 'alert', text } | { error } | null (не Pending, ещё мало времени, нет данных)
  function waitInfo(caseId) {
    if (!waitOn || !caseId) return null;
    const st = waitState.get(id15(caseId));
    if (st && st.status === 'error') return { error: st.message };
    const d = waitData.get(id15(caseId));
    if (!d || !d.since) return null;
    const age = Date.now() - d.since;
    const warn = Number(waitOpts.warnHours) || 2;
    const alert = Math.max(warn, Number(waitOpts.alertHours) || 4);
    if (age < warn * 3600000) return null;
    const { formatDuration: dur, formatTime: at } = XT.caseHistory;
    return {
      level: age >= alert * 3600000 ? 'alert' : 'warn',
      text: `Pending without reply: ${dur(age)} (since ${at(d.since)} — our last email or change to Pending)`,
    };
  }

  // Метка на карточке: ⏱ 3m (ушёл в Pending), ⏳ 45m (ещё в работе)
  function timelineChip(caseId, partCount) {
    if (!timelineOn) return '';
    if (!caseId) return '<span style="margin-left:auto" title="Case timeline: no Case ID found in this row">⏱?</span>';
    const st = histState.get(caseId);
    const h = histCache.get(caseId);
    if (st && st.status === 'error') {
      return `<span style="margin-left:auto" title="Case timeline: ${escapeHtml(st.message)}\nShift+click: retry">⏱⚠</span>`;
    }
    if (!h) return '<span style="margin-left:auto;opacity:.6">⏱…</span>';
    if (!h.taken) return '<span style="margin-left:auto;opacity:.6" title="Not taken by anyone yet">⏱ —</span>';
    const { formatDuration: dur, formatTime: at } = XT.caseHistory;
    const takenLine = `Taken: ${at(h.taken.time)}${h.taken.owner ? ` · ${h.taken.owner}` : ''}`;
    const norm = normMs(partCount);
    const normLine = `Norm: ${dur(norm)} (${partCount} part${partCount === 1 ? '' : 's'} × ${NORM_MIN_PER_PART}m + ${NORM_MIN_EMAIL}m, rounded up)`;
    const spent = (h.pending ? h.pending.time : Date.now()) - h.taken.time;
    const over = spent > norm;
    const style = `margin-left:auto${over ? `;color:${OVER_NORM_COLOR};font-weight:700` : ''}`;
    if (h.pending) {
      const title = `${takenLine}\nPending: ${at(h.pending.time)} · ${h.pending.by}\nHandled in ${dur(spent)}\n${normLine}`;
      return `<span style="${style}" title="${escapeHtml(title)}">⏱ <b>${dur(spent)}</b></span>`;
    }
    const title = `${takenLine}\nNot in Pending yet: in work ${dur(spent)}\n${normLine}`;
    return `<span style="${style}" title="${escapeHtml(title)}">⏳ ${dur(spent)}</span>`;
  }

  // Блок в панели More
  function timelineDetails(caseId) {
    if (!timelineOn || !caseId) return '';
    const st = histState.get(caseId);
    const h = histCache.get(caseId);
    const { formatDuration: dur, formatTime: at } = XT.caseHistory;
    let body;
    if (st && st.status === 'error') body = `⚠ ${escapeHtml(st.message)}`;
    else if (!h) body = 'Loading…';
    else if (!h.taken) body = 'Not taken by anyone yet';
    else {
      const cell = (label, value) => `<div><span style="color:#706e6b">${label}</span> <b>${escapeHtml(value)}</b></div>`;
      body = cell('Taken', `${at(h.taken.time)}${h.taken.owner ? ` · ${h.taken.owner}` : ''}`)
        + (h.pending
          ? cell('Pending', `${at(h.pending.time)} · ${h.pending.by}`) + cell('Handled in', dur(h.pending.time - h.taken.time))
          : cell('In work', `${dur(Date.now() - h.taken.time)}, not in Pending yet`));
    }
    return `
      <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #e5e5e5;white-space:normal">
        <div style="color:#706e6b;width:100%">Case timeline</div>${body}
      </div>`;
  }

  // ---------------- Partners / Customers (списки пользователя, src/common/watchlist.js) ----------------
  let watch = { partners: [], customers: [] };

  // Совпадения карточки: [{ kind, entry }], партнёры первыми. Клиент подгружается, только если список не пуст.
  function watchMatches(summary, jobId) {
    const found = XT.watchlist.match(watch.partners, [summary.partner])
      .map((entry) => ({ kind: 'partners', entry }));
    if (watch.customers.length) {
      customerInfo.load(jobId);
      const cu = customerInfo.get(jobId);
      if (!cu.loading && !cu.error) {
        XT.watchlist.match(watch.customers, [cu.company, cu.contact, cu.email])
          .forEach((entry) => found.push({ kind: 'customers', entry }));
      }
    }
    return found;
  }

  const watchLine = ({ kind, entry }) =>
    `${XT.watchlist.KINDS[kind].one}: ${entry.text}${entry.note ? ` — ${entry.note}` : ''}`;

  // Треугольник с «!» цвета первой записи
  function watchSign(matches) {
    const color = XT.watchlist.colorValue(matches[0].entry.color);
    return `<span style="display:inline-flex;flex:none" title="${escapeHtml(matches.map(watchLine).join('\n'))}">`
      + `${XT.watchlist.signSvg(color)}</span>`;
  }

  // Блок вверху панели More
  function watchDetails(matches) {
    if (!matches.length) return '';
    return matches.map((m) => `
      <div style="margin-bottom:6px;padding:4px 8px;border-left:3px solid ${XT.watchlist.colorValue(m.entry.color)};background:#fafafa;white-space:normal">
        <span style="color:#706e6b">${XT.watchlist.KINDS[m.kind].one}:</span> <b>${escapeHtml(m.entry.text)}</b>
        ${m.entry.note ? `<div style="margin-top:2px">${escapeHtml(m.entry.note)}</div>` : ''}
      </div>`).join('') + '<div style="margin-bottom:8px;border-bottom:1px solid #e5e5e5"></div>';
  }

  // Текст значения: данные, «Loading…» или ошибка
  function infoText(info, value) {
    if (info.error) return `⚠ ${info.error}`;
    if (info.loading) return 'Loading…';
    return value == null || value === '' ? '—' : String(value);
  }

  // ---------------- Разбор ответа ERP ----------------
  // Из большого JSON оставляем только то, что показываем (это и кладём в кеш).
  // Основной формат: ответ /fulfillment/jobs/{jobId} с массивом lineItems.
  function summarize(data) {
    const lineItems = Array.isArray(data && data.lineItems) ? data.lineItems : [];

    // Одна запись на каждый line item: один и тот же part ID может стоять в нескольких
    // строках с разной инспекцией, поэтому по part ID не схлопываем
    const parts = lineItems.map((li) => {
      const partId = li.customerPartId || (li.partView && li.partView.partNameDisplay) || li.jobLineItemId || '?';
      const code = li.inspectionId || '';
      const values = (li.requirementsDisplay || li.requirements_display || [])
        .filter((r) => r.label === 'Inspection' && r.value)
        .map((r) => r.value);
      const inspection = values.length ? values.join(', ') : (code || 'Unknown');
      return {
        partId,
        inspection,
        isStd: values.length
          ? values.every((v) => /^standard inspection$/i.test(v))
          : code === 'std',
      };
    });

    return {
      partCount: parts.length,
      allStd: parts.length > 0 && parts.every((p) => p.isStd),
      jobStatus: (data && data.status) || '',
      partner: (data && data.partnerCompanyName) || '',
      partnerId: (data && data.partnerId) || '',
      vendor: (data && data.acceptedVendor) || '',
      parts,
      // Временный скрипт New STD templates: партнёр, процессы и шаблоны (salesforce-std-template.js)
      std: XT.stdTemplate ? XT.stdTemplate.parseJob(data) : null,
    };
  }

  // ---------------- Запросы в ERP (очередь) ----------------
  const queue = [];
  const inFlight = new Set();
  const retries = new Map();   // jobId -> сколько повторов уже сделано
  const freshIds = new Set();  // запрошены явно (Shift+click, Refresh all): мимо минутного кеша background
  let active = 0;

  // Не повторяем то, что само не пройдёт: нет входа в ERP, 404, перезагрузка расширения
  function isPermanent(err) {
    return /Not authorized|responded with 4(?!29)\d\d|not allowed|reload the page/i.test(err.message);
  }

  function onFetchError(jobId, err) {
    const n = retries.get(jobId) || 0;
    if (isPermanent(err) || n >= RETRY_DELAYS_MS.length) {
      retries.delete(jobId);
      state.set(jobId, { status: 'error', message: err.message });
      return;
    }
    retries.set(jobId, n + 1);
    console.warn(`[ERP sidebar] ${jobId}: ${err.message}, retry ${n + 1}`);
    setTimeout(() => { if (running) enqueue(jobId, true); }, RETRY_DELAYS_MS[n]);
  }

  function enqueue(jobId, force = false) {
    if (inFlight.has(jobId) || queue.includes(jobId)) return;
    // state есть, пока джоба в работе, ждёт повтора или упала: такие перезапрашиваем только явно
    if (!force && (isFresh(cacheGet(jobId)) || state.has(jobId))) return;
    if (force) freshIds.add(jobId);
    queue.push(jobId);
    pump();
  }

  function pump() {
    while (active < MAX_CONCURRENT && queue.length) {
      const jobId = queue.shift();
      active++;
      inFlight.add(jobId);
      state.set(jobId, { status: 'loading' });
      fetchJob(jobId, freshIds.delete(jobId))
        .then((summary) => { cacheSet(jobId, summary); state.delete(jobId); retries.delete(jobId); })
        .catch((err) => onFetchError(jobId, err))
        .finally(() => { active--; inFlight.delete(jobId); renderAll(); pump(); });
    }
  }

  // Запрос идёт через background (общий модуль src/common/erp-client.js)
  function fetchJob(jobId, fresh) {
    return XT.erp.getJson(XT.erp.jobApiUrl(jobId), { fresh }).then(summarize);
  }

  // ---------------- Чтение таблицы кейсов ----------------
  const state = new Map();     // jobId -> {status:'loading'|'error', message}
  let rows = [];               // [{key, tr, jobId, itar, table, scroller}]

  const { headerLabels, isCheckedCell } = XT.dom;

  function scanTables() {
    if (!location.pathname.startsWith(LIST_PATH)) { rows = []; return; }
    if (document.hidden) return;   // фоновая вкладка: таблицу перечитаем, когда её откроют (visibilitychange)

    const found = [];
    deepQueryAll('table').filter(isVisible).forEach((table) => {
      const labels = headerLabels(table);
      const subjectIdx = labels.findIndex((l) => SUBJECT_HEADER_RE.test(l.trim()));
      if (subjectIdx < 0) return;
      const itarIdx = labels.findIndex((l) => ITAR_HEADER_RE.test(l));
      const scroller = findScroller(table);

      table.querySelectorAll('tbody tr').forEach((tr) => {
        const cells = tr.querySelectorAll(':scope > th, :scope > td');
        const subjectCell = cells[subjectIdx];
        if (!subjectCell) return;
        const itarCell = itarIdx >= 0 ? cells[itarIdx] : null;

        const match = deepText(subjectCell).match(JOB_ID_RE);
        const key = tr.getAttribute('data-row-key-value') || deepText(subjectCell);
        found.push({
          key,
          caseId: timelineOn || waitOn ? findCaseId(tr, key) : null,
          tr,
          table,
          scroller,
          jobId: match ? match[0].toUpperCase() : null,
          itar: isCheckedCell(itarCell),
        });
      });
    });

    rows = found;
    rows.filter(showsCard).forEach((r) => enqueue(r.jobId));
    loadHistory();
    loadWait();
    renderAll();
  }

  // ITAR-кейсы (галочка Primary ITAR Field) — только если в Settings включён ITAR user
  let itarUser = false;
  function showsCard(row) {
    return row.jobId && (itarUser || !row.itar);
  }

  // ---------------- Карточки ----------------
  // Слой добавляется в страницу в start()
  const layer = document.createElement('div');
  Object.assign(layer.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: 50 });

  const FONT = '12px "Salesforce Sans", Arial, sans-serif';
  const cards = new Map();      // row key -> { card, main, toggle, details }
  const expanded = new Set();   // row keys с открытыми деталями

  function getCard(key) {
    let c = cards.get(key);
    if (c) return c;

    const card = document.createElement('div');
    Object.assign(card.style, {
      position: 'fixed', pointerEvents: 'auto', boxSizing: 'border-box',
      display: 'flex', alignItems: 'center', gap: '6px', padding: '0 4px 0 8px',
      borderLeft: '4px solid', borderRadius: '4px', font: FONT, whiteSpace: 'nowrap',
    });

    const main = document.createElement('div');
    Object.assign(main.style, {
      flex: '1', display: 'flex', gap: '8px', alignItems: 'center',
      overflow: 'hidden', cursor: 'pointer',
    });

    const toggle = document.createElement('button');
    toggle.type = 'button';
    Object.assign(toggle.style, {
      border: '1px solid currentColor', background: 'transparent', color: 'inherit',
      borderRadius: '3px', padding: '0 6px', height: '20px', cursor: 'pointer', font: FONT,
    });

    // Панель с подробностями: появляется под карточкой
    const details = document.createElement('div');
    Object.assign(details.style, {
      position: 'fixed', pointerEvents: 'auto', boxSizing: 'border-box', display: 'none',
      background: '#fff', color: '#181818', border: '1px solid #c9c9c9', borderRadius: '4px',
      boxShadow: '0 2px 8px rgba(0,0,0,.2)', padding: '8px 10px', font: FONT,
      maxHeight: '300px', overflowY: 'auto', zIndex: 1,
    });

    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      // Открыта может быть только одна панель
      const wasOpen = expanded.has(key);
      expanded.clear();
      if (!wasOpen) expanded.add(key);
      renderAll();
    });

    // Уголок Pending without reply — треугольник в левом верхнем углу карточки, сразу за цветной полосой
    const corner = document.createElement('div');
    Object.assign(corner.style, {
      position: 'absolute', top: '0', left: '0', width: '16px', height: '16px', display: 'none',
      clipPath: 'polygon(0 0, 100% 0, 0 100%)', cursor: 'help',
    });

    card.append(main, toggle, corner);
    layer.append(card, details);
    c = { card, main, toggle, details, corner };
    cards.set(key, c);
    return c;
  }

  // Содержимое раскрывающейся панели. Новые блоки информации добавлять сюда.
  function renderDetails(s, jobId, caseId, matches) {
    const rowsHtml = s.parts.map((p) => `
      <tr>
        <td style="padding:2px 12px 2px 0;font-weight:600">${escapeHtml(p.partId)}</td>
        <td style="padding:2px 0;color:${p.isStd ? COLORS.std.border : COLORS.nonstd.text}">${escapeHtml(p.inspection)}</td>
      </tr>`).join('');
    const label = (t) => `<div style="color:#706e6b">${t}</div>`;
    const partnerHtml = `
      <div style="flex:1;min-width:0">
        ${label('Partner')}
        <div style="font-weight:600">${s.partnerId
          ? `<a href="${XT.erp.partnerPageUrl(s.partnerId)}" target="_blank" rel="noopener">${escapeHtml(s.partner || s.partnerId)}</a>`
          : escapeHtml(s.partner || '—')}</div>
        <div style="margin-top:2px"><span style="color:#706e6b">Jobs completed:</span>
          <b>${escapeHtml(s.vendor ? infoText(partnerInfo.get(s.vendor), partnerInfo.get(s.vendor).completedJobs) : '—')}</b></div>
      </div>`;
    const cu = customerInfo.get(jobId);
    const customerHtml = `
      <div style="flex:1;min-width:0;padding-left:12px;border-left:1px solid #e5e5e5">
        ${label('Customer')}
        ${cu.loading || cu.error
          ? `<div>${escapeHtml(infoText(cu))}</div>`
          : `<div style="font-weight:600">${escapeHtml(infoText(cu, cu.company))}</div>
        <div style="margin-top:2px">${escapeHtml(infoText(cu, cu.contact))}</div>
        <div style="margin-top:2px;overflow-wrap:anywhere">${cu.email
          ? `<a href="mailto:${encodeURIComponent(cu.email)}">${escapeHtml(cu.email)}</a>` : '—'}</div>
        <div style="margin-top:2px"><span style="color:#706e6b">CM:</span> <b>${escapeHtml(infoText(cu, cu.cm))}</b></div>`}
      </div>`;
    return watchDetails(matches) + timelineDetails(caseId) + `
      <div style="display:flex;gap:12px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #e5e5e5;white-space:normal">
        ${partnerHtml}${customerHtml}
      </div>` + `
      <table style="border-collapse:collapse;width:100%">
        <thead><tr>
          <th style="text-align:left;padding:0 12px 4px 0;color:#706e6b;font-weight:400">Part ID</th>
          <th style="text-align:left;padding:0 0 4px;color:#706e6b;font-weight:400">Inspection</th>
        </tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;
  }

  // Клик в любом месте экрана закрывает панель. Ловим на capture: Salesforce может
  // гасить всплытие у своих элементов. Клики по кнопке More/Less и внутри панели не трогаем.
  function onDocClick(e) {
    if (!expanded.size) return;
    const path = e.composedPath();
    for (const c of cards.values()) {
      if (path.includes(c.toggle) || path.includes(c.details)) return;
    }
    expanded.clear();
    renderAll();
  }

  function setHtml(el, html) {
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }

  function renderCard(row) {
    const c = getCard(row.key);
    const { card, main, toggle, details, corner } = c;
    const entry = cacheGet(row.jobId);
    const st = state.get(row.jobId);
    let color = COLORS.neutral;
    let html;
    let shortHtml = null;   // та же карточка короче — если полная не помещается (узкий экран)
    let title = '';
    let summary = null;

    if (st && st.status === 'error') {
      color = COLORS.error;
      html = `⚠ ${row.jobId}: ${escapeHtml(st.message)}`;
      title = `${st.message}\nShift+click: retry`;
    } else if (entry) {
      summary = entry.summary;
      color = summary.allStd ? COLORS.std : COLORS.nonstd;
      const n = summary.partCount;
      if (XT.stdTemplate && !('std' in summary) && XT.stdTemplate.isOn() && !(st && st.status)) {
        enqueue(row.jobId, true);   // кеш до появления скрипта — без данных о шаблоне: перечитываем джобу один раз
      }
      const body = (short) => {
        let h = short
          ? `<b>${summary.allStd ? 'Std' : 'Non-std'}</b><span title="${n} part ID${n === 1 ? '' : 's'}">${n} ID${n === 1 ? '' : 's'}</span>`
          : `<b>${summary.allStd ? 'Standard' : 'Non-std'}</b><span>${n} part ID${n === 1 ? '' : 's'}</span>`;
        if (XT.stdTemplate) h += XT.stdTemplate.badgeHtml(summary.std, short);
        if (st && st.status === 'loading') h += '<span style="opacity:.6">↻</span>';
        return h + timelineChip(row.caseId, summary.partCount);
      };
      html = body(false);
      shortHtml = body(true);
      const ageMin = Math.round((Date.now() - entry.time) / 60000);
      title = [summary.partner, summary.jobStatus && `Job status: ${summary.jobStatus}`]
        .filter(Boolean).join('\n')
        + `\n\nERP data: ${ageMin} min ago\nClick: open in ERP · Shift+click: refresh`;
    } else {
      html = 'Loading from ERP…';
      title = row.jobId;
    }
    const matches = summary ? watchMatches(summary, row.jobId) : [];
    let prefix = matches.length ? watchSign(matches) : '';
    if (row.itar) prefix = '<b style="padding:0 4px;border:1px solid currentColor;border-radius:3px">ITAR</b>' + prefix;
    html = prefix + html;
    if (shortHtml) shortHtml = prefix + shortHtml;

    Object.assign(card.style, { background: color.bg, borderLeftColor: color.border, color: color.text });

    // Pending without reply: уголок и строка в подсказке
    const wait = waitInfo(row.caseId);
    if (wait && wait.level) {
      // Полоса слева и треугольник одного цвета — «флажок» (Std / Non-std видно по фону карточки)
      Object.assign(corner.style, { display: '', background: WAIT_COLORS[wait.level] });
      card.style.borderLeftColor = WAIT_COLORS[wait.level];
      card.style.paddingLeft = '13px';   // текст карточки не под треугольником
      corner.title = wait.text;
      title = `${wait.text}\n\n${title}`;
    } else {
      corner.style.display = 'none';
      card.style.paddingLeft = '8px';
      if (wait && wait.error) title = `Pending without reply: ${wait.error}\n\n${title}`;
    }
    main.title = title;

    // Не помещается полная — короткая и чуть меньше промежутки. Замер — только у видимой карточки
    // и только когда сменились содержимое, ширина или отступ слева (ширину отслеживает positionCards).
    const fitKey = `${html}|${card.style.width}|${card.style.paddingLeft}`;
    c.fitPending = false;
    if (!shortHtml) { c.fitKey = ''; c.short = false; } else if (c.fitKey === fitKey) {
      // уже замерено
    } else if (card.style.display === 'none' || !main.clientWidth) {
      c.fitPending = true;   // замерим, когда positionCards покажет карточку
    } else {
      main.style.gap = '8px';
      setHtml(main, html);
      c.short = main.scrollWidth > main.clientWidth + 1;
      c.fitKey = fitKey;
    }
    main.style.gap = c.short ? '5px' : '8px';
    setHtml(main, c.short ? shortHtml : html);
    main.onclick = (e) => {
      if (e.shiftKey) {
        state.delete(row.jobId);
        enqueue(row.jobId, true);
        // Упавшие запросы по партнёру и клиенту тоже повторятся при следующем открытии More
        if (summary && summary.vendor) partnerInfo.forget(summary.vendor);
        customerInfo.forget(row.jobId);
        if (row.caseId) refreshHistory([row.caseId]);
        renderAll();
      }
      else XT.openTab(XT.erp.jobPageUrl(row.jobId)).catch((err) => console.warn('[ERP sidebar]', err.message));
    };

    const isOpen = expanded.has(row.key) && summary;
    toggle.style.display = summary ? '' : 'none';
    toggle.textContent = isOpen ? '▴ Less' : '▾ More';
    details.dataset.open = isOpen ? '1' : '';
    if (isOpen) {
      partnerInfo.load(summary.vendor);
      customerInfo.load(row.jobId);
      setHtml(details, renderDetails(summary, row.jobId, row.caseId, matches));
    }
  }

  function renderAll() {
    const keep = new Set();
    rows.forEach((row) => {
      if (!showsCard(row)) return;
      keep.add(row.key);
      renderCard(row);
    });
    for (const [key, c] of cards) {
      if (!keep.has(key)) { c.card.remove(); c.details.remove(); cards.delete(key); expanded.delete(key); }
    }
  }

  // Позиции карточек обновляем каждый кадр, чтобы они ехали вместе с прокруткой
  function positionCards() {
    rows.forEach((row) => {
      const c = cards.get(row.key);
      if (!c) return;
      const { card, details } = c;
      const hide = () => { card.style.display = 'none'; details.style.display = 'none'; };
      if (!row.tr.isConnected) { hide(); return; }

      const r = row.tr.getBoundingClientRect();
      const tableRect = row.table.getBoundingClientRect();
      const thead = row.table.querySelector('thead');
      const clipTop = Math.max(row.scroller ? row.scroller.getBoundingClientRect().top : 0,
        thead ? thead.getBoundingClientRect().bottom : 0);
      const clipBottom = Math.min(row.scroller ? row.scroller.getBoundingClientRect().bottom : innerHeight, innerHeight);

      let left = tableRect.right + 8;
      if (row.scroller) {
        const sr = row.scroller.getBoundingClientRect();
        if (sr.right < innerWidth - 120) left = Math.max(left, sr.right + 8);
      }
      const width = Math.min(CARD_WIDTH + (timelineOn ? TIMELINE_EXTRA_WIDTH : 0), innerWidth - left - 12);

      if (!r.height || r.top < clipTop - 2 || r.bottom > clipBottom + 2 || width < 120) {
        hide();
        return;
      }
      Object.assign(card.style, {
        display: 'flex', top: `${r.top + 2}px`, left: `${left}px`,
        width: `${width}px`, height: `${r.height - 4}px`,
      });
      // Карточку только что показали или сменилась ширина (окно сузили) — перепроверить, помещается ли текст
      if (c.fitPending || c.fitWidth !== width) {
        c.fitWidth = width;
        renderCard(row);
      }
      if (details.dataset.open) {
        Object.assign(details.style, {
          // Правый край панели совпадает с правым краем карточки
          display: 'block', top: `${r.bottom - 1}px`, width: `${Math.max(width, DETAILS_WIDTH)}px`,
          left: `${Math.max(8, left + width - Math.max(width, DETAILS_WIDTH))}px`,
        });
      } else {
        details.style.display = 'none';
      }
    });
    layer.style.display = location.pathname.startsWith(LIST_PATH) ? '' : 'none';
    rafId = requestAnimationFrame(positionCards);
  }

  // ---------------- Команды из popup (бывшее меню Tampermonkey) ----------------
  XT.onAction(SCRIPT_ID, (action) => {
    if (!running) return;
    if (action === 'refresh-all') {
      rows.filter(showsCard).forEach((r) => { state.delete(r.jobId); enqueue(r.jobId, true); });
      refreshHistory([...new Set(rows.filter(showsCard).map((r) => r.caseId).filter(Boolean))]);
    }
    if (action === 'clear-cache') clearCache().then(scanTables);
  });

  // ---------------- Запуск / остановка (переключатель в popup) ----------------
  let running = false;
  let scanTimer = null;
  let rafId = 0;

  function start() {
    if (running) return;
    running = true;
    document.body.appendChild(layer);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('visibilitychange', scanTables);
    scanTimer = setInterval(scanTables, 1500);
    scanTables();
    rafId = requestAnimationFrame(positionCards);
  }

  function stop() {
    if (!running) return;
    running = false;
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('visibilitychange', scanTables);
    clearInterval(scanTimer);
    cancelAnimationFrame(rafId);
    queue.length = 0;
    rows = [];
    renderAll();   // rows пуст → все карточки удаляются
    layer.remove();
  }

  XT.prefs.watch((prefs) => {
    if (prefs.itarUser === itarUser) return;
    itarUser = prefs.itarUser;
    if (running) scanTables();   // включили — запросит ITAR-кейсы, выключили — renderAll уберёт их карточки
  });

  // Ждём загрузки кеша, чтобы первый рендер не запросил заново всё, что уже есть
  Promise.all([cache.ready, partnerInfo.ready, customerInfo.ready, histCache.ready]).then(() => {
    // Case timeline: при включении сбрасываем старые ошибки (например, доступ к API уже выдан)
    XT.settings.watch(TIMELINE_ID, (on) => {
      timelineOn = on;
      histState.clear();
      if (running) scanTables();
    });
    // Pending без ответа: включили — сбрасываем старые ошибки (доступ к API могли выдать)
    XT.options.watch(SCRIPT_ID, (o) => {
      const on = o.pendingWait !== false;
      waitOpts = o;
      if (on !== waitOn) { waitOn = on; waitState.clear(); }
      if (running) scanTables();
    });
    XT.watchlist.watch((lists) => {
      watch = lists;
      if (running) renderAll();
    });
    // New STD templates: загрузился список партнёров или скрипт включили / выключили
    if (XT.stdTemplate) XT.stdTemplate.subscribe(() => { if (running) renderAll(); });
    XT.settings.watch(SCRIPT_ID, (on) => (on ? start() : stop()));
  });
})();
