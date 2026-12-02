// Гайд: оглавление, What's new и история из XT.changelog, отметка On / Off у каждого скрипта, скриншоты.
// guide.html?from=1.0.3#whats-new — показать изменения новее 1.0.3 (так открывает popup после обновления).
'use strict';

// Готовые скриншоты в src/guide/img/<имя>.png. Имя из data-shot у <figure>; пока имени здесь нет — рамка с подписью
const SHOTS = [];

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const version = chrome.runtime.getManifest().version;
$('#version').textContent = `v${version}`;

// ---------------- Скриншоты ----------------
$$('figure.shot').forEach((fig) => {
  const name = fig.dataset.shot;
  if (SHOTS.includes(name)) {
    fig.classList.add('ready');
    fig.append(el('img', { src: `img/${name}.png`, alt: fig.dataset.todo || '', loading: 'lazy' }));
    if (fig.dataset.todo) fig.append(el('figcaption', { textContent: fig.dataset.todo }));
  } else {
    fig.append(el('span', { className: 'todo', textContent: `Screenshot coming soon: ${fig.dataset.todo || name}` }));
  }
});

// ---------------- История и What's new ----------------
function changeItems(items) {
  return el('ul', {}, items.map(([text, anchor]) => el('li', {}, [
    text, ...(anchor ? [' ', el('a', { href: `#${anchor}`, textContent: 'More →' })] : []),
  ])));
}

function versionBlock([v, items]) {
  return el('div', { className: 'version-block' }, [el('h4', { textContent: `v${v}` }), changeItems(items)]);
}

$('#changelog').append(...XT.changelog.map(versionBlock));

const params = new URLSearchParams(location.search);
const from = params.get('from');
const fresh = from ? XT.changelog.filter(([v]) => XT.compareVersions(v, from) > 0) : [];
const showNews = fresh.length ? fresh : (location.hash === '#whats-new' ? XT.changelog.slice(0, 1) : []);
if (showNews.length) {
  $('#whats-new').hidden = false;
  if (from && fresh.length) {
    $('#whats-new-list').append(el('p', { className: 'muted', textContent: `Updated from v${from} to v${version}.` }));
  }
  $('#whats-new-list').append(...showNews.map(versionBlock),
    el('p', { className: 'muted' }, ['Reload open Salesforce and QC Center tabs to get the new version. ',
      el('a', { href: '#changes', textContent: 'All changes' })]));
}

// ---------------- Оглавление ----------------
function buildToc() {
  const toc = $('#toc');
  toc.replaceChildren();
  $$('#content > section').filter((s) => !s.hidden).forEach((section) => {
    const h2 = $('h2', section);
    if (!h2) return;
    toc.append(el('a', { href: `#${section.id}`, className: 'toc-1', textContent: h2.textContent }));
    $$('article', section).filter((a) => !a.hasAttribute('data-admin') || a.classList.contains('admin-on')).forEach((a) => {
      const h3 = $('h3', a);
      // Только название, без чипов
      const title = h3.firstChild && h3.firstChild.nodeType === Node.TEXT_NODE ? h3.firstChild.textContent.trim() : h3.textContent;
      toc.append(el('a', { href: `#${a.id}`, className: 'toc-2', textContent: title }));
    });
  });
}

// Текущий раздел — подсветка в оглавлении
function trackCurrent() {
  const links = new Map($$('#toc a').map((a) => [a.getAttribute('href').slice(1), a]));
  const observer = new IntersectionObserver((entries) => {
    entries.filter((e) => e.isIntersecting).forEach((e) => {
      links.forEach((a) => a.classList.remove('current'));
      const link = links.get(e.target.id);
      if (link) link.classList.add('current');
    });
  }, { rootMargin: '-10% 0px -80% 0px' });
  $$('#content > section, #content article').forEach((n) => observer.observe(n));
}

// ---------------- Состояние скриптов ----------------
async function markScripts() {
  const [enabled, prefs] = await Promise.all([XT.settings.getAll(), XT.prefs.get()]);
  // Админские разделы скрыты стилем с самого начала (guide.css): в админском режиме — показать, иначе убрать совсем
  if (prefs.adminMode) $$('[data-admin]').forEach((n) => n.classList.add('admin-on'));
  else $$('[data-admin]').forEach((n) => n.remove());
  $$('article[data-script]').forEach((a) => {
    const on = enabled[a.dataset.script] && !prefs.paused;
    $('h3', a).append(el('span', {
      className: `chip state ${on ? 'on' : 'off'}`,
      textContent: prefs.paused ? 'paused' : (on ? 'on for you' : 'off for you'),
      title: 'Turn tools on or off in the extension popup',
    }));
  });
}

markScripts().catch(() => {}).finally(() => {
  buildToc();
  trackCurrent();
  // Разделы появились / пропали — перейти к якорю ещё раз
  if (location.hash) {
    const target = document.getElementById(location.hash.slice(1));
    if (target) target.scrollIntoView();
  }
});
