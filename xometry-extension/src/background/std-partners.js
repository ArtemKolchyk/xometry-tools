// ВРЕМЕННЫЙ скрипт New STD templates (sf-std-template): список партнёров, которые обязаны
// использовать шаблон стандартного отчёта Xometry. Подключается из service-worker.js (importScripts).
// Источник — Google-таблица VQC_partner_list (столбец partner_id). Читается напрямую, Google-аккаунтом
// пользователя (у него должен быть доступ к таблице), через необязательное разрешение на docs.google.com
// (кнопка в popup или окно grant.html?kind=sheets по клику на метку карточки).
// Удалить вместе со скриптом: этот файл, importScripts, запись в registry, content script,
// optional_host_permissions docs.google.com, вариант sheets в grant.html.

const STD_PARTNERS_KEY = 'xt:std-partners';          // chrome.storage.local: { time, ids, authuser }
const STD_PARTNERS_TTL_MS = 60 * 60 * 1000;          // строки в таблицу добавляются: перечитываем раз в час
const STD_PARTNER_ID_RE = /^P\d{2,8}$/;
const STD_SHEET_ID = '1njs-D6gMycZ1EiMYp1YgW6wHqYH2o5tZg3KYGjdZAGI';
const STD_SHEET_GID = '0';
const SHEETS_ACCESS = { origins: ['https://docs.google.com/*'] };
const SHEETS_NO_PERMISSION = 'Google Sheets access is not granted: click the mark to allow it';
const STD_MAX_AUTHUSER = 4;   // в браузере может быть несколько Google-аккаунтов: пробуем по очереди

let stdPartnersInflight = null;

// CSV с кавычками → массив строк
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ID из CSV или null, если это не наша таблица (страница входа Google и т. п.)
function idsFromCsv(text) {
  const rows = parseCsv(text);
  const headerIdx = rows.slice(0, 3).findIndex((r) => r.some((h) => h.trim().toLowerCase() === 'partner_id'));
  if (headerIdx < 0) return null;
  const col = rows[headerIdx].findIndex((h) => h.trim().toLowerCase() === 'partner_id');
  const ids = new Set();
  rows.slice(headerIdx + 1).forEach((r) => {
    const id = String(r[col] || '').trim().toUpperCase();
    if (STD_PARTNER_ID_RE.test(id)) ids.add(id);
  });
  return [...ids];
}

// { ids } или { why } — почему не вышло (для текста ошибки)
async function stdSheetTry(authuser) {
  // /u/N/ — N-й Google-аккаунт в браузере; переадресации внутри docs.google.com проходим,
  // а на страницу входа (accounts.google.com, разрешения нет) fetch не пойдёт и упадёт — это «нет доступа»
  const url = `https://docs.google.com/spreadsheets/u/${authuser}/d/${STD_SHEET_ID}/gviz/tq?tqx=out:csv&headers=1`
    + `&gid=${STD_SHEET_GID}`;
  let r;
  try {
    r = await fetch(url, { credentials: 'include', cache: 'no-store' });
  } catch (e) {
    return { why: `account ${authuser}: login page` };
  }
  if (!r.ok) return { why: `account ${authuser}: HTTP ${r.status}` };
  if (!r.url.startsWith('https://docs.google.com/')) return { why: `account ${authuser}: redirected` };
  const text = await r.text();
  if (/^\s*</.test(text)) return { why: `account ${authuser}: no access (HTML page)` };
  const ids = idsFromCsv(text);
  if (!ids) return { why: `account ${authuser}: no partner_id column` };
  if (!ids.length) return { why: `account ${authuser}: no partner IDs` };
  return { ids };
}

async function stdPartnersFetch(saved) {
  if (!(await chrome.permissions.contains(SHEETS_ACCESS))) throw new Error(SHEETS_NO_PERMISSION);
  // Сначала аккаунт, который сработал в прошлый раз
  const first = saved && Number.isInteger(saved.authuser) ? saved.authuser : 0;
  const order = [first, ...Array.from({ length: STD_MAX_AUTHUSER + 1 }, (_, i) => i).filter((i) => i !== first)];
  const why = [];
  for (const authuser of order) {
    const res = await stdSheetTry(authuser);
    if (res.ids) {
      const value = { time: Date.now(), ids: res.ids, authuser };
      await chrome.storage.local.set({ [STD_PARTNERS_KEY]: value });
      return value;
    }
    why.push(res.why);
    // Аккаунта с таким номером нет — дальше тоже не будет
    if (/login page/.test(res.why) && authuser > first) break;
  }
  throw new Error('No access to the VQC_partner_list sheet: log in to Google with your Xometry account '
    + `(the one Amy shared the sheet with) and press ↻.\nDetails: ${why.join('; ')}`);
}

// { time, ids, error? } — при ошибке отдаём прошлый список с error
async function stdPartners(fresh) {
  const saved = (await chrome.storage.local.get(STD_PARTNERS_KEY))[STD_PARTNERS_KEY];
  if (!fresh && saved && Date.now() - saved.time < STD_PARTNERS_TTL_MS) return saved;
  if (!stdPartnersInflight) stdPartnersInflight = stdPartnersFetch(saved).finally(() => { stdPartnersInflight = null; });
  try {
    return await stdPartnersInflight;
  } catch (e) {
    if (saved) return { ...saved, error: e.message };
    throw e;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return false;
  if (msg.type === 'STD_PARTNERS') {
    stdPartners(!!msg.fresh).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }
  // Окно с кнопкой разрешения: chrome.permissions.request работает только по клику на странице расширения
  if (msg.type === 'OPEN_SHEETS_GRANT') {
    chrome.windows.create({ url: chrome.runtime.getURL('src/popup/grant.html?kind=sheets'), type: 'popup', width: 440, height: 260 })
      .then(() => sendResponse({ ok: true }), (err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  return false;
});

// Доступ выдали — вкладки сразу перечитывают список
chrome.permissions.onAdded.addListener(async () => {
  if (!(await chrome.permissions.contains(SHEETS_ACCESS).catch(() => false))) return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  tabs.forEach((t) => chrome.tabs.sendMessage(t.id, { type: 'XT_SHEETS_ACCESS_GRANTED' }).catch(() => {}));
});
