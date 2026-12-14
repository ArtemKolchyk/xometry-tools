// Popup: слева сайты из реестра, справа скрипты выбранного сайта с переключателями и кнопками действий.
// Та же страница открывается как options page (во вкладке).
'use strict';

const { registry, settings } = XT;
const ERP_LOGIN_URL = 'https://www.xometry.com/erp';
const AUTH_KEY = 'xt:erpAuth';

const els = {
  sites: document.getElementById('sites'),
  siteName: document.getElementById('site-name'),
  siteHost: document.getElementById('site-host'),
  scripts: document.getElementById('scripts'),
  erpStatus: document.getElementById('erp-status'),
  version: document.getElementById('version'),
  message: document.getElementById('message'),
  help: document.getElementById('help'),
  news: document.getElementById('news'),
};

// ---------------- Гайд (src/guide/guide.html) ----------------
// anchor — id раздела: id скрипта, сайта (sf-queue, qcc, general, settings) или watchlist; query — '?from=…'
function openGuide(anchor = '', query = '') {
  const url = chrome.runtime.getURL(`src/guide/guide.html${query}${anchor ? `#${anchor}` : ''}`);
  return chrome.tabs.create({ url });
}

// Раздел гайда для того, что сейчас открыто в popup
function guideAnchor() {
  if (openScriptId) return openScriptId;
  const site = registry.getSite(selectedSiteId);
  if (!site) return '';
  return site.page === 'watchlist' ? 'watchlist' : site.id;
}

// После обновления: background кладёт прежнюю версию в xt:whatsNewFrom и ставит на иконку NEW
const WHATS_NEW_KEY = 'xt:whatsNewFrom';

async function dismissNews() {
  els.news.hidden = true;
  await chrome.storage.local.remove(WHATS_NEW_KEY);
  await chrome.action.setBadgeText({ text: '' });
}

async function renderNews() {
  const { [WHATS_NEW_KEY]: from } = await chrome.storage.local.get(WHATS_NEW_KEY);
  if (!from) return;
  const current = chrome.runtime.getManifest().version;
  const open = el('a', { textContent: 'What\'s new' });
  open.addEventListener('click', () => { openGuide('whats-new', `?from=${encodeURIComponent(from)}`); dismissNews(); });
  const close = el('button', { type: 'button', className: 'news-close', textContent: '×', title: 'Hide' });
  close.addEventListener('click', dismissNews);
  els.news.replaceChildren(`Updated to v${current} · `, open, ' · reload open Salesforce and QC Center tabs', close);
  els.news.hidden = false;
}

let enabled = {};
let prefs = {};             // общие настройки со страницы Settings (XT.prefs)
let currentSiteId = null;   // сайт активной вкладки
let selectedSiteId = null;

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const matchPatternToRegExp = registry.matchPatternRe;

function siteForUrl(url) {
  if (!url) return null;
  const site = registry.sites.find((s) => !s.general && s.matches.some((p) => matchPatternToRegExp(p).test(url)));
  return site ? site.id : null;
}

function showMessage(text, isError = false) {
  els.message.textContent = text;
  els.message.className = isError ? 'error' : '';
}

function minutesAgo(time) {
  const min = Math.round((Date.now() - time) / 60000);
  return min < 1 ? 'just now' : `${min} min ago`;
}

// ---------------- Статус входа в ERP (по последнему запросу из background) ----------------
async function renderErpStatus() {
  const { [AUTH_KEY]: auth } = await chrome.storage.local.get(AUTH_KEY);
  const s = els.erpStatus;
  s.className = 'erp-status';
  s.replaceChildren();
  if (!auth) {
    s.append('ERP: no requests yet');
  } else if (auth.ok) {
    s.classList.add('ok');
    s.append('ERP: connected');
    s.title = `Last successful request ${minutesAgo(auth.time)}`;
  } else {
    s.classList.add('bad');
    const link = el('a', { textContent: 'Log in' });
    link.addEventListener('click', () => chrome.tabs.create({ url: ERP_LOGIN_URL }));
    s.append('ERP: not logged in · ', link);
    s.title = auth.message;
  }
}

// ---------------- Админский режим ----------------
const visibleScripts = (siteId) =>
  registry.scriptsForSite(siteId).filter((s) => registry.scriptAvailable(s, prefs.adminMode));

// Сайт скрыт, если он админский или все его скрипты админские
function siteVisible(site) {
  if (!registry.siteAvailable(site, prefs.adminMode)) return false;
  return site.settings || site.page || !registry.scriptsForSite(site.id).length || visibleScripts(site.id).length > 0;
}

// Бейдж в админском режиме: видно, что обычные пользователи этого не увидят
const adminBadge = () => el('span', { className: 'badge admin', textContent: 'admin', title: 'Visible in admin mode only' });

// SHA-256 пароля админского режима. Сменить пароль (PowerShell):
// $b=[Text.Encoding]::UTF8.GetBytes('новый-пароль'); -join ([Security.Cryptography.SHA256]::Create().ComputeHash($b) | % { $_.ToString('x2') })
const ADMIN_PASSWORD_SHA256 = '5132f9cee186d2784dbc54c9d967c97c9484227b62b408e76a97fb1cbd52fb89';
const UNLOCK_CLICKS = 5;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 5 быстрых кликов по версии в футере → поле пароля на месте сообщения
function setupAdminUnlock() {
  let clicks = 0;
  let timer = null;
  els.version.addEventListener('click', () => {
    if (prefs.adminMode) return;
    clicks += 1;
    clearTimeout(timer);
    timer = setTimeout(() => { clicks = 0; }, 1500);
    if (clicks < UNLOCK_CLICKS) return;
    clicks = 0;

    const input = el('input', { type: 'password', className: 'admin-password', placeholder: 'Admin password' });
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') showMessage('');
      if (e.key !== 'Enter') return;
      if (await sha256Hex(input.value) !== ADMIN_PASSWORD_SHA256) {
        showMessage('Wrong password', true);
        return;
      }
      await XT.prefs.set({ adminMode: true });
      showMessage('Admin mode on');
      refreshState();
    });
    els.message.className = '';
    els.message.replaceChildren(input);
    input.focus();
  });
}

// ---------------- Сайты ----------------
function renderSites() {
  const visible = registry.sites.filter(siteVisible);
  const firstPage = visible.find((s) => s.page);
  els.sites.replaceChildren(...visible.map((site) => {
    const cls = `site${site.general || site.settings ? ' divided' : ''}${site === firstPage ? ' divided-top' : ''}`;
    const btn = el('button', { type: 'button', className: cls }, [el('span', { className: 'name', textContent: site.name })]);
    btn.setAttribute('aria-current', String(site.id === selectedSiteId));
    if (site.id === currentSiteId) btn.append(el('span', { className: 'here', title: 'Current tab' }));
    if (site.stub) btn.append(el('span', { className: 'badge', textContent: 'soon' }));
    if (site.admin) btn.append(adminBadge());
    // Клик по сайту — всегда его список (и выход из экрана настроек скрипта)
    btn.addEventListener('click', () => { selectedSiteId = site.id; openScriptId = null; renderSites(); renderScripts(); });
    return btn;
  }));
}

// ---------------- Скрипты выбранного сайта ----------------
function renderSwitch(script) {
  const input = el('input', { type: 'checkbox', checked: !!enabled[script.id], disabled: !!script.stub });
  input.setAttribute('role', 'switch');
  input.setAttribute('aria-label', `Enable ${script.name}`);
  input.addEventListener('change', async () => {
    enabled[script.id] = input.checked;
    await settings.set(script.id, input.checked);
    showMessage(`${script.name} ${input.checked ? 'enabled' : 'disabled'}`);
    renderScripts();
  });
  return el('label', { className: 'switch' }, [input, el('span', { className: 'track' })]);
}

// Опциональные разрешения скрипта (script.permissions): статус и кнопка запроса
function renderPermissions(script) {
  const box = el('div', { className: 'script-actions' });
  const label = script.permissionsLabel || 'Extra access';
  chrome.permissions.contains(script.permissions).then((granted) => {
    if (granted) {
      // Отозвать — для всех скриптов сразу (доступ общий); заодно так проверяют плашку «нужен доступ»
      const revoke = el('a', { textContent: 'Revoke', title: 'Take back this access (for all tools that use it)' });
      revoke.addEventListener('click', () => chrome.permissions.remove(script.permissions)
        .then((ok) => { showMessage(ok ? `${label} revoked` : `${label}: could not revoke`, !ok); renderScripts(); })
        .catch((e) => showMessage(e.message, true)));
      box.append(el('span', { className: 'muted' }, [`${label}: granted · `, revoke]));
      return;
    }
    const btn = el('button', { type: 'button', className: 'btn', textContent: `Grant ${label.toLowerCase()}` });
    btn.addEventListener('click', () => chrome.permissions.request(script.permissions)
      .then((ok) => {
        showMessage(ok ? `${label} granted: reload Salesforce tabs` : `${label} not granted`, !ok);
        renderScripts();
      })
      .catch((e) => showMessage(e.message, true)));
    box.append(btn);
  }).catch((e) => showMessage(e.message, true));
  return box;
}

// Бейджи у названия скрипта: «soon», «admin»
function scriptBadges(site, script) {
  const list = [];
  if (script.stub) list.push(el('span', { className: 'badge', textContent: 'soon' }));
  if (script.admin && !site.admin) list.push(adminBadge());
  return list;
}

// Экран настроек одного скрипта: описание, редактор, разрешения, кнопки действий.
// Настройки сохраняют сами редакторы, как и раньше (XT.options и др.) — экран только показывает их.
function renderScriptDetail(site, script) {
  const back = el('button', { type: 'button', className: 'back', textContent: `← ${site.name}` });
  back.addEventListener('click', closeScript);

  const head = el('div', { className: 'script-head' }, [
    el('span', { className: 'name', textContent: script.name }),
    ...scriptBadges(site, script),
    renderSwitch(script),
  ]);
  const card = el('div', { className: 'script' }, [head, el('p', { textContent: script.description })]);

  if (script.editor === 'highlight-rules') card.append(renderHighlightEditor());
  if (script.editor === 'auto-refresh') card.append(renderAutoRefreshEditor(script.id));
  if (script.editor === 'quick-text') card.append(renderQuickTextEditor());
  if (script.editor === 'partner-rating') card.append(renderPartnerRatingEditor());
  if (script.editor === 'take-case') card.append(renderTakeCaseEditor(script.id));
  if (script.editor === 'new-case') card.append(renderNewCaseEditor(script.id));
  if (script.editor === 'child-case') card.append(renderChildCaseEditor(script.id));
  if (script.editor === 'erp-sidebar') card.append(renderErpSidebarEditor(script.id));
  if (script.editor === 'ai-key') card.append(renderAiKeyEditor());
  if (script.permissions) card.append(renderPermissions(script));

  if (script.actions && script.actions.length) {
    const actions = el('div', { className: 'script-actions' });
    script.actions.forEach((action) => {
      const btn = el('button', { type: 'button', className: 'btn', textContent: action.label });
      btn.disabled = !enabled[script.id] || prefs.paused;
      btn.addEventListener('click', () => runAction(site, script, action).catch((e) => showMessage(e.message, true)));
      actions.append(btn);
    });
    card.append(actions);
  }
  return [back, card];
}

// Строка списка: название, описание в одну строку, переключатель, › — открыть настройки
function renderScriptRow(site, script) {
  const title = el('div', { className: 'row-title' }, [
    el('span', { className: 'row-name', textContent: script.name }),
    ...scriptBadges(site, script),
  ]);
  const text = el('div', { className: 'row-text' }, [
    title,
    el('div', { className: 'row-desc', textContent: script.description }),
  ]);
  text.title = script.description;
  const row = el('div', { className: `row${script.stub ? ' stub' : ''}` }, [text, renderSwitch(script)]);
  if (script.stub) return row;

  // Нужен доступ, который ещё не выдан, — видно сразу в списке
  if (script.permissions && enabled[script.id]) {
    chrome.permissions.contains(script.permissions).then((granted) => {
      if (!granted) {
        title.append(el('span', {
          className: 'badge warn', textContent: 'access',
          title: `${script.permissionsLabel || 'Extra access'} is not granted: open the settings`,
        }));
      }
    }).catch(() => {});
  }

  const open = el('button', {
    type: 'button', className: 'row-open', textContent: '›', title: `${script.name}: settings`,
  });
  open.setAttribute('aria-label', `${script.name} settings`);
  open.addEventListener('click', () => openScript(script.id));
  text.addEventListener('click', () => openScript(script.id));
  text.classList.add('clickable');
  row.append(open);
  return row;
}

// Список скриптов сайта по разделам (site.groups); без раздела — в конце, без заголовка
function renderScriptList(site) {
  const list = visibleScripts(site.id);
  const groups = site.groups || [];
  const box = (rows, name) => el('section', { className: 'group' }, [
    ...(name ? [el('h2', { className: 'group-head', textContent: name })] : []),
    el('div', { className: 'rows' }, rows.map((s) => renderScriptRow(site, s))),
  ]);
  const nodes = groups
    .map((g) => [g, list.filter((s) => s.group === g.id)])
    .filter(([, items]) => items.length)
    .map(([g, items]) => box(items, g.name));
  const rest = list.filter((s) => !groups.some((g) => g.id === s.group));
  if (rest.length) nodes.push(box(rest, groups.length ? 'Other' : ''));
  return nodes;
}

const mainEl = document.querySelector('.main');
let openScriptId = null;    // открыт экран настроек этого скрипта
let listScrollTop = 0;      // прокрутка списка — вернуть после «← Назад»

function openScript(id) {
  listScrollTop = mainEl.scrollTop;
  openScriptId = id;
  renderScripts();
  mainEl.scrollTop = 0;
}

function closeScript() {
  openScriptId = null;
  renderScripts();
  mainEl.scrollTop = listScrollTop;
}

function renderScripts() {
  const site = registry.sites.find((s) => s.id === selectedSiteId);
  els.siteName.textContent = site.name;
  els.siteHost.textContent = site.host;

  if (site.settings) {
    els.scripts.replaceChildren(...renderSettingsPage(prefs, refreshState));
    renderAccessBanner();
    return;
  }
  if (site.page === 'watchlist') {
    els.scripts.replaceChildren(...renderWatchlistPage(site.kind));
    renderAccessBanner();
    return;
  }

  const open = openScriptId && visibleScripts(site.id).find((s) => s.id === openScriptId && !s.stub);
  if (!open) openScriptId = null;
  els.scripts.replaceChildren(...(open ? renderScriptDetail(site, open) : renderScriptList(site)));

  renderAccessBanner();

  if (prefs.paused) {
    const resume = el('a', { textContent: 'Resume' });
    resume.addEventListener('click', async () => {
      await XT.prefs.set({ paused: false });
      showMessage('Scripts resumed');
      refreshState();
    });
    els.scripts.prepend(el('div', { className: 'banner' }, ['All scripts are paused in Settings · ', resume]));
  }
}

// Баннер над списком на любой странице popup: включены скрипты, которым нужен доступ Salesforce API
// (permissionsRequired), а он не выдан. Доступ общий — одна кнопка на все
const SF_API_ACCESS = { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] };

function renderAccessBanner() {
  if (prefs.paused) return;
  const needed = registry.scripts.filter((s) => s.permissionsRequired && enabled[s.id]
    && registry.scriptAvailable(s, prefs.adminMode));
  if (!needed.length) return;
  const target = els.scripts;
  chrome.permissions.contains(SF_API_ACCESS).then((granted) => {
    if (granted || target.querySelector('.banner.access')) return;
    const grant = el('a', { textContent: 'Grant' });
    grant.addEventListener('click', () => chrome.permissions.request(SF_API_ACCESS)
      .then((ok) => {
        showMessage(ok ? 'Salesforce API access granted' : 'Salesforce API access not granted', !ok);
        renderScripts();
      })
      .catch((e) => showMessage(e.message, true)));
    const why = el('a', { textContent: 'Why?' });
    why.addEventListener('click', () => openGuide('sf-api-access'));
    const names = needed.map((s) => s.name).join(', ');
    const banner = el('div', { className: 'banner access' }, [
      `${needed.length} tool${needed.length > 1 ? 's' : ''} need${needed.length > 1 ? '' : 's'} Salesforce API access · `,
      grant, ' · ', why,
    ]);
    banner.title = names;
    target.prepend(banner);
  }).catch(() => {});
}

// После изменений на странице Settings: перечитать состояние и перерисовать
async function refreshState() {
  [enabled, prefs] = await Promise.all([settings.getAll(), XT.prefs.get()]);
  // Выбранный сайт мог стать скрытым (вышли из админского режима)
  if (!siteVisible(registry.getSite(selectedSiteId))) selectedSiteId = registry.sites[0].id;
  document.body.classList.toggle('admin-mode', !!prefs.adminMode);
  renderSites();
  renderScripts();
  renderErpStatus();
}

// ---------------- Действия ----------------
// Сообщение во все открытые вкладки сайта; возвращает, сколько вкладок ответило.
// Фильтр tabs.query({ url }) без permission "tabs" ненадёжен, поэтому шлём во все вкладки:
// отвечает только content script нужного скрипта, остальные вкладки отклоняют сообщение.
async function broadcast(site, message) {
  const tabs = (await chrome.tabs.query({}))
    .filter((t) => !t.url || site.matches.some((p) => matchPatternToRegExp(p).test(t.url)));
  const results = await Promise.allSettled(tabs.map((t) => chrome.tabs.sendMessage(t.id, message)));
  return results.filter((r) => r.status === 'fulfilled').length;
}

async function runAction(site, script, action) {
  const message = { type: 'XT_ACTION', scriptId: script.id, action: action.id };
  const n = await broadcast(site, message);
  if (n) showMessage(`${action.label}: sent to ${n} tab${n === 1 ? '' : 's'}`);
  else showMessage(`No ${site.name} tab responded: reload the Salesforce tab and try again`, true);
}

// ---------------- Старт ----------------
async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.url && tab.url.startsWith(chrome.runtime.getURL(''))) document.body.classList.add('in-tab');

  currentSiteId = siteForUrl(tab && tab.url);
  selectedSiteId = currentSiteId || registry.sites[0].id;
  els.version.textContent = `v${chrome.runtime.getManifest().version}`;
  setupAdminUnlock();
  els.help.addEventListener('click', () => openGuide(guideAnchor()));
  renderNews().catch(() => {});
  await refreshState();
}

init().catch((e) => showMessage(e.message, true));
