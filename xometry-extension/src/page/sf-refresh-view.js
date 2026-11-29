// Выполняется в коде самой страницы Salesforce (не в content script): там доступен Aura ($A).
// Подключается из salesforce-case-take.js тегом <script src> (web_accessible_resources в manifest.json).
// По событию xt:sf-refresh-view обновляет запись на странице так же, как Salesforce после ручной смены
// владельца (force:refreshView): без перезагрузки, вкладки и черновики писем остаются.
// Ответ — событие xt:sf-refresh-view-result, detail: '1' — обновили, '0' — Aura недоступна.
(function () {
  'use strict';
  if (window.__xtRefreshView) return;
  window.__xtRefreshView = true;

  document.addEventListener('xt:sf-refresh-view', () => {
    let ok = false;
    try {
      const evt = window.$A && window.$A.get && window.$A.get('e.force:refreshView');
      if (evt) { evt.fire(); ok = true; }
    } catch (e) {
      ok = false;
    }
    document.dispatchEvent(new CustomEvent('xt:sf-refresh-view-result', { detail: ok ? '1' : '0' }));
  });
  document.dispatchEvent(new CustomEvent('xt:sf-refresh-view-ready'));
})();
