// QC Center: плашка в тёмной шапке страницы инспекции — номер детали (с кнопкой «копировать») и документы
// Xometry для партнёра из ERP: ballooned drawing и шаблон отчёта (Formal Inspection).
// Номер детали и Order ID — из текста страницы («PP-382727 / 4B3ECAB», «Order ID 48C88-15099»).
// Файлы — из ответа ERP api.xometry.com/v2/orders/<Order ID>: списки standard_plus_files, в каждом объекты
// { original_filename, upload_time, origin, url, type }; имена файлов детали начинаются с «<номер детали>_».
// Плашка стоит поверх шапки (position: fixed) в промежутке между заголовком и меню Dashboard / Parts / …:
// разметку шапки не трогаем, а промежуток пересчитываем по положению этих элементов.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const SCRIPT_ID = 'qcc-part-info';
  const TAG = '[QCC part info]';
  const ORDER_URL = (orderId) => `https://api.xometry.com/v2/orders/${encodeURIComponent(orderId)}`;
  const REFRESH_MS = 10 * 60000;   // ссылки на файлы — подписанные, со временем истекают: перечитываем заказ
  const TICK_MS = 1000;

  const PART_RE = /\bPP-\d+\s*\/\s*([0-9A-Z]{6,8})\b/i;
  // Order ID бывает разной длины и с буквами в конце: 48C88-15099, F48DD-1508D, 13ADBF-15000
  const ORDER_RE = /Order ID\s*[:\n\s]\s*([0-9A-Z]{3,10}-[0-9A-Z]{3,10})\b/i;
  const ORDER_ONLY_RE = /^[0-9A-Z]{3,10}-[0-9A-Z]{3,10}$/i;
  // id детали заказа в адресе страницы: /parts/<24 hex> — по нему деталь ищется в ответе ERP и строится ссылка в ERP
  const HASH_RE = /\/parts\/([0-9a-f]{24})/i;
  const ERP_PART_URL = (order, hash) => `https://erp.xometry.com/part/${encodeURIComponent(order)}/${hash}`;
  const IS_EXCEL = /\.xls[xmb]?$/i;
  const KINDS = [
    { id: 'drawing', label: 'Ballooned drawing', icon: '📐', re: /balloon/i },
    // Шаблон: Formal Inspection / PPAP report, иначе любой Excel из файлов Xometry для детали
    // (только Excel: PDF с «report» в имени шаблоном не считаем)
    { id: 'template', label: 'Report template', icon: '📄', re: /formal_inspection|ppap|report/i,
      only: (f) => IS_EXCEL.test(f.name), fallback: (f) => IS_EXCEL.test(f.name) },
  ];

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  // ---------------- Номер детали и заказа со страницы ----------------
  // innerText всей страницы — недёшево: читаем при смене адреса и не чаще раза в IDS_MS
  const IDS_MS = 5000;
  let idsCache = { href: '', time: 0, part: null, order: null };
  function pageIds() {
    const c = idsCache;
    if (c.href === location.href && Date.now() - c.time < IDS_MS && c.part && c.order) return c;
    const text = document.body ? document.body.innerText : '';
    const part = (PART_RE.exec(text) || [])[1] || null;
    // Order ID сразу за подписью; если подписи и значения свёрстаны колонками — ссылка вида 48C88-15099
    let order = (ORDER_RE.exec(text) || [])[1] || null;
    if (!order) {
      const link = [...document.querySelectorAll('a')].find((a) => ORDER_ONLY_RE.test(norm(a.textContent)));
      order = link ? norm(link.textContent) : null;
    }
    idsCache = {
      href: location.href, time: Date.now(),
      part: part && part.toUpperCase(), order: order && order.toUpperCase(),
      hash: ((HASH_RE.exec(location.pathname) || [])[1] || '').toLowerCase() || null,
    };
    return idsCache;
  }

  // В консоль — почему плашки нет (один раз на каждую новую причину)
  let lastWhy = '';
  function why(text) {
    if (text === lastWhy) return;
    lastWhy = text;
    if (text) console.info(TAG, text);
  }

  // ---------------- Файлы детали из ответа ERP ----------------
  // Время в имени файла: «…_20261111_092738Z.pdf» (UTC) — если в записи нет upload_time
  const NAME_TIME_RE = /_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})Z?(?=[._])/i;
  function nameTime(name) {
    const m = NAME_TIME_RE.exec(name);
    return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
  }
  // upload_time ERP приходит без зоны («2026-11-11T09:27:40.370000») — это UTC, как и время в имени файла
  function uploadTime(v) {
    if (!v) return 0;
    const s = String(v);
    return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(/(\.\d{3})\d+/, '$1')}Z`) || 0;
  }

  // Все объекты-файлы в ответе: { name, url, time, type, origin, list } (list — название списка: standard_plus_files…)
  function collectFiles(data) {
    const out = [];
    const seen = new Set();
    const walk = (node, key) => {
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) { node.forEach((x) => walk(x, key)); return; }
      if (typeof node.original_filename === 'string' && typeof node.url === 'string') {
        out.push({
          name: node.original_filename,
          url: node.url,
          time: uploadTime(node.upload_time) || nameTime(node.original_filename),
          type: String(node.type || ''),
          origin: String(node.origin || ''),
          list: key,
        });
      }
      Object.entries(node).forEach(([k, v]) => walk(v, k));
    };
    walk(data, '');
    return out;
  }

  // Ревизия детали (в ERP — Revision Number): поле revision / revision_number / revision_num у самой детали
  const REVISION_KEY_RE = /^revision(_?num(ber)?)?$/i;
  function findRevision(node) {
    let found = null;
    (function walk(o, depth) {
      if (found != null || !isObj(o) || depth > 2) return;
      Object.entries(o).forEach(([k, v]) => {
        if (found == null && REVISION_KEY_RE.test(k) && (typeof v === 'number' || (typeof v === 'string' && v.trim()))) {
          found = String(v).trim();
        }
      });
      Object.entries(o).forEach(([k, v]) => { if (k !== 'production') walk(v, depth + 1); });
    })(node, 0);
    return found;
  }

  const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);

  // Объект детали в заказе: у него есть production и поле, равное id детали из адреса (как в старом
  // Tampermonkey-скрипте). Не нашли — null
  function findPart(data, hash) {
    if (!hash) return null;
    const candidates = [];
    const seen = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object' || seen.has(o)) return;
      seen.add(o);
      if (isObj(o) && isObj(o.production)) candidates.push(o);
      Object.values(o).forEach(walk);
    })(data);
    const same = (v) => typeof v === 'string' && v.toLowerCase() === hash;
    return candidates.find((o) => Object.values(o).some((v) => same(v) || (isObj(v) && (same(v.$oid) || same(v.id)))))
      || null;
  }

  // Что известно о детали из заказа ERP:
  //   files: { drawing, template } — последняя версия каждого (по времени загрузки); у файла versions —
  //          все версии, новые первыми;
  //   partner: последний файл, загруженный партнёром ({ name, time }) | null;
  //   revision: ревизия детали | null.
  // Источник: production детали (все её списки файлов); деталь по id не нашлась — файлы всего заказа с именем
  // «<номер детали>_…» (тогда партнёрские файлы и ревизию не определить).
  // Файлы Xometry для партнёра — список standard_plus_files (в ERP — строка «Formal Inspection with Dimensional
  // Report»; origin "qcc" или "na_erp"). Имена бывают любые: «4B3ECAB_BT-72284_Ballooned_….pdf»,
  // «Y400400_Rev-B_BALLOONED_MULTIPAGE_….pdf». По имени не судим: партнёр загружает в photos копии тех же файлов
  // («Y400924_Rev-F_PPAP-REPORT-4B01C92.xlsm» — уже заполненный отчёт).
  // Служебные документы ERP (cofc_template, traveller) — ни Xometry-для-партнёра, ни партнёрские.
  // Остальное (photos и др.) — от партнёра.
  const XOMETRY_LIST_RE = /^standard_plus_files$/i;
  const XOMETRY_ORIGIN_RE = /^(qcc|na_erp)$/i;
  const SYSTEM_LIST_RE = /^(cofc_template|traveller)$/i;
  function partInfo(data, part, hash) {
    const node = findPart(data, hash);
    const all = collectFiles(node ? node.production : data).filter((f) => /^https:\/\//.test(f.url));
    const xometry = (f) => XOMETRY_LIST_RE.test(f.list) || XOMETRY_ORIGIN_RE.test(f.origin);
    // Деталь по id не нашлась: файлы всего заказа — берём только с номером детали в имени (где угодно в имени:
    // «…PPAP-REPORT-4B08F47_…»), иначе попали бы файлы соседних деталей
    const ours = node ? all.filter(xometry) : all.filter((f) => f.name.toUpperCase().includes(part));
    const newest = (a, b) => b.time - a.time;

    const files = {};
    KINDS.forEach((k) => {
      let list = ours.filter((f) => k.re.test(f.name) && (!k.only || k.only(f)));
      if (!list.length && k.fallback) list = ours.filter(k.fallback);
      list.sort(newest);
      files[k.id] = list.length ? { ...list[0], versions: list } : null;
    });

    const theirs = node ? all.filter((f) => !xometry(f) && !SYSTEM_LIST_RE.test(f.list)).sort(newest) : [];
    // Для проверки разбора: какие файлы нашлись и чьими посчитаны
    console.info(TAG, `part ${part}: ${node ? 'found by id' : 'not found by id, files by name'}`,
      all.map((f) => ({ name: f.name, list: f.list, origin: f.origin, xometry: !node || xometry(f),
        uploaded: f.time ? new Date(f.time).toISOString() : '' })));
    return {
      files,
      partner: theirs.length && theirs[0].time ? { name: theirs[0].name, time: theirs[0].time } : null,
      revision: node ? findRevision(node) : null,
    };
  }

  // Для проверки разбора на сохранённом ответе ERP (testing/): без DOM и без запросов
  XT.qccPartInfo = { partInfo, findPart, collectFiles };

  // ---------------- Плашка ----------------
  const bar = document.createElement('div');
  bar.dataset.xtQccPartInfo = '1';
  Object.assign(bar.style, {
    // Шапка QC Center сама лежит на высоком слое: ниже неё плашку не видно (в старом скрипте — 99999)
    position: 'fixed', zIndex: '2147483000', display: 'none', alignItems: 'center', gap: '14px',
    boxSizing: 'border-box', padding: '0 14px', overflow: 'hidden', whiteSpace: 'nowrap',
    border: '1px solid #2f5b85', borderRadius: '6px', background: '#163a5c',
    color: '#fff', font: '13px/1.2 -apple-system, "Segoe UI", Arial, sans-serif',
  });
  const LINK = 'color:#fff;text-decoration:none;border-bottom:1px dotted rgba(255,255,255,.6)';
  const SEP = '<span style="width:1px;align-self:stretch;margin:8px 0;background:rgba(255,255,255,.25)"></span>';
  const MUTED = 'color:rgba(255,255,255,.65)';
  const WARN = 'color:#ffc069';

  // partner — последний файл партнёра { name, time } | null; revision — ревизия детали | null
  let state = {
    part: null, order: null, hash: null, files: null, partner: null, revision: null, error: '', loading: false, time: 0,
  };
  let renderedKey = '';

  // Браузер покажет сам: PDF и картинки. Excel и прочее — только скачать
  const VIEWABLE = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
  const extOf = (f) => (/\.(\w+)$/.exec(f.name) || [])[1] || f.type || '';
  const mimeOf = (f) => VIEWABLE[String(extOf(f)).toLowerCase()] || null;
  const ICON_BTN = 'padding:1px 6px;border:1px solid rgba(255,255,255,.35);border-radius:4px;background:transparent;'
    + 'color:#fff;font:12px Arial,sans-serif;cursor:pointer';

  const fmtTime = (t) => (t ? new Date(t).toLocaleString([], { hour12: false }) : 'unknown time');

  function fileHtml(kind, f) {
    if (state.loading && !state.files) return `<span style="${MUTED}">${kind.icon} ${kind.label}…</span>`;
    if (!f) return `<span style="${WARN}" title="No ${kind.label.toLowerCase()} for this part in ERP">⚠ No ${kind.label.toLowerCase()}</span>`;
    const title = esc(`${f.name}\nUploaded ${fmtTime(f.time)}`);
    // Название — открыть в новой вкладке (если браузер умеет показать), ⬇ — скачать сразу
    const name = mimeOf(f)
      ? `<a href="#" data-a="open" data-k="${kind.id}" style="${LINK}" title="Open in a new tab\n${title}">`
        + `${kind.icon} ${kind.label} ↗</a>`
      : `<span title="${title}">${kind.icon} ${kind.label}</span>`;

    // Несколько версий: vN/N (показана последняя), при наведении — все с датами
    const n = f.versions.length;
    const versions = n > 1
      ? `<span style="padding:0 5px;border-radius:8px;background:rgba(255,255,255,.18);font-size:11px;cursor:help" `
        + `title="${esc(`${n} versions in ERP, newest first:\n` + f.versions
          .map((v, i) => `${i ? '   ' : '▶ '}${fmtTime(v.time)} — ${v.name}${i ? '' : ' (shown)'}`).join('\n'))}">v${n}/${n}</span>`
      : '';

    // Загружен после последнего файла партнёра — партнёр мог работать со старой версией
    const p = state.partner;
    const late = p && f.time && f.time > p.time
      ? `<span style="${WARN};cursor:help" title="${esc(`This version was uploaded ${fmtTime(f.time)}, after the `
        + `partner's last document (${fmtTime(p.time)}, ${p.name}).\nThe partner may have used an older version.`)}">⚠</span>`
      : '';

    return `<span style="display:inline-flex;align-items:center;gap:6px">${name}${versions}${late}`
      + `<button type="button" data-a="download" data-k="${kind.id}" style="${ICON_BTN}" `
      + `title="Download ${esc(f.name)}">⬇</button></span>`;
  }

  // Файл целиком (ссылка подписанная, без cookies). Хранилище может не пустить запрос со страницы (CORS) —
  // тогда вызывающий откатывается на обычный переход по ссылке
  async function fetchBlob(f) {
    const r = await fetch(f.url, { credentials: 'omit' });
    if (!r.ok) throw new Error(`File request failed: ${r.status}`);
    return r.blob();
  }

  // Открыть: вкладку открываем сразу (по клику, иначе её заблокирует браузер), файл подставляем, когда загрузится.
  // Своим типом (application/pdf), чтобы браузер показал файл, а не скачал его
  async function openFile(f) {
    const w = window.open('about:blank', '_blank');
    if (w) w.document.title = f.name;
    try {
      const blob = await fetchBlob(f);
      const url = URL.createObjectURL(new Blob([blob], { type: mimeOf(f) || blob.type }));
      if (w) w.location.href = url; else window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60000);
    } catch (e) {
      console.warn(TAG, 'open: falling back to the file link', e);
      if (w) w.location.href = f.url; else window.open(f.url, '_blank', 'noopener');
    }
  }

  // Скачать сразу, без новой вкладки, с исходным именем файла
  async function downloadFile(f) {
    const a = document.createElement('a');
    a.download = f.name;
    try {
      const url = URL.createObjectURL(await fetchBlob(f));
      a.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      // Ссылка хранилища и так отдаёт файл на скачивание: переход по ней страницу не меняет
      console.warn(TAG, 'download: falling back to the file link', e);
      a.href = f.url;
    }
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
  }

  function render() {
    const s = state;
    let docs;
    if (s.error) {
      const login = /not authorized|401|403/i.test(s.error)
        ? ` <a href="https://www.xometry.com/erp" target="_blank" rel="noopener" style="${LINK}">Log in</a>` : '';
      docs = `<span style="${WARN}" title="${esc(s.error)}">⚠ ERP files: ${esc(s.error.slice(0, 60))}</span>${login}`;
    } else {
      docs = KINDS.map((k) => fileHtml(k, s.files && s.files[k.id])).join(SEP);
    }
    // Страница детали в ERP (там все файлы и Upload / Download)
    if (s.hash) {
      docs += SEP + `<a href="${esc(ERP_PART_URL(s.order, s.hash))}" target="_blank" rel="noopener" `
        + `style="${LINK}" title="Open this part in ERP">ERP ↗</a>`;
    }
    const html = `<span style="${MUTED}">Part</span>`
      + `<b style="font-size:14px;letter-spacing:.3px;margin-left:-8px">${esc(s.part)}</b>`
      + `<button type="button" data-a="copy" title="Copy part number" style="margin-left:-8px;padding:2px 6px;`
      + 'border:1px solid rgba(255,255,255,.35);border-radius:4px;background:transparent;color:#fff;'
      + 'font:12px Arial,sans-serif;cursor:pointer">⧉</button>'
      // Ревизия детали (Revision Number в ERP)
      + (s.revision != null ? `<span style="${MUTED};margin-left:-6px" title="Part revision (Revision Number in ERP)">`
        + `Rev <b style="color:#fff">${esc(s.revision)}</b></span>` : '')
      + SEP + docs;
    // Перерисовываем, только если что-то поменялось (иначе пропадал бы hover и фокус)
    if (html === renderedKey) return;
    renderedKey = html;
    bar.innerHTML = html;
  }

  bar.addEventListener('click', (event) => {
    const act = event.target.closest('[data-a="open"], [data-a="download"]');
    if (act) {
      event.preventDefault();
      const f = state.files && state.files[act.dataset.k];
      if (!f) return;
      XT.usage.track('qcc-part-info', act.dataset.a);
      if (act.dataset.a === 'open') openFile(f);
      else {
        act.textContent = '…';
        downloadFile(f).finally(() => { setTimeout(() => { act.textContent = '⬇'; }, 600); });
      }
      return;
    }
    const b = event.target.closest('[data-a="copy"]');
    if (!b || !state.part) return;
    XT.usage.track('qcc-part-info', 'copy');
    navigator.clipboard.writeText(state.part).then(() => {
      b.textContent = '✓';
      setTimeout(() => { b.textContent = '⧉'; }, 1200);
    }, (e) => console.warn(TAG, 'copy failed', e));
  });

  // ---------------- Место в шапке ----------------
  // Промежуток между заголовком «Quality Control Center» и первым пунктом меню справа
  // Элементы шапки ищем один раз, пока они на странице
  let navEl = null;
  let titleEl = null;
  const findTop = (selector, test) => [...document.querySelectorAll(selector)]
    .find((e) => test(e) && e.getBoundingClientRect().top < 60);

  function headerGap() {
    if (!navEl || !navEl.isConnected) {
      navEl = findTop('a, button, span, li, div',
        (e) => e.children.length <= 1 && norm(e.textContent) === 'Dashboard');
    }
    const nav = navEl;
    if (!nav || !nav.getClientRects().length) return null;
    const navRect = nav.getBoundingClientRect();
    if (!titleEl || !titleEl.isConnected) {
      titleEl = findTop('a, span, div, h1, h2',
        (e) => e.children.length <= 1 && /^Quality Control Center$/i.test(norm(e.textContent)));
    }
    const title = titleEl;
    const left = title ? title.getBoundingClientRect().right + 24 : 260;
    const right = navRect.left - 24;
    // Высота шапки: по ближайшему предку пункта меню, который начинается у верха окна
    let header = nav;
    while (header.parentElement && header.getBoundingClientRect().top > 2) header = header.parentElement;
    const h = header.getBoundingClientRect();
    return { left, right, top: h.top, height: h.height || 48 };
  }

  function place() {
    let gap = headerGap();
    if (!gap) {
      // Меню в шапке не нашли — запасное место: середина верхней полосы окна
      why('header menu "Dashboard" not found: bar placed at the top center');
      gap = { left: window.innerWidth * 0.3, right: window.innerWidth * 0.7, top: 0, height: 48 };
    }
    if (gap.right - gap.left < 200) { why('not enough room in the header'); bar.style.display = 'none'; return; }
    const height = Math.min(34, gap.height - 10);
    Object.assign(bar.style, {
      display: 'flex',
      left: `${gap.left}px`,
      maxWidth: `${gap.right - gap.left}px`,
      top: `${gap.top + (gap.height - height) / 2}px`,
      height: `${height}px`,
    });
    // По центру промежутка, если плашка уже него
    const w = bar.offsetWidth;
    const free = gap.right - gap.left - w;
    if (free > 0) bar.style.left = `${gap.left + free / 2}px`;
  }

  // ---------------- Загрузка ----------------
  let loadToken = 0;

  async function load(fresh) {
    const { part, order, hash } = state;
    const token = ++loadToken;
    state.loading = true;
    render();
    try {
      const data = await XT.erp.getJson(ORDER_URL(order), { fresh });
      if (token !== loadToken) return;
      const info = partInfo(data, part, hash);
      state.files = info.files;
      state.partner = info.partner;
      state.revision = info.revision;
      state.error = '';
    } catch (e) {
      if (token !== loadToken) return;
      console.warn(TAG, e);
      state.error = e.message || String(e);
    }
    state.loading = false;
    state.time = Date.now();
    render();
  }

  function tick() {
    if (document.hidden) return;
    const { part, order, hash } = pageIds();
    if (!part || !order) {
      why(`waiting for the page: part number ${part || 'not found'}, Order ID ${order || 'not found'}`);
      bar.style.display = 'none';
      return;
    }
    why('');
    if (part !== state.part || order !== state.order || hash !== state.hash) {
      state = { part, order, hash, files: null, partner: null, revision: null, error: '', loading: false, time: 0 };
      renderedKey = '';
      load(false);
    } else if (!state.loading && Date.now() - state.time > REFRESH_MS) {
      load(true);
    }
    render();
    if (!bar.isConnected) document.body.append(bar);
    place();
  }

  let timer = null;
  function start() {
    if (timer) return;
    console.info(TAG, 'started');
    tick();
    timer = setInterval(tick, TICK_MS);
    window.addEventListener('resize', place);
    document.addEventListener('visibilitychange', tick);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    window.removeEventListener('resize', place);
    document.removeEventListener('visibilitychange', tick);
    bar.remove();
  }

  XT.settings.watch(SCRIPT_ID, (on) => (on ? start() : stop()));
})();
