// Take case: кнопка «Take case» под кнопкой Change Case Owner на странице кейса — назначает кейс на себя.
// По клику background (SF_TAKE_CASE_STATE) проверяет владельца через Salesforce API:
//   очередь — сразу назначаем на себя; уже мой — говорим об этом;
//   другой сотрудник — спрашиваем: «Assign to me» или «Cancel».
// Назначение (SF_TAKE_CASE) ещё раз сверяет владельца: если кейс за это время взял кто-то другой — снова спрашиваем.
// Pending (и по настройке Solved / Closed): правило Salesforce не даёт сменить владельца. По настройке скрипта
// (lockedMode) — спросить / сразу / только объяснить: статус → временный (New) → владелец → статус обратно.
// После назначения запись на странице обновляется без перезагрузки (force:refreshView через src/page/sf-refresh-view.js),
// как после ручной смены владельца. Не вышло — сообщение с кнопкой Reload. Настройка reloadAfter — полная
// перезагрузка (кроме случая с открытым редактором письма: не потерять черновик).
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const SCRIPT_ID = 'sf-take-case';
  const CASE_PATH_RE = /^\/lightning\/r\/Case\/([A-Za-z0-9]{15,18})\/view\/?$/;
  const { deepQueryAll, deepText, isVisible, parentAcrossShadow, escapeHtml } = XT.dom;
  const CHANGE_OWNER_RE = /(^|\s)Change (Case )?Owner($|\s)/i;

  // Ячейка (li) кнопки Change Case Owner, готовая к абсолютному позиционированию детей под ней
  function changeOwnerCell() {
    const labelOf = (e) => [deepText(e), e.getAttribute('aria-label'), e.getAttribute('title')]
      .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    const actions = deepQueryAll('lightning-button, button, a, [role="button"]').filter(isVisible);
    const action = actions.find((e) => e.tagName.toLowerCase() === 'lightning-button' && CHANGE_OWNER_RE.test(labelOf(e)))
      || actions.find((e) => CHANGE_OWNER_RE.test(labelOf(e)));
    if (!action) return null;
    let cell = action;
    for (let depth = 0; cell && depth < 8; depth++, cell = parentAcrossShadow(cell)) {
      if (cell.tagName === 'LI') break;
    }
    cell = cell || action;
    if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
    return cell;
  }

  // ---------------- Кнопка и окошко подтверждения ----------------
  // По ширине кнопки Change Owner над ней
  const wrap = document.createElement('div');
  wrap.dataset.xtTakeCase = '1';
  Object.assign(wrap.style, {
    position: 'absolute', top: '100%', left: '0', right: '0', marginTop: '8px', zIndex: '10',
    font: '13px Arial, sans-serif', color: '#181818',
  });

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Take case';
  button.title = 'Assign this case to me';
  Object.assign(button.style, {
    display: 'block', width: '100%',
    boxSizing: 'border-box', height: '32px', padding: '0 12px', border: '1px solid #2e844a', borderRadius: '4px',
    background: '#2e844a', color: '#fff', font: '600 13px Arial, sans-serif', whiteSpace: 'nowrap', cursor: 'pointer',
  });
  button.addEventListener('mouseenter', () => { if (!button.disabled) button.style.background = '#22683e'; });
  button.addEventListener('mouseleave', () => { button.style.background = '#2e844a'; });

  const pop = document.createElement('div');
  Object.assign(pop.style, {
    display: 'none', position: 'absolute', top: '100%', left: '0', marginTop: '6px', width: '260px',
    padding: '8px 10px', border: '1px solid #c9c9c9', borderRadius: '6px', background: '#fff',
    boxShadow: '0 4px 14px rgba(0,0,0,.18)', lineHeight: '1.4', whiteSpace: 'normal',
  });
  wrap.append(button, pop);

  const BTN = 'height:26px;padding:0 10px;border-radius:4px;font:600 12px Arial,sans-serif;cursor:pointer';
  let busy = false;
  let expectedOwnerId = null;   // владелец, про которого спросили
  let hideTimer = null;

  function showPop(html, { autoHide = 0 } = {}) {
    clearTimeout(hideTimer);
    pop.innerHTML = html;
    pop.style.display = 'block';
    if (autoHide) hideTimer = setTimeout(hidePop, autoHide);
  }

  function hidePop() {
    clearTimeout(hideTimer);
    pop.style.display = 'none';
    pop.innerHTML = '';
    expectedOwnerId = null;
  }

  function setBusy(on) {
    busy = on;
    button.disabled = on;
    button.style.opacity = on ? '.7' : '1';
    button.style.cursor = on ? 'default' : 'pointer';
  }

  const caseId = () => (CASE_PATH_RE.exec(location.pathname) || [])[1] || null;

  // Нет доступа Salesforce API: сразу открыть окно выдачи; когда доступ выдадут (XT_SF_ACCESS_GRANTED) —
  // взять кейс без второго клика, если пользователь всё ещё на этом кейсе
  const NO_ACCESS_RE = /No Salesforce API access/i;
  let retryCaseId = null;

  function askAccess(err) {
    const noSession = /log in to Salesforce again/i.test(err.message || '');
    if (!noSession) XT.sendToBackground({ type: 'OPEN_SF_GRANT' }).catch(() => {});
    retryCaseId = noSession ? null : caseId();
    showPop(noSession
      ? `<span style="color:#8e030f">⚠ ${escapeHtml(err.message)}</span>`
      : '<div><b>Take case needs Salesforce API access</b> (once).</div>'
        + `<div style="${NOTE}">In the window that opened, press <b>Allow</b> — the case is taken right after. `
        + '<a data-a="grant" style="color:#0176d3;cursor:pointer">Open the window again</a></div>');
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'XT_SF_ACCESS_GRANTED' && retryCaseId) {
      const again = retryCaseId === caseId();
      retryCaseId = null;
      if (again && running) onClick();
      else hidePop();
    }
    return false;
  });

  const error = (err) => (NO_ACCESS_RE.test(err.message || '') ? askAccess(err)
    : showPop(`<span style="color:#8e030f">⚠ ${escapeHtml(err.message || err)}</span>`));

  let expectedViaStatus = false;
  const GO = `${BTN};border:1px solid #2e844a;background:#2e844a;color:#fff`;
  const CANCEL = `<button type="button" data-a="cancel" style="${BTN};border:1px solid #c9c9c9;background:#fff;color:#0176d3">Cancel</button>`;
  const NOTE = 'margin-top:4px;color:#706e6b';
  const b = (t) => `<b>${escapeHtml(t)}</b>`;

  // Запертый статус и обход через временный: «Pending → New → Pending»
  const viaNote = (s) => `<div style="${NOTE}">Salesforce does not allow a new owner in ${b(s.status)} status: `
    + `the status will be set to ${b(s.tempStatus)} for a moment, then back to ${b(s.status)}.</div>`;

  // Спросить: ok — подпись кнопки согласия
  function ask(s, viaStatus, html, ok) {
    expectedOwnerId = s.ownerId;
    expectedViaStatus = viaStatus;
    showPop(html + `<div style="display:flex;gap:6px;margin-top:8px">`
      + `<button type="button" data-a="take" style="${GO}">${ok}</button>${CANCEL}</div>`);
  }

  // Кейс у коллеги (может быть ещё и запертым — тогда обход через статус)
  const askTaken = (s, viaStatus) => ask(s, viaStatus,
    `<div>Case is taken by ${b(s.ownerName || 'another user')}.</div>` + (viaStatus ? viaNote(s) : ''), 'Assign to me');

  // Свободный, но запертый статусом (настройка «Ask each time»)
  const askLocked = (s) => ask(s, true, `<div>Case is ${b(s.status)}.</div>` + viaNote(s), 'Take case');

  // Обойти нельзя (настройка «Don't change status» или Solved / Closed) — только объяснить
  function explainLocked(s) {
    showPop(`<div>Case is ${b(s.status || 'closed')}`
      + (s.state === 'taken' ? ` (owner: ${b(s.ownerName)})` : '') + '.</div>'
      + `<div style="${NOTE}">Salesforce does not allow changing the owner of a case in `
      + 'Pending, Solved or Closed status. Change the status first, then take the case.</div>', { autoHide: 10000 });
  }

  // Что делать с состоянием кейса: сразу взять, спросить или объяснить
  async function decide(s) {
    if (s.state === 'mine') { showPop('This case is already yours.', { autoHide: 3000 }); return; }
    if (s.locked) {
      if (s.lockedMode === 'off') explainLocked(s);
      else if (s.state === 'taken') askTaken(s, true);
      else if (s.lockedMode === 'auto') await take(s.ownerId, true);
      else askLocked(s);
      return;
    }
    if (s.state === 'taken') askTaken(s, false);
    else await take(s.ownerId, false);   // в очереди — сразу на себя
  }

  // Открыт редактор письма — перезагрузка потеряла бы черновик
  const hasOpenEditor = () => deepQueryAll('.tox-tinymce').some(isVisible);

  // ---------------- Обновление записи без перезагрузки ----------------
  // Скрипт в коде страницы (там доступен $A); подключается один раз
  let pageScript = null;
  function loadPageScript() {
    if (pageScript) return pageScript;
    pageScript = new Promise((resolve) => {
      const onReady = () => { clearTimeout(t); resolve(true); };
      const t = setTimeout(() => { document.removeEventListener('xt:sf-refresh-view-ready', onReady); resolve(false); }, 3000);
      document.addEventListener('xt:sf-refresh-view-ready', onReady, { once: true });
      const tag = document.createElement('script');
      tag.src = chrome.runtime.getURL('src/page/sf-refresh-view.js');
      tag.onload = () => tag.remove();
      tag.onerror = () => { tag.remove(); clearTimeout(t); resolve(false); };
      (document.head || document.documentElement).appendChild(tag);
    });
    pageScript.then((ok) => { if (!ok) pageScript = null; });   // не загрузился — в следующий раз ещё попытка
    return pageScript;
  }

  // true — Salesforce обновил запись на странице
  async function refreshView() {
    if (!(await loadPageScript())) return false;
    return new Promise((resolve) => {
      const onResult = (e) => { clearTimeout(t); resolve(e.detail === '1'); };
      const t = setTimeout(() => { document.removeEventListener('xt:sf-refresh-view-result', onResult); resolve(false); }, 2000);
      document.addEventListener('xt:sf-refresh-view-result', onResult, { once: true });
      document.dispatchEvent(new CustomEvent('xt:sf-refresh-view'));
    });
  }

  const RELOAD = `<button type="button" data-a="reload" style="${BTN};border:1px solid #c9c9c9;background:#fff;color:#0176d3;margin-top:6px">Reload</button>`;

  async function done(s) {
    const v = s.viaStatus;
    const ok = '<span style="color:#2e844a">✓ Assigned to you.</span>';
    if (v && !v.restored) {
      // Владелец сменился, а статус вернуть не вышло — сказать (сообщение не должно пропасть)
      refreshView();
      showPop(`${ok}<div style="color:#8e030f;margin-top:4px">`
        + `⚠ Status is still ${b(v.temp)}: could not set ${b(v.from)} back (${escapeHtml(v.error)}). `
        + 'Set it in Salesforce.</div>');
      return;
    }
    const statusNote = v ? ` Status: ${b(v.from)}.` : '';
    const opts = await XT.options.get(SCRIPT_ID).catch(() => ({}));
    if (opts.reloadAfter && !hasOpenEditor()) {
      showPop(`${ok}${statusNote} Reloading…`);
      setTimeout(() => location.reload(), 700);
      return;
    }
    if (await refreshView()) {
      showPop(`${ok}${statusNote}`, { autoHide: 3000 });
      return;
    }
    // Обновить запись не вышло — не перезагружаем сами, а предлагаем
    showPop(`${ok}${statusNote} Reload the page to see the new owner.`
      + (hasOpenEditor() ? `<div style="${NOTE}">An email editor is open: send or save the draft first.</div>` : '')
      + `<div>${RELOAD}</div>`);
  }

  async function take(expected, viaStatus) {
    setBusy(true);
    showPop(viaStatus ? 'Changing status and owner…' : 'Assigning…');
    try {
      const s = await XT.sendToBackground({
        type: 'SF_TAKE_CASE', caseId: caseId(), expectedOwnerId: expected, viaStatus,
      });
      setBusy(false);
      if (s.taken) await done(s);
      else if (s.conflict) await decide(s);   // владелец сменился, пока спрашивали, — решаем заново
      else explainLocked(s);
    } catch (err) {
      setBusy(false);
      error(err);
    }
  }

  async function onClick() {
    if (busy) return;
    const id = caseId();
    if (!id) return;
    setBusy(true);
    showPop('Checking the owner…');
    let s;
    try {
      s = await XT.sendToBackground({ type: 'SF_TAKE_CASE_STATE', caseId: id });
    } catch (err) {
      setBusy(false);
      error(err);
      return;
    }
    setBusy(false);
    await decide(s);
  }

  // Клики кнопки и окошка не должны доходить до Salesforce (иначе он может закрыть/открыть свои меню)
  wrap.addEventListener('click', (event) => {
    event.stopPropagation();
    const a = event.target.closest('[data-a]');
    if (event.target === button) onClick();
    else if (a && a.dataset.a === 'take' && !busy) take(expectedOwnerId, expectedViaStatus);
    else if (a && a.dataset.a === 'cancel') hidePop();
    else if (a && a.dataset.a === 'reload') location.reload();
    else if (a && a.dataset.a === 'grant') {
      XT.sendToBackground({ type: 'OPEN_SF_GRANT' }).catch(error);
    }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pop.style.display !== 'none' && !busy) hidePop(); });

  // ---------------- Место на странице ----------------
  let running = false;
  let timer = null;
  let lastPath = '';

  function sync() {
    if (document.hidden) return;
    if (location.pathname !== lastPath) { lastPath = location.pathname; if (!busy) hidePop(); }
    const cell = caseId() ? changeOwnerCell() : null;
    if (!cell) { wrap.remove(); return; }
    if (wrap.parentNode !== cell) cell.appendChild(wrap);
  }

  function start() {
    if (running) return;
    running = true;
    sync();
    timer = setInterval(sync, 1200);
    document.addEventListener('visibilitychange', sync);
  }

  function stop() {
    if (!running) return;
    running = false;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', sync);
    hidePop();
    wrap.remove();
  }

  XT.settings.watch(SCRIPT_ID, (on) => (on ? start() : stop()));
})();
