// Плашка «нужен доступ Salesforce API» в углу страницы Salesforce. Не отдельный скрипт в popup: показывается,
// только если включён скрипт, которому доступ нужен (permissionsRequired в registry.js), а доступа нет.
// Grant — окно grant.html (там Chrome спросит разрешение), Later — снова через HINT_SNOOZE_MS,
// Why? — раздел гайда. Доступ выдан (XT_SF_ACCESS_GRANTED от background) — «✓» и плашка уходит.
(function () {
  'use strict';
  const XT = (globalThis.XT = globalThis.XT || {});

  const SNOOZE_KEY = 'xt:accessHintUntil';
  const HINT_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;
  const SHOW_DELAY_MS = 4000;   // после загрузки: страница успеет отрисоваться, плашка не мешает первым кликам

  let box = null;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // «Take case and Child case» / «Take case, Child case and Case timeline»
  const listNames = (names) => (names.length < 2 ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

  function hide() {
    if (box) box.remove();
    box = null;
  }

  function show(names) {
    if (box) return;
    box = document.createElement('div');
    box.dataset.xtAccessHint = '1';
    Object.assign(box.style, {
      position: 'fixed', right: '20px', bottom: '20px', zIndex: '2147483000', width: '340px',
      padding: '14px 16px', borderRadius: '8px', background: '#fff', color: '#181818',
      border: '1px solid #c9c9c9', boxShadow: '0 6px 24px rgba(0,0,0,.22)',
      font: '13px/1.45 Arial, sans-serif',
    });
    const btn = 'height:30px;padding:0 14px;border-radius:4px;font:600 13px Arial,sans-serif;cursor:pointer';
    box.innerHTML = `<div style="font-weight:700;margin-bottom:6px">Xometry Tools</div>`
      + `<div><b>${esc(listNames(names))}</b> ${names.length > 1 ? 'need' : 'needs'} Salesforce API access. `
      + 'It uses your own Salesforce login: the tools can do only what you can do yourself.</div>'
      + '<div data-s="status" style="margin-top:6px;color:#706e6b"></div>'
      + '<div style="display:flex;gap:8px;align-items:center;margin-top:10px">'
      + `<button type="button" data-a="grant" style="${btn};border:1px solid #0176d3;background:#0176d3;color:#fff">Grant — 1 click</button>`
      + `<button type="button" data-a="later" style="${btn};border:1px solid #c9c9c9;background:#fff;color:#0176d3">Later</button>`
      + '<a data-a="why" style="margin-left:auto;color:#0176d3;cursor:pointer">Why?</a></div>';
    box.addEventListener('click', (event) => {
      const a = event.target.closest('[data-a]');
      if (!a) return;
      if (a.dataset.a === 'grant') {
        XT.sendToBackground({ type: 'OPEN_SF_GRANT' }).catch(() => {});
        box.querySelector('[data-s="status"]').textContent = 'In the window that opened, press Allow.';
      } else if (a.dataset.a === 'later') {
        chrome.storage.local.set({ [SNOOZE_KEY]: Date.now() + HINT_SNOOZE_MS }).catch(() => {});
        hide();
      } else if (a.dataset.a === 'why') {
        XT.sendToBackground({ type: 'OPEN_GUIDE', anchor: 'sf-api-access' }).catch(() => {});
      }
    });
    document.body.append(box);
  }

  function granted() {
    if (!box) return;
    box.innerHTML = '<div style="color:#2e844a;font-weight:700">✓ Salesforce API access granted</div>'
      + '<div style="margin-top:4px;color:#706e6b">The tools are ready.</div>';
    setTimeout(hide, 4000);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'XT_SF_ACCESS_GRANTED') granted();
    return false;
  });

  async function check() {
    const items = await chrome.storage.local.get(SNOOZE_KEY);
    if ((items[SNOOZE_KEY] || 0) > Date.now()) return;
    const s = await XT.sendToBackground({ type: 'SF_ACCESS_STATE' });
    if (!s.granted && s.needed.length) show(s.needed);
  }

  // Один раз за загрузку страницы, когда вкладка видна
  function start() {
    if (document.hidden) {
      document.addEventListener('visibilitychange', start, { once: true });
      return;
    }
    setTimeout(() => { check().catch(() => {}); }, SHOW_DELAY_MS);
  }
  start();
})();
