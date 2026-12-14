// ВРЕМЕННЫЙ скрипт New STD templates: метка шаблона отчёта на карточках SF cases sidebar
// и строка «STD tmpl» на плашке кейса (salesforce-case-info-panel.js).
// Только для джоб со Standard Inspection (как зелёная карточка Standard в sidebar):
//   - партнёр в списке VQC_partner_list (по partner_id; список отдаёт background, src/background/std-partners.js)
//     обязан использовать шаблон Xometry; остальным — по желанию;
//   - 3D printing и sheet metal шаблон не требуют, даже если он есть;
//   - шаблон — Excel-файл в Required inspection reports джобы (создаётся, когда партнёр принимает джобу).
// Данные джобы — REST fulfillment/admin/jobs (тот же ответ, что у sidebar и Ships to; background склеивает повторы).
// Подключается раньше sidebar и плашки; они вызывают XT.stdTemplate, если он есть.
(function () {
  'use strict';
  const XT = globalThis.XT;
  const SCRIPT_ID = 'sf-std-template';
  const JOB_TTL_MS = 5 * 60 * 1000;
  const ERROR_RETRY_MS = 60 * 1000;
  const PARTNERS_TTL_MS = 10 * 60 * 1000;   // в background — свой кеш на час
  const NO_TEMPLATE_PROCESS_RE = /sheet|print|additive|3d|fdm|sla|sls|mjf|dmls|polyjet/i;
  const TEMPLATE_RE = /\.xls[xmb]?$/i;   // как шаблон в QCC Part info bar: Excel из файлов Xometry
  const COLORS = { ok: '#2e844a', bad: '#ba0517', muted: '#706e6b' };
  const NO_PERMISSION_RE = /Google Sheets access is not granted/;   // текст ошибки из src/background/std-partners.js
  const { escapeHtml } = XT.dom;

  let on = false;
  const listeners = new Set();
  const changed = () => listeners.forEach((fn) => { try { fn(); } catch (e) { console.warn('[STD templates]', e); } });

  // ---------------- Разбор джобы ----------------
  // Только нужное (sidebar кладёт это в свой кеш): { isStd, partnerId, partnerName, processes, templates }
  function parseJob(j) {
    const items = Array.isArray(j && j.lineItems) ? j.lineItems : [];
    const uniq = (a) => [...new Set(a.filter(Boolean))];
    // Standard — как в sidebar: подпись Inspection «Standard Inspection», без подписи — код std
    const isStdItem = (li) => {
      const values = (li.requirementsDisplay || li.requirements_display || [])
        .filter((r) => r.label === 'Inspection' && r.value).map((r) => r.value);
      return values.length ? values.every((v) => /^standard inspection$/i.test(v)) : li.inspectionId === 'std';
    };
    return {
      isStd: items.length > 0 && items.every(isStdItem),
      partnerId: String((j && j.partnerId) || '').trim().toUpperCase(),
      partnerName: (j && j.partnerCompanyName) || '',
      processes: uniq(items.map((li) => {
        const m = li.fulfillmentRequirements && li.fulfillmentRequirements.manufacturing;
        return m && m.process && m.process.id;
      })),
      templates: uniq(items.flatMap((li) => (li._files && li._files.requiredInspectionReports) || [])
        .map((f) => f && f.name)).filter((n) => TEMPLATE_RE.test(n)),
    };
  }

  // ---------------- Список партнёров ----------------
  let partners = null;        // Set partner_id
  let partnersError = null;
  let partnersTime = 0;       // когда последний раз пробовали
  let partnersLoading = false;
  function loadPartners(force) {
    if (!on || partnersLoading) return;
    if (!force && Date.now() - partnersTime < (partnersError && !partners ? ERROR_RETRY_MS : PARTNERS_TTL_MS)) return;
    partnersLoading = true;
    partnersTime = Date.now();
    XT.sendToBackground({ type: 'STD_PARTNERS', fresh: !!force })
      .then((d) => { partners = new Set(d.ids); partnersError = d.error || null; })
      .catch((e) => { partnersError = e.message; })
      .finally(() => { partnersLoading = false; changed(); });
  }

  // ---------------- Вердикт ----------------
  // info — результат parseJob. null — скрипт выключен или джоба не Standard.
  // { level: 'ok' | 'bad' | 'optional' | 'exempt' | 'wait' | 'error', badge, text, tip, color }
  function evaluate(info) {
    if (!on || !info || !info.isStd) return null;
    loadPartners();
    const files = info.templates.length
      ? `Template in ERP:\n${info.templates.join('\n')}` : 'No template (Excel file) in Required inspection reports';
    const procText = info.processes.join(', ') || 'unknown';
    if (info.processes.length && info.processes.every((p) => NO_TEMPLATE_PROCESS_RE.test(p))) {
      return { level: 'exempt', badge: 'Tmpl n/a', color: COLORS.muted, text: 'Not needed', extra: `process ${procText}`,
        tip: `STD template not needed: 3D printing and sheet metal jobs don't use it, even if it is provided (${procText}).` };
    }
    if (!partners && partnersError && NO_PERMISSION_RE.test(partnersError)) {
      return { level: 'grant', badge: 'Tmpl 🔑', color: COLORS.bad, text: '🔑 Allow Google Sheets access', extra: 'click',
        tip: 'STD template: the partner list (VQC_partner_list) is read with your Google login.\n'
          + 'Click to allow Google Sheets access (once).' };
    }
    if (!partners) {
      return partnersError
        ? { level: 'error', badge: 'Tmpl ⚠', color: COLORS.bad, text: '⚠ Partner list not loaded', extra: '',
          tip: `STD template: partner list not loaded: ${partnersError}` }
        : { level: 'wait', badge: '', color: COLORS.muted, text: 'Loading…', extra: '', tip: 'Loading the partner list' };
    }
    const stale = partnersError ? `\n\n⚠ Partner list may be outdated: ${partnersError}` : '';
    const who = `${info.partnerName || 'Partner'} (${info.partnerId || 'no ID'})`;
    if (!partners.has(info.partnerId)) {
      return { level: 'optional', badge: 'Tmpl opt', color: COLORS.muted, text: 'Not required',
        extra: info.templates.length ? 'partner not on the list · template in ERP (optional)' : 'partner not on the list',
        tip: `STD template optional: ${who} is not on VQC_partner_list.\n${files}${stale}` };
    }
    if (info.templates.length) {
      return { level: 'ok', badge: 'Tmpl ✓', color: COLORS.ok, text: 'Required', extra: 'template in ERP',
        tip: `STD template required: ${who} is on VQC_partner_list and the template is in ERP.\n${files}${stale}` };
    }
    return { level: 'bad', badge: 'Tmpl ✗', color: COLORS.bad, text: 'Required',
      extra: 'no template in ERP yet — don\'t ask the partner to use it',
      tip: `STD template required: ${who} is on VQC_partner_list, but the job has no template yet.\n`
        + `Templates are created when the partner accepts the job. Check ERP before emailing the partner.${stale}` };
  }

  // Метка на карточке sidebar: '' — нечего показывать.
  // short — карточка узкая (маленький экран): «T✓» вместо «Tmpl ✓», полный смысл — в подсказке
  function badgeHtml(info, short) {
    const v = evaluate(info);
    if (!v || !v.badge) return '';
    // «Tmpl opt» → «T opt», «Tmpl ✓» → «T✓»
    const text = short ? v.badge.replace(/^Tmpl (?=[a-z])/i, 'T ').replace(/^Tmpl\s*/, 'T') : v.badge;
    return `<span ${v.level === 'grant' ? 'data-xt-std-grant="1" ' : ''}title="${escapeHtml(v.tip)}" `
      + `style="flex:none;padding:0 ${short ? 3 : 4}px;border:1px solid ${v.color};border-radius:3px;`
      + `color:${v.color};font-weight:700;background:#fff;white-space:nowrap">${escapeHtml(text)}</span>`;
  }

  // Клик по «🔑» (на карточке или плашке) — окно с кнопкой разрешения. Ловим раньше карточки,
  // иначе клик открыл бы джобу в ERP.
  document.addEventListener('click', (e) => {
    const hit = e.composedPath().some((n) => n && n.dataset && n.dataset.xtStdGrant);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    XT.sendToBackground({ type: 'OPEN_SHEETS_GRANT' }).catch((err) => console.warn('[STD templates]', err.message));
  }, true);

  // Доступ выдали — сразу перечитываем список
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'XT_SHEETS_ACCESS_GRANTED') loadPartners(true);
  });

  // ---------------- Плашка кейса: своя загрузка джобы ----------------
  const jobs = new Map();   // jobId -> { time, loading, error, info }
  function loadJob(jobId, force) {
    const prev = jobs.get(jobId);
    if (prev && prev.loading) return;
    if (!force && prev && Date.now() - prev.time < (prev.error ? ERROR_RETRY_MS : JOB_TTL_MS)) return;
    const entry = { time: Date.now(), loading: true, error: null, info: prev && prev.info };
    jobs.set(jobId, entry);
    XT.erp.getJson(XT.erp.jobApiUrl(jobId), { fresh: !!force })
      .then((j) => { entry.info = parseJob(j || {}); })
      .catch((e) => { entry.error = e.message; })
      .finally(() => { entry.loading = false; entry.time = Date.now(); changed(); });
  }

  const LABEL = 'color:#706e6b;flex:none;width:62px';
  const ROW = 'display:flex;gap:6px;align-items:baseline;min-width:0';
  function rowHtml(jobId) {
    if (!on || !jobId) return '';
    loadJob(jobId);
    const e = jobs.get(jobId);
    const v = e && e.info ? evaluate(e.info) : null;
    if (!v) return '';
    const grant = v.level === 'grant' ? ' data-xt-std-grant="1"' : '';
    return `<div style="${ROW}${grant ? ';cursor:pointer' : ''}"${grant} title="${escapeHtml(v.tip)}"><span style="${LABEL}">STD tmpl</span>`
      + `<span style="white-space:normal;word-break:break-word;min-width:0">`   // на узком экране — перенос, а не «…»
      + `<b style="color:${v.color}">${escapeHtml(v.text)}</b>`
      + `${v.extra ? `<span style="color:${COLORS.muted}"> · ${escapeHtml(v.extra)}</span>` : ''}</span></div>`;
  }

  // Кнопка ↻ плашки
  function refresh(jobId) {
    if (!on) return;
    if (jobId) loadJob(jobId, true);
    loadPartners(true);
  }

  XT.stdTemplate = {
    parseJob, evaluate, badgeHtml, rowHtml, refresh,
    isOn: () => on,
    subscribe: (fn) => { listeners.add(fn); },
  };

  XT.settings.watch(SCRIPT_ID, (enabled) => { on = enabled; changed(); });
})();
