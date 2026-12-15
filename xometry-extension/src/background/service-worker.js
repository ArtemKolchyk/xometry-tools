// Background service worker: запросы в ERP с cookies пользователя и открытие вкладок.
// Принимает только URL из разрешённых доменов, чтобы не быть прокси для произвольных запросов.
'use strict';

// Реестр скриптов (значения по умолчанию переключателей) и статистика включённых скриптов
importScripts('/src/common/registry.js', '/src/background/usage-stats.js', '/src/background/new-case-alert.js',
  '/src/background/std-partners.js', '/src/background/ai-doc-check.js');

const ERP_API_ORIGINS = ['https://api.xometry.com/', 'https://www.xometry.com/api/'];
const OPEN_TAB_ORIGINS = ['https://www.xometry.com/'];
const AUTH_KEY = 'xt:erpAuth';   // последний известный статус входа в ERP, показывается в popup
const TIMEOUT_MS = 60000;   // по некоторым джобам ERP отвечает дольше 20 с

let lastAuth = null;

function setAuth(ok, message = '') {
  // Пишем только при смене статуса или раз в минуту, чтобы не дёргать storage на каждый запрос
  if (lastAuth && lastAuth.ok === ok && Date.now() - lastAuth.time < 60000) return;
  lastAuth = { ok, message, time: Date.now() };
  chrome.storage.local.set({ [AUTH_KEY]: lastAuth });
}

// GET (или POST с init) в ERP с cookies пользователя; резолвится распарсенным JSON.
// trackAuth: ответ влияет на статус входа в popup. Только REST: GraphQL-шлюз отвечает 403 и по другим
// причинам (Origin), а «not logged in» при работающем REST сбивает с толку.
async function erpFetch(url, init = {}, { trackAuth = true } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      ...init,
      headers: { Accept: 'application/json', ...(init.headers || {}) },
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'Request timed out' : 'Network error');
  } finally {
    clearTimeout(timer);
  }

  if (r.status === 401 || r.status === 403 || /login|signin|sso/i.test(r.url || '')) {
    // Для разбора отказов: что именно ответил сервер (видно в консоли service worker)
    r.clone().text().then((t) => console.warn(`[XT] ${init.method || 'GET'} ${url} → ${r.status} ${r.url}\n${t.slice(0, 1000)}`), () => {});
    const message = `Not authorized in ERP (${r.status}): log in to ERP in this browser`;
    if (trackAuth) setAuth(false, message);
    throw new Error(message);
  }
  if (r.status !== 200) throw new Error(`ERP responded with ${r.status}`);
  if (trackAuth) setAuth(true);

  const text = await r.text();
  try { return JSON.parse(text); }
  catch (e) { throw new Error('ERP did not return JSON'); }
}

// ---------------- Общий кеш ответов ERP ----------------
// Одни и те же данные просят несколько скриптов и вкладок сразу (SF cases sidebar и плашка кейса, 2–3 вкладки SF).
// Одинаковый запрос, который уже идёт, не отправляется второй раз: все ждут один ответ.
// Готовый ответ живёт MEMO_TTL_MS; fresh: true (кнопки ↻, Shift+click) — всегда новый запрос.
// Кеш в памяти service worker: Chrome выгружает его через ~30 с простоя, и кеш просто начинается заново.
const MEMO_TTL_MS = 60 * 1000;
const MEMO_MAX = 300;
const memo = new Map();   // key -> { time, promise }

function memoized(key, fresh, fn) {
  const hit = memo.get(key);
  if (!fresh && hit && Date.now() - hit.time < MEMO_TTL_MS) return hit.promise;
  const promise = fn();
  memo.set(key, { time: Date.now(), promise });
  promise.catch(() => { if (memo.get(key) && memo.get(key).promise === promise) memo.delete(key); });
  if (memo.size > MEMO_MAX) {
    for (const [k, v] of memo) if (Date.now() - v.time >= MEMO_TTL_MS) memo.delete(k);
  }
  return promise;
}

const erpGet = (url, fresh) => memoized(`GET ${url}`, fresh, () => erpFetch(url));

// Файл из ERP целиком: { base64, type, size }. Не больше FILE_MAX_BYTES (сертификаты и CofC — десятки–сотни КБ)
const FILE_MAX_BYTES = 25 * 1024 * 1024;
async function erpFile(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, { credentials: 'include', signal: controller.signal });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'File request timed out' : `File request failed (network or CORS): ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (r.status === 401 || r.status === 403) throw new Error(`Not authorized in ERP (${r.status}): log in to ERP in this browser`);
  if (r.status !== 200) throw new Error(`ERP file responded with ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  if (buf.length > FILE_MAX_BYTES) throw new Error('File is too large');
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return { base64: btoa(bin), type: r.headers.get('content-type') || '', size: buf.length };
}

// ---------------- ВРЕМЕННО: Save for test (Document check в QCC) ----------------
// msg: { folder, texts: [{ name, content }], files: [{ name, url }] } → Загрузки\xometry-testing\<folder>\…
// Нет разрешения downloads — открываем окно выдачи (grant.html?kind=downloads) и отвечаем { needGrant: true }.
const DOWNLOADS_ACCESS = { permissions: ['downloads'] };
const safeName = (s, max = 120) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, max) || 'file';
const utf8Base64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
async function saveForTest(msg) {
  if (!(await chrome.permissions.contains(DOWNLOADS_ACCESS))) {
    await chrome.windows.create({ url: chrome.runtime.getURL('src/popup/grant.html?kind=downloads'), type: 'popup', width: 440, height: 260 });
    return { needGrant: true };
  }
  const dir = `xometry-testing/${safeName(msg.folder, 60)}`;
  const save = (name, dataUrl) => chrome.downloads.download({
    url: dataUrl, filename: `${dir}/${safeName(name)}`, conflictAction: 'uniquify', saveAs: false,
  });
  const saved = [];
  const failed = [];
  for (const t of msg.texts || []) {
    await save(t.name, `data:application/json;base64,${utf8Base64(String(t.content || ''))}`);
    saved.push(t.name);
  }
  // Файлы, которые страница скачала сама (PO заказчика: подписанные ссылки на чужом домене) — только PDF
  for (const b of msg.blobs || []) {
    if (typeof b.base64 !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(b.base64)) { failed.push(`${b.name}: bad data`); continue; }
    await save(b.name, `data:application/pdf;base64,${b.base64}`);
    saved.push(b.name);
  }
  const allowed = [...ERP_API_ORIGINS, 'https://us-files.xometry.com/'];
  for (const f of msg.files || []) {
    try {
      if (typeof f.url !== 'string' || !allowed.some((o) => f.url.startsWith(o))) throw new Error('URL is not allowed');
      const file = await memoized(`FILE ${f.url}`, false, () => erpFile(f.url));
      await save(f.name, `data:${file.type || 'application/octet-stream'};base64,${file.base64}`);
      saved.push(f.name);
    } catch (e) {
      failed.push(`${f.name}: ${e.message}`);
    }
  }
  return { dir, saved, failed };
}

// ---------------- AI-проверка документов (QCC) ----------------
// Файлы детали скачиваем здесь (ERP с cookies пользователя); PO заказчика страница присылает сама (base64).
const AI_SCRIPT = 'qcc-cofc-check';
const aiRuns = new Map();   // `${job}|${part}|${kinds}|${model}` → promise: повторный клик не запускает второй запрос
async function aiDocMessage(msg) {
  if (!(await scriptEnabled(AI_SCRIPT, { admin: true }))) throw new Error('Document check: turn on admin mode and the script in the popup');
  const pkg = msg.pkg || {};
  if (!/^J[0-9A-Z]{6,8}$/.test(pkg.job || '') || !/^[0-9A-Z]{6,8}$/.test(pkg.part || '')) throw new Error('Bad job or part');
  if (msg.type === 'AI_DOC_CACHED') return XT.aiDocCheck.cached(pkg.job, pkg.part);
  const runKey = `${pkg.job}|${pkg.part}|${(pkg.kinds || []).join(',')}|${msg.freshReq ? 'req' : ''}|${msg.noReuse ? 'new' : ''}|${msg.model}`;
  if (aiRuns.has(runKey)) return aiRuns.get(runKey);
  const allowed = [...ERP_API_ORIGINS, 'https://us-files.xometry.com/'];
  const loadUrl = (url) => {
    if (typeof url !== 'string' || !allowed.some((o) => url.startsWith(o))) return Promise.reject(new Error('URL is not allowed'));
    return memoized(`FILE ${url}`, false, () => erpFile(url));
  };
  const p = XT.aiDocCheck.run(pkg, msg.model || 'haiku', loadUrl, { freshReq: !!msg.freshReq, noReuse: !!msg.noReuse }).finally(() => aiRuns.delete(runKey));
  aiRuns.set(runKey, p);
  p.then(() => usageCount(AI_SCRIPT, `ai-${msg.model || 'haiku'}`)).catch(() => {});
  return p;
}

// ---------------- ERP GraphQL (плашка на странице кейса) ----------------
// Страница передаёт только имя операции, ID и (для записи) значение; сами query живут здесь,
// чтобы расширение не стало прокси для произвольных GraphQL-запросов.
const ERP_GRAPHQL_URL = 'https://www.xometry.com/graphql/federation/employee';
const JOB_ID_RE = /^J[0-9A-Z]{6,10}$/;
const ERP_GRAPHQL_OPS = {
  // id — номер джобы (J03E8EE8). virtualInspection — это тумблер Partner Shipping Block (true = отправка заблокирована)
  PartnerJob: {
    idRe: JOB_ID_RE,
    query: 'query PartnerJob($id: String!) { partnerJob(id: $id) { id acceptedVendor internalNotes virtualInspection '
      + 'lineItems { xometryOrderId } } }',
  },
  // Запись: тумблер Partner Shipping Block. value — новое значение (boolean). Не кешируется;
  // после записи кеш PartnerJob этой джобы сбрасывается, чтобы следующее чтение было свежим.
  UpdateVirtualInspection: {
    idRe: JOB_ID_RE,
    mutation: true,
    requiresScript: 'sf-case-shipping-block',   // запись разрешена, только если этот скрипт включён в popup
    invalidates: (id) => [`GQL PartnerJob ${id}`],
    variables: (id, value) => {
      if (typeof value !== 'boolean') throw new Error('Bad value');
      return { input: { jobId: id, virtualInspection: value } };
    },
    query: 'mutation UpdateVirtualInspection($input: UpdateVirtualInspectionInput!) { '
      + 'updateVirtualInspection(input: $input) { virtualInspection } }',
  },
  // id — номер заказа (6C3EE-1500C)
  GetOrderDetails: {
    idRe: /^[0-9A-Z]{4,8}-[0-9A-Z]{4,8}$/,
    query: 'query GetOrderDetails($id: ID!) { getOrder(id: $id) { id '
      + 'orderAssignment { caseManagerName } '
      + 'customer { customerName customerEmail companyName } '
      + 'orderNotes { text createdAt staffUser { name } } '
      + 'lineItems { outsourcing { jobs { jobId partnerId partnerName } } } } }',
  },
};

function erpGraphql(operation, id, fresh, value) {
  const op = ERP_GRAPHQL_OPS[operation];
  if (!op) return Promise.reject(new Error('Operation is not allowed'));
  if (typeof id !== 'string' || !op.idRe.test(id)) return Promise.reject(new Error('Bad ID'));
  let variables;
  try { variables = op.variables ? op.variables(id, value) : { id }; }
  catch (e) { return Promise.reject(e); }

  const run = async () => {
    const body = await erpFetch(`${ERP_GRAPHQL_URL}?op=${operation}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationName: operation, query: op.query, variables }),
    }, { trackAuth: false });
    // Для записи ошибка — любая ошибка GraphQL, даже если data пришла (частичный успех не считаем успехом)
    if (body && Array.isArray(body.errors) && body.errors.length && (op.mutation || !body.data)) {
      throw new Error(`ERP: ${body.errors[0].message || 'GraphQL error'}`);
    }
    return (body && body.data) || {};
  };

  if (!op.mutation) return memoized(`GQL ${operation} ${id}`, fresh, run);
  return scriptEnabled(op.requiresScript).then((on) => {
    if (!on) throw new Error('Turn on the script in the extension popup first');
    return run().then((data) => {
      usageCount(op.requiresScript, operation === 'UpdateVirtualInspection' ? 'toggle' : 'write').catch(() => {});
      return data;
    }).finally(() => op.invalidates(id).forEach((key) => memo.delete(key)));
  });
}

// Включён ли скрипт: тот же ключ, что у XT.settings (src/common/settings.js); пауза всех скриптов тоже учитывается.
// Скрипты записи выключены по умолчанию, поэтому «нет записи» = выключен.
// admin: true — ещё и админский режим должен быть включён (скрипты с admin: true в registry.js).
async function scriptEnabled(scriptId, { admin = false } = {}) {
  const items = await chrome.storage.sync.get(['xt:enabled', 'xt:prefs']);
  const prefs = items['xt:prefs'] || {};
  if (admin && !prefs.adminMode) return false;
  if (prefs.paused) return false;
  // Как XT.settings (withDefaults): переключатель, который ни разу не трогали, — значение по умолчанию из registry
  const saved = items['xt:enabled'] || {};
  if (scriptId in saved) return !!saved[scriptId];
  const script = globalThis.XT.registry.scripts.find((s) => s.id === scriptId);
  return !!script && !script.stub && script.defaultEnabled !== false;
}

// ---------------- Salesforce API: история кейсов (Case timeline, админский скрипт) ----------------
// С домена lightning.force.com API по cookies не работает, поэтому берём сессию (cookie sid) с
// <org>.my.salesforce.com и шлём её как Bearer. Нужны опциональные разрешения cookies и
// *.my.salesforce.com: без них chrome.cookies нет и запрос сразу падает с понятной ошибкой.
const SF_LIGHTNING_HOST_RE = /^([a-z0-9-]+(?:\.sandbox)?)\.lightning\.force\.com$/i;
const SF_CASE_ID_RE = /^500[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/;
const SF_API_VERSION = 'v60.0';
const SF_MAX_CASES = 200;

// Сессия API org-а вкладки-отправителя (pageUrl): { apiOrigin, token }
async function sfSession(pageUrl) {
  const m = SF_LIGHTNING_HOST_RE.exec(new URL(pageUrl).hostname);
  if (!m) throw new Error('Not a Salesforce Lightning page');
  const apiOrigin = `https://${m[1]}.my.salesforce.com`;
  const noAccess = 'No Salesforce API access: grant it in the popup (Salesforce → Salesforce API access)';
  if (!chrome.cookies) throw new Error(noAccess);
  const sid = await chrome.cookies.get({ url: apiOrigin, name: 'sid' }).catch(() => null);
  if (!sid) throw new Error(`${noAccess}, or log in to Salesforce again`);
  return { apiOrigin, token: sid.value };
}

// Запрос к REST API: path — от /services/data/vXX (или полный путь /services/…); body — объект (JSON)
async function sfFetch(session, path, { method = 'GET', body, headers = {} } = {}) {
  const url = session.apiOrigin + (path.startsWith('/services/') ? path : `/services/data/${SF_API_VERSION}${path}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${session.token}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'Salesforce API timed out' : 'Network error');
  } finally {
    clearTimeout(timer);
  }
  if (r.status === 401) throw new Error('Salesforce session expired: reload the Salesforce tab');
  if (!r.ok) {
    const err = await r.json().catch(() => null);
    const first = Array.isArray(err) && err[0];
    const fields = first && Array.isArray(first.fields) && first.fields.length ? ` (${first.fields.join(', ')})` : '';
    throw new Error(`Salesforce API: ${(first && first.message) || r.status}${fields}`);
  }
  return r.status === 204 ? null : r.json();
}

// SOQL-запрос со всеми страницами ответа (Salesforce отдаёт до 2000 строк за раз и nextRecordsUrl)
async function sfQuery(session, soql) {
  let path = `/query?q=${encodeURIComponent(soql)}`;
  const records = [];
  while (path) {
    const data = await sfFetch(session, path);
    records.push(...data.records);
    path = data.nextRecordsUrl || null;
  }
  return records;
}

const sfQueryAll = async (pageUrl, soql) => sfQuery(await sfSession(pageUrl), soql);

// Строка для SOQL в одинарных кавычках
const soqlString = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

async function sfCaseHistory(pageUrl, caseIds) {
  const ids = (Array.isArray(caseIds) ? caseIds : []).filter((id) => SF_CASE_ID_RE.test(id)).slice(0, SF_MAX_CASES);
  if (!ids.length) return [];
  const soql = 'SELECT CaseId, Field, NewValue, CreatedDate, CreatedBy.Name FROM CaseHistory '
    + `WHERE CaseId IN (${ids.map((id) => `'${id}'`).join(',')}) AND Field IN ('Owner', 'ownerAssignment', 'Status') `
    + 'ORDER BY CreatedDate ASC';
  return (await sfQueryAll(pageUrl, soql)).map((rec) => ({
    caseId: rec.CaseId,
    field: rec.Field,
    newValue: rec.NewValue == null ? '' : String(rec.NewValue),
    time: rec.CreatedDate,
    by: (rec.CreatedBy && rec.CreatedBy.Name) || '',
  }));
}

// ---------------- Salesforce API: Pending без ответа (уголок на карточках SF cases sidebar, настройка pendingWait) ----------------
// Для каждого кейса: текущий статус и, если Pending, с какого момента ждём ответа — самое позднее из: последний переход
// в Pending (CaseHistory), последнее наше письмо из кейса (EmailMessage, не входящее), создание кейса.
// → { caseId (15 символов): { status, since } } (since — ms, только для Pending)
const ERP_SIDEBAR_SCRIPT = 'sf-erp-sidebar';
const SF_PENDING_RE = /^pending$/i;

async function sfPendingWait(pageUrl, caseIds) {
  const key = `xt:options:${ERP_SIDEBAR_SCRIPT}`;
  const opts = (await chrome.storage.sync.get(key))[key] || {};
  if (!(await scriptEnabled(ERP_SIDEBAR_SCRIPT)) || opts.pendingWait === false) {
    throw new Error('Turn on "Mark Pending cases without reply" in the SF cases sidebar settings first');
  }
  const ids = (Array.isArray(caseIds) ? caseIds : []).filter((id) => SF_CASE_ID_RE.test(id)).slice(0, SF_MAX_CASES);
  if (!ids.length) return {};
  const session = await sfSession(pageUrl);
  const list = (arr) => arr.map((id) => `'${id}'`).join(',');
  const cases = await sfQuery(session, `SELECT Id, Status, CreatedDate FROM Case WHERE Id IN (${list(ids)})`);
  const pending = cases.filter((c) => SF_PENDING_RE.test(c.Status || '')).map((c) => c.Id);
  const latest = new Map();   // caseId (15 символов) → ms
  const bump = (id, time) => {
    const key = String(id).slice(0, 15);
    const t = Date.parse(time);
    if (Number.isFinite(t) && t > (latest.get(key) || 0)) latest.set(key, t);
  };
  if (pending.length) {
    // Письма — не обязательны: не прочитались — считаем хотя бы от перехода в Pending
    const [history, emails] = await Promise.all([
      sfQuery(session, 'SELECT CaseId, NewValue, CreatedDate FROM CaseHistory '
        + `WHERE CaseId IN (${list(pending)}) AND Field = 'Status'`),
      sfQuery(session, 'SELECT ParentId, MAX(MessageDate) lastSent FROM EmailMessage '
        + `WHERE ParentId IN (${list(pending)}) AND Incoming = false AND Status != '5' GROUP BY ParentId`)
        .catch((e) => { console.warn('[XT] pending wait: emails', e.message); return []; }),
    ]);
    history.filter((h) => SF_PENDING_RE.test(String(h.NewValue || ''))).forEach((h) => bump(h.CaseId, h.CreatedDate));
    emails.forEach((e) => bump(e.ParentId, e.lastSent));
  }
  const out = {};
  cases.forEach((c) => {
    const isPending = SF_PENDING_RE.test(c.Status || '');
    const key = c.Id.slice(0, 15);
    // Ответ страница ищет по 15 первым символам ID (в таблице может быть 15- или 18-символьный)
    out[key] = { status: c.Status || '', since: isPending ? (latest.get(key) || Date.parse(c.CreatedDate) || null) : null };
  });
  return out;
}

// ---------------- Salesforce API: письма сотрудников (Staff stats, админский скрипт) ----------------
// Отправленные (Status '3' = Sent, не черновики и не входящие) письма из кейсов, автор — один из сотрудников,
// начиная с sinceMs (начало периода считает страница: месяц — по её часовому поясу); один запрос на всех.
// Только при включённом скрипте и админском режиме.
const STAFF_STATS_SCRIPT = 'sf-staff-stats';
const STAFF_MAX_DAYS = 93;        // самый длинный период (свой период — до трёх месяцев)
const STAFF_MAX_LOOKBACK_DAYS = 400;   // насколько далеко в прошлое можно начать свой период
const STAFF_MAX_USERS = 20;

// [sinceMs, untilMs) — untilMs не обязателен (до текущего момента)
async function sfStaffEmails(pageUrl, userNames, sinceMs, untilMs) {
  if (!(await scriptEnabled(STAFF_STATS_SCRIPT, { admin: true }))) {
    throw new Error('Staff stats: turn on admin mode and the script in the popup');
  }
  const end = untilMs == null ? Date.now() : untilMs;
  if (typeof sinceMs !== 'number' || typeof end !== 'number' || !(sinceMs < Date.now()) || !(sinceMs < end)
    || end - sinceMs > STAFF_MAX_DAYS * 86400000 || Date.now() - sinceMs > STAFF_MAX_LOOKBACK_DAYS * 86400000) {
    throw new Error(`Bad period: up to ${STAFF_MAX_DAYS} days, starting no more than ${STAFF_MAX_LOOKBACK_DAYS} days ago`);
  }
  const names = (Array.isArray(userNames) ? userNames : [])
    .map((n) => (typeof n === 'string' ? n.trim() : ''))
    .filter((n) => n && n.length <= 80)
    .slice(0, STAFF_MAX_USERS);
  if (!names.length) throw new Error('No employees');

  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const soql = 'SELECT ParentId, Parent.Subject, MessageDate, CreatedBy.Name FROM EmailMessage '
    + `WHERE CreatedBy.Name IN (${names.map((n) => `'${soqlString(n)}'`).join(',')}) `
    + `AND Incoming = false AND Status = '3' AND ParentId != null AND MessageDate >= ${iso(sinceMs)} `
    + (untilMs == null ? '' : `AND MessageDate < ${iso(untilMs)} `)
    + 'ORDER BY MessageDate ASC';
  return (await sfQueryAll(pageUrl, soql))
    .filter((rec) => SF_CASE_ID_RE.test(rec.ParentId || ''))
    .map((rec) => ({
      caseId: rec.ParentId,
      caseSubject: (rec.Parent && rec.Parent.Subject) || '',
      by: (rec.CreatedBy && rec.CreatedBy.Name) || '',
      time: rec.MessageDate,
    }));
}

// ---------------- Salesforce API: VQC Status кейсов Material Verification (QCC Document check) ----------------
// QCC открыт не на домене Salesforce, поэтому org берём из cookie sid на *.my.salesforce.com (не sandbox, если есть).
// Поле VQC Status ищем по подписи в describe Case (API-имя заранее неизвестно), кешируем на время.
// → { lightning: 'https://<org>.lightning.force.com', cases: { <CaseNumber>: { vqcStatus, status, owner } } }
const SF_ORG_HOST_RE = /^\.?([a-z0-9-]+(?:\.sandbox)?)\.my\.salesforce\.com$/i;
const SF_CASE_NUMBER_RE = /^\d{5,10}$/;
const SF_VQC_LABEL_RE = /^\s*VQC\s*Status\s*$/i;
let vqcFieldCache = null;   // { origin, time, promise }

async function sfSessionAnyOrg() {
  const noAccess = 'No Salesforce API access: grant it in the popup (Salesforce → Salesforce API access)';
  if (!chrome.cookies) throw new Error(noAccess);
  const all = await chrome.cookies.getAll({ name: 'sid' }).catch(() => []);
  const orgs = all.map((c) => SF_ORG_HOST_RE.exec(c.domain) && { host: SF_ORG_HOST_RE.exec(c.domain)[1], c }).filter(Boolean);
  const pick = orgs.find((o) => !/\.sandbox$/i.test(o.host)) || orgs[0];
  if (!pick) throw new Error(`${noAccess}, or log in to Salesforce`);
  return { apiOrigin: `https://${pick.host}.my.salesforce.com`, token: pick.c.value };
}

function sfVqcStatusField(session) {
  const c = vqcFieldCache;
  if (c && c.origin === session.apiOrigin && Date.now() - c.time < CASE_META_TTL_MS) return c.promise;
  const promise = sfFetch(session, '/sobjects/Case/describe').then((d) => {
    const f = d.fields.find((x) => SF_VQC_LABEL_RE.test(String(x.label)))
      || d.fields.find((x) => /vqc/i.test(String(x.label)) && /status/i.test(String(x.label)));
    return f && /^\w+$/.test(f.name) ? f.name : null;
  });
  vqcFieldCache = { origin: session.apiOrigin, time: Date.now(), promise };
  promise.catch(() => { if (vqcFieldCache && vqcFieldCache.promise === promise) vqcFieldCache = null; });
  return promise;
}

async function sfMvStatus(caseNumbers) {
  const nums = (Array.isArray(caseNumbers) ? caseNumbers : []).filter((n) => SF_CASE_NUMBER_RE.test(n)).slice(0, 50);
  if (!nums.length) return { lightning: '', cases: {} };
  const session = await sfSessionAnyOrg();
  const lightning = session.apiOrigin.replace('.my.salesforce.com', '.lightning.force.com');
  const field = await sfVqcStatusField(session);
  if (!field) throw new Error('VQC Status field not found on Case');
  const recs = await sfQuery(session, `SELECT CaseNumber, Status, Owner.Name, ${field} FROM Case `
    + `WHERE CaseNumber IN (${nums.map((n) => `'${n}'`).join(',')})`);
  const cases = {};
  recs.forEach((r) => {
    cases[r.CaseNumber] = { vqcStatus: r[field] == null ? '' : String(r[field]), status: r.Status || '',
      owner: (r.Owner && r.Owner.Name) || '' };
  });
  return { lightning, cases };
}

// ---------------- Salesforce API: child case (Case ERP panel, скрипт sf-child-case) ----------------
// Создаёт Case с ParentId открытого кейса: Record Type, Job (lookup по номеру джобы), Subject.
// Остальные поля — значения по умолчанию формы New Case этого Record Type (Status, Priority, Case Origin…),
// их отдаёт UI API. Владелец — создатель; если в форме указан Owner — после постов он меняется на него. Запись — только при включённом скрипте (доступен всем, не только в админском режиме).
const CHILD_CASE_SCRIPT = 'sf-child-case';
const CHILD_CASE_ADMIN_ONLY = false;   // как admin у скрипта в registry.js
const SF_JOB_LABEL_RE = /^job$/i;     // подпись lookup-поля Job на Case
const CASE_META_TTL_MS = 10 * 60000;
let caseMetaCache = null;             // { origin, time, promise }

// Record Types кейса, доступные пользователю, и lookup-поле Job: { recordTypes: [{ id, name }], jobField, jobObject }
function sfCaseMeta(session) {
  const c = caseMetaCache;
  if (c && c.origin === session.apiOrigin && Date.now() - c.time < CASE_META_TTL_MS) return c.promise;
  const promise = sfFetch(session, '/sobjects/Case/describe').then((d) => {
    const job = d.fields.find((f) => f.type === 'reference' && f.createable && SF_JOB_LABEL_RE.test(String(f.label).trim()));
    return {
      recordTypes: d.recordTypeInfos.filter((r) => r.available && !r.master).map((r) => ({ id: r.recordTypeId, name: r.name })),
      jobField: job ? job.name : null,
      jobObject: job && job.referenceTo && /^\w+$/.test(job.referenceTo[0] || '') ? job.referenceTo[0] : null,
    };
  });
  caseMetaCache = { origin: session.apiOrigin, time: Date.now(), promise };
  promise.catch(() => { if (caseMetaCache && caseMetaCache.promise === promise) caseMetaCache = null; });
  return promise;
}

async function childCaseAllowed() {
  if (!(await scriptEnabled(CHILD_CASE_SCRIPT, { admin: CHILD_CASE_ADMIN_ONLY }))) {
    throw new Error('Turn on "Child case" in the extension popup first');
  }
}

async function sfChildCaseMeta(pageUrl) {
  await childCaseAllowed();
  const meta = await sfCaseMeta(await sfSession(pageUrl));
  return { recordTypes: meta.recordTypes, hasJobField: !!meta.jobField };
}

// Значения по умолчанию формы New Case для Record Type (как в окне создания); без них — пусто
async function sfCreateDefaults(session, recordTypeId) {
  try {
    const d = await sfFetch(session, `/ui-api/record-defaults/create/Case?recordTypeId=${recordTypeId}`);
    const info = d.objectInfos && d.objectInfos.Case && d.objectInfos.Case.fields;
    const fields = {};
    Object.entries((d.record && d.record.fields) || {}).forEach(([name, f]) => {
      const fi = info && info[name];
      // Только простые значения (picklist, текст, галочки); lookup-и вроде Owner не трогаем
      if (f && f.value != null && typeof f.value !== 'object' && fi && fi.createable && !fi.reference) fields[name] = f.value;
    });
    return fields;
  } catch (e) {
    console.warn('[XT] record defaults failed', e);
    return {};
  }
}

// Кого можно @упомянуть по тому, что ввели: пользователи и (groups: true) Chatter-группы. → [{ Id, Name, kind }]
// kind: 'user' | 'group'. Ровно один — найден, больше — тёзки. Порядок поиска:
//   1) активные пользователи по точным полям: полное имя, alias, nickname, логин или email (целиком или до «@»);
//      полное имя важнее: если оно совпало, остальные совпадения не учитываем;
//   2) Chatter-группа с таким названием;
//   3) то же, что подсказывает «@» в Chatter (mentions/completions): там поиск шире.
const SF_ID_KIND = [[/^005/, 'user'], [/^0F9/, 'group']];
const idKind = (id) => (SF_ID_KIND.find(([re]) => re.test(id || '')) || [])[1] || null;

async function sfFindMentionable(session, name, { groups = false } = {}) {
  const s = soqlString(name);
  const like = s.replace(/[%_]/g, '\\$&');   // в LIKE «%» и «_» — спецсимволы
  const users = await sfQuery(session, 'SELECT Id, Name FROM User '
    + `WHERE IsActive = true AND (Name = '${s}' OR Alias = '${s}' OR CommunityNickname = '${s}' `
    + `OR Username = '${s}' OR Username LIKE '${like}@%' OR Email = '${s}' OR Email LIKE '${like}@%') LIMIT 10`);
  if (users.length) {
    const byName = users.filter((u) => String(u.Name || '').toLowerCase() === name.toLowerCase());
    return (byName.length ? byName : users).map((u) => ({ Id: u.Id, Name: u.Name, kind: 'user' }));
  }
  if (groups) {
    const found = await sfQuery(session, `SELECT Id, Name FROM CollaborationGroup WHERE Name = '${s}' LIMIT 2`)
      .catch(() => []);
    if (found.length) return found.map((g) => ({ Id: g.Id, Name: g.Name, kind: 'group' }));
  }
  const wanted = groups ? ['user', 'group'] : ['user'];
  return (await sfMentionCompletions(session, name)).filter((c) => wanted.includes(c.kind));
}

// Кто может стать владельцем кейса по имени: очередь (точное Name или DeveloperName) или пользователь.
// Chatter-группа владельцем быть не может — возвращается с kind 'group', чтобы объяснить почему. → [{ Id, Name, kind }]
async function sfFindOwner(session, name) {
  const s = soqlString(name);
  const queues = await sfQuery(session, 'SELECT Id, Name FROM Group '
    + `WHERE Type = 'Queue' AND (Name = '${s}' OR DeveloperName = '${s}') LIMIT 2`).catch(() => []);
  if (queues.length) return queues.map((q) => ({ Id: q.Id, Name: q.Name, kind: 'queue' }));
  return sfFindMentionable(session, name, { groups: true });
}

// Результат поиска владельца для формы: { found, many, fullName, kind }
function ownerResult(list) {
  const one = list.length === 1 ? list[0] : null;
  return {
    found: !!one && one.kind !== 'group', many: list.length > 1, fullName: one ? one.Name : '', kind: one ? one.kind : null,
  };
}

const POST_VISIBILITY = ['InternalUsers', 'AllUsers'];

// Подсказки «@» из Chatter для этого текста: пользователи и группы, без повторов
async function sfMentionCompletions(session, name) {
  if (name.length < 2) return [];
  try {
    const d = await sfFetch(session,
      `/chatter/mentions/completions?q=${encodeURIComponent(name)}&type=All&pageSize=10`);
    const seen = new Set();
    return ((d && d.mentionCompletions) || [])
      .filter((c) => idKind(c.recordId) && !seen.has(c.recordId) && seen.add(c.recordId))
      .map((c) => ({ Id: c.recordId, Name: c.name || name, kind: idKind(c.recordId) }));
  } catch (e) {
    console.warn('[XT] mention completions failed', e);
    return [];
  }
}

const MAX_MENTIONS = 10;   // людей в форме; Chatter допускает до 25 упоминаний в посте

// Список имён из формы: строки без «@» в начале, без пустых и повторов, не длиннее 80 символов
function cleanUserNames(list) {
  const names = (Array.isArray(list) ? list : [])
    .map((v) => String(v || '').trim().replace(/^@+/, '').trim()).filter(Boolean);
  if (names.some((n) => n.length > 80)) throw new Error('Name is too long');
  return [...new Set(names)].slice(0, MAX_MENTIONS);
}

// Имена → { name: { found, many, id, fullName, kind } } (id, fullName, kind — только если нашёлся ровно один:
// пользователь или Chatter-группа)
async function sfResolveUsers(session, names) {
  const entries = await Promise.all(names.map(async (name) => {
    const found = await sfFindMentionable(session, name, { groups: true });
    const one = found.length === 1 ? found[0] : null;
    return [name, {
      found: !!one, many: found.length > 1, id: one ? one.Id : null, fullName: one ? one.Name : '', kind: one ? one.kind : null,
    }];
  }));
  return Object.fromEntries(entries);
}

// Для формы до создания: номер родительского кейса (в текст поста), кого из людей можно @упомянуть
// и кто станет владельцем (owner: человек или очередь)
async function sfChildCaseInfo(pageUrl, parentId, names, ownerName) {
  await childCaseAllowed();
  if (!SF_CASE_ID_RE.test(String(parentId || ''))) throw new Error('Parent case not found');
  const list = cleanUserNames(names);
  const [owner] = cleanUserNames([ownerName]);
  const session = await sfSession(pageUrl);
  const [[parent], resolved, ownerList] = await Promise.all([
    sfQuery(session, `SELECT CaseNumber FROM Case WHERE Id = '${parentId}'`),
    sfResolveUsers(session, list),
    owner ? sfFindOwner(session, owner) : null,
  ]);
  // В страницу — без Id пользователей: «найден / нет» и полное имя (видно, кого нашли по alias / логину)
  const users = Object.fromEntries(Object.entries(resolved)
    .map(([n, u]) => [n, { found: u.found, many: u.many, fullName: u.fullName, kind: u.kind }]));
  return {
    parentNumber: (parent && parent.CaseNumber) || '',
    users,
    owner: ownerList ? { name: owner, ...ownerResult(ownerList) } : null,
  };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Текст поста → сегменты Chatter: абзац на строку; каждое «@Имя» из mentions ([{ name, id }]) — упоминание.
// Длинные имена — первыми, чтобы «@Ann Lee» не перехватило «@Ann».
function chatterSegments(text, mentions) {
  const byName = new Map(mentions.map((m) => [m.name.toLowerCase(), m.id]));
  const re = mentions.length
    ? new RegExp(mentions.map((m) => `@${escapeRegExp(m.name)}`).sort((a, b) => b.length - a.length).join('|'), 'gi')
    : null;
  const segments = [];
  text.replace(/\r/g, '').split('\n').forEach((line) => {
    segments.push({ type: 'MarkupBegin', markupType: 'Paragraph' });
    let last = 0;
    if (re) {
      re.lastIndex = 0;
      for (let m = re.exec(line); m; m = re.exec(line)) {
        if (m.index > last) segments.push({ type: 'Text', text: line.slice(last, m.index) });
        segments.push({ type: 'Mention', id: byName.get(m[0].slice(1).toLowerCase()) });
        last = m.index + m[0].length;
      }
    }
    const rest = line.slice(last);
    // Пустой абзац Chatter выбрасывает — пустую строку держит неразрывный пробел
    if (rest || !line) segments.push({ type: 'Text', text: rest || ' ' });
    segments.push({ type: 'MarkupEnd', markupType: 'Paragraph' });
  });
  return segments;
}

// Пост в ленту кейса; visibility — Xometry Only (InternalUsers, по умолчанию) или AllUsers. resolved — результат sfResolveUsers.
// Предупреждение — только про «@Имя» в тексте, которое не стало упоминанием. → { ok, warning } | { ok: false, error }
async function sfPostToCase(session, caseId, post, resolved, visibility = 'InternalUsers') {
  try {
    const text = String(post.text || '').trim().slice(0, 5000);
    if (!text) return { ok: false, error: 'empty text' };
    const mentions = Object.entries(resolved).filter(([, u]) => u.id).map(([name, u]) => ({ name, id: u.id }));
    const lower = text.toLowerCase();
    const warning = Object.entries(resolved)
      .filter(([name, u]) => !u.id && lower.includes(`@${name.toLowerCase()}`))
      .map(([name, u]) => `@${name} ${u.many ? 'matches several Salesforce users' : 'not found in Salesforce'}: no @mention`)
      .join('; ');
    const segments = chatterSegments(text, mentions);
    await sfFetch(session, '/chatter/feed-elements', {
      method: 'POST',
      body: {
        feedElementType: 'FeedItem',
        subjectId: caseId,
        visibility: POST_VISIBILITY.includes(visibility) ? visibility : 'InternalUsers',
        body: { messageSegments: segments },
      },
    });
    return { ok: true, warning };
  } catch (e) {
    return { ok: false, error: e.message.replace(/^Salesforce API: /, '') };
  }
}

async function sfCreateChildCase(pageUrl, input) {
  await childCaseAllowed();
  const parentId = String(input && input.parentId || '');
  const subject = String(input && input.subject || '').trim();
  const jobId = String(input && input.jobId || '').trim().toUpperCase();
  if (!SF_CASE_ID_RE.test(parentId)) throw new Error('Parent case not found');
  if (!subject || subject.length > 255) throw new Error('Subject is required (up to 255 characters)');
  if (jobId && !JOB_ID_RE.test(jobId)) throw new Error(`Not a job number: ${jobId}`);

  const session = await sfSession(pageUrl);
  const meta = await sfCaseMeta(session);
  const rt = meta.recordTypes.find((r) => r.id === input.recordTypeId);
  if (!rt) throw new Error('Record type is not available');

  const fields = await sfCreateDefaults(session, rt.id);
  Object.assign(fields, { RecordTypeId: rt.id, ParentId: parentId, Subject: subject });
  if (jobId) {
    if (!meta.jobField || !meta.jobObject) throw new Error('Job field not found on Case');
    const rows = await sfQuery(session, `SELECT Id FROM ${meta.jobObject} WHERE Name = '${soqlString(jobId)}' LIMIT 2`);
    if (!rows.length) throw new Error(`Job ${jobId} not found in Salesforce`);
    if (rows.length > 1) throw new Error(`More than one Salesforce job named ${jobId}`);
    fields[meta.jobField] = rows[0].Id;
  }

  // Новый владелец — проверяем ДО создания: ошибочное имя не должно оставить полусделанный кейс
  const [ownerName] = cleanUserNames([input.ownerName]);
  let newOwner = null;
  if (ownerName) {
    // Человек или очередь; Chatter-группу можно упомянуть, но владельцем кейса она быть не может
    const found = await sfFindOwner(session, ownerName);
    if (found.length && found.every((x) => x.kind === 'group')) {
      throw new Error(`Owner ${ownerName} is a Chatter group, not a user or queue: a group cannot own a case`);
    }
    if (found.length !== 1) {
      throw new Error(`Owner ${ownerName}: ${found.length ? 'several Salesforce users or queues with this name' : 'not found in Salesforce'}`);
    }
    newOwner = { id: found[0].Id, name: found[0].Name };
  }
  const visibility = POST_VISIBILITY.includes(input.visibility) ? input.visibility : 'InternalUsers';

  // Владелец родительского кейса — до создания: автоматика Salesforce (flow / триггер на дочерний кейс или пост)
  // может его сменить; в конце вернём как было
  const parentOwnerBefore = await sfParentOwner(session, parentId).catch(() => null);

  // Сначала владелец — тот, кто создаёт (как в форме New Case): правила назначения не запускаем, чтобы они его не сменили
  const created = await sfFetch(session, '/sobjects/Case', {
    method: 'POST', body: fields, headers: { 'Sforce-Auto-Assign': 'FALSE' },
  });

  // Посты — в созданный кейс и (отметка «отправлено CM») в родительский; не вышли — кейс всё равно остаётся
  // (ошибка — в ответе, не исключением)
  // Люди для @упоминаний — один раз на оба поста; не нашли — посты всё равно уходят, имена обычным текстом
  let resolved = {};
  if (input.post || input.parentPost) {
    resolved = await sfResolveUsers(session, cleanUserNames(input.mentions)).catch(() => ({}));
  }
  const post = input.post ? await sfPostToCase(session, created.id, input.post, resolved, visibility) : null;
  const parentPost = input.parentPost ? await sfPostToCase(session, parentId, input.parentPost, resolved, visibility) : null;

  // Номер и владелец — пока кейс ещё наш: после передачи другому создатель может потерять к нему доступ
  const [row] = await sfQuery(session, `SELECT CaseNumber, Owner.Name FROM Case WHERE Id = '${created.id}'`).catch(() => []);
  let owner = (row && row.Owner && row.Owner.Name) || '';

  // Смена владельца — последней, после постов (по той же причине). Не вышло — кейс и посты остаются
  let ownerChange = null;
  if (newOwner) {
    try {
      await sfFetch(session, `/sobjects/Case/${created.id}`, {
        method: 'PATCH', body: { OwnerId: newOwner.id }, headers: { 'Sforce-Auto-Assign': 'FALSE' },
      });
      ownerChange = { ok: true };
      owner = newOwner.name;
    } catch (e) {
      ownerChange = { ok: false, error: e.message.replace(/^Salesforce API: /, '') };
    }
  }

  // Родительский кейс должен остаться у прежнего владельца. Проверяем сейчас и ещё раз чуть позже:
  // автоматика Salesforce может сработать не сразу
  const parentOwner = await sfKeepParentOwner(session, parentId, parentOwnerBefore);
  PARENT_OWNER_RECHECK_MS.forEach((ms) => setTimeout(() => {
    sfKeepParentOwner(session, parentId, parentOwnerBefore).then((r) => {
      if (r) console.warn('[XT] parent case owner changed later', parentId, r);
    });
  }, ms));

  return {
    id: created.id,
    caseNumber: (row && row.CaseNumber) || '',
    owner,
    recordType: rt.name,
    post,
    parentPost,
    ownerChange,
    parentOwner,
  };
}

const PARENT_OWNER_RECHECK_MS = [5000, 20000];

// { id, name } владельца кейса (пользователь или очередь)
async function sfParentOwner(session, caseId) {
  const [row] = await sfQuery(session, `SELECT OwnerId, Owner.Name FROM Case WHERE Id = '${caseId}'`);
  return row && row.OwnerId ? { id: row.OwnerId, name: (row.Owner && row.Owner.Name) || '' } : null;
}

// Владелец сменился — возвращаем прежнего. → null (не менялся / не проверить) |
// { restored: true, changedTo } | { restored: false, changedTo, error }
async function sfKeepParentOwner(session, caseId, before) {
  if (!before) return null;
  let now;
  try {
    now = await sfParentOwner(session, caseId);
  } catch (e) {
    return null;
  }
  if (!now || now.id === before.id) return null;
  try {
    await sfFetch(session, `/sobjects/Case/${caseId}`, {
      method: 'PATCH', body: { OwnerId: before.id }, headers: { 'Sforce-Auto-Assign': 'FALSE' },
    });
    return { restored: true, changedTo: now.name, owner: before.name };
  } catch (e) {
    return { restored: false, changedTo: now.name, owner: before.name, error: e.message.replace(/^Salesforce API: /, '') };
  }
}

// ---------------- Take case: назначить открытый кейс на себя ----------------
// Занят = владелец — другой пользователь (005…). Очередь (00G…) — свободен. Запись — только при включённом скрипте.
const TAKE_CASE_SCRIPT = 'sf-take-case';
const meCache = new Map();   // apiOrigin → Promise<{ id, name }>

function sfMe(session) {
  if (!meCache.has(session.apiOrigin)) {
    const p = sfFetch(session, '/chatter/users/me').then((u) => ({ id: u.id, name: u.name || u.displayName || '' }));
    meCache.set(session.apiOrigin, p);
    p.catch(() => meCache.delete(session.apiOrigin));
  }
  return meCache.get(session.apiOrigin);
}

// Сравнение 15- и 18-символьных Id
const sameId = (a, b) => !!a && !!b && String(a).slice(0, 15) === String(b).slice(0, 15);

// Правило org-а: кейс в этих статусах (и закрытый) передать нельзя — сначала сменить статус
const SF_NO_TRANSFER_STATUS_RE = /^(pending|solved|closed)$/i;

// → { ownerId, ownerName, status, locked, state: 'mine' | 'queue' | 'taken', me }
async function sfCaseOwnerState(session, caseId) {
  const [row] = await sfQuery(session, `SELECT OwnerId, Owner.Name, Status, IsClosed FROM Case WHERE Id = '${caseId}'`);
  if (!row) throw new Error('Case not found');
  const me = await sfMe(session);
  const ownerId = row.OwnerId;
  const state = sameId(ownerId, me.id) ? 'mine' : /^005/.test(ownerId) ? 'taken' : 'queue';
  const status = row.Status || '';
  return {
    ownerId, ownerName: (row.Owner && row.Owner.Name) || '', status,
    locked: !!row.IsClosed || SF_NO_TRANSFER_STATUS_RE.test(status.trim()),
    state, me: me.name,
  };
}

// Настройки скрипта (как options в registry.js): что делать с кейсом, который нельзя передать из-за статуса.
// lockedMode: 'ask' — предложить «сменить статус на время» | 'auto' — делать сразу | 'off' — только объяснить.
// tempStatus — временный статус; closedToo — так же и для Solved / Closed (по умолчанию только Pending).
const TAKE_CASE_DEFAULTS = { lockedMode: 'ask', tempStatus: 'New', closedToo: false };

async function takeCaseOptions() {
  const key = `xt:options:${TAKE_CASE_SCRIPT}`;
  const o = { ...TAKE_CASE_DEFAULTS, ...((await chrome.storage.sync.get(key))[key] || {}) };
  if (!['ask', 'auto', 'off'].includes(o.lockedMode)) o.lockedMode = TAKE_CASE_DEFAULTS.lockedMode;
  o.tempStatus = String(o.tempStatus || '').trim().slice(0, 40) || TAKE_CASE_DEFAULTS.tempStatus;
  return o;
}

// Для запертого кейса: можно ли (и как) обойти через временный статус. 'off' — нельзя
function lockedModeFor(state, opts) {
  if (!state.locked) return null;
  const pending = /^pending$/i.test(state.status.trim());
  if (!pending && !opts.closedToo) return 'off';
  if (SF_NO_TRANSFER_STATUS_RE.test(opts.tempStatus)) return 'off';   // временный статус тоже запертый
  return opts.lockedMode;
}

async function takeCaseAllowed(caseId) {
  if (!(await scriptEnabled(TAKE_CASE_SCRIPT))) throw new Error('Turn on "Take case" in the extension popup first');
  if (!SF_CASE_ID_RE.test(String(caseId || ''))) throw new Error('Case not found');
}

// Состояние + как поступить с запертым кейсом (lockedMode) и каким будет временный статус
async function caseStateWithMode(session, caseId) {
  const [state, opts] = await Promise.all([sfCaseOwnerState(session, caseId), takeCaseOptions()]);
  return { ...state, lockedMode: lockedModeFor(state, opts), tempStatus: opts.tempStatus };
}

async function sfTakeCaseState(pageUrl, caseId) {
  await takeCaseAllowed(caseId);
  return caseStateWithMode(await sfSession(pageUrl), caseId);
}

const apiError = (e) => e.message.replace(/^Salesforce API: /, '');
const patchCase = (session, caseId, body) => sfFetch(session, `/sobjects/Case/${caseId}`, {
  method: 'PATCH', body, headers: { 'Sforce-Auto-Assign': 'FALSE' },
});

// expectedOwnerId — владелец, которого видел пользователь, когда соглашался. Сменился за это время
// (кейс взял кто-то ещё) — не переназначаем, а возвращаем новое состояние: { conflict: true, ... }
// viaStatus — пользователь согласился (или в настройках «auto») сменить статус на время:
//   статус → временный (New) → владелец → я → статус обратно. Не вышло сменить владельца — статус возвращаем.
async function sfTakeCase(pageUrl, caseId, expectedOwnerId, viaStatus) {
  await takeCaseAllowed(caseId);
  const session = await sfSession(pageUrl);
  const now = await caseStateWithMode(session, caseId);
  if (now.state === 'mine') return { ...now, taken: true };
  if (!sameId(now.ownerId, expectedOwnerId)) return { ...now, conflict: true };
  const me = await sfMe(session);

  if (!now.locked) {
    await patchCase(session, caseId, { OwnerId: me.id });
    return { ...(await sfCaseOwnerState(session, caseId)), taken: true };
  }
  if (!viaStatus || now.lockedMode === 'off') return now;   // страница объяснит или спросит

  const from = now.status;
  try {
    await patchCase(session, caseId, { Status: now.tempStatus });
  } catch (e) {
    throw new Error(`Could not set status ${now.tempStatus}: ${apiError(e)}`);
  }
  try {
    await patchCase(session, caseId, { OwnerId: me.id });
  } catch (e) {
    const back = await patchCase(session, caseId, { Status: from }).then(() => '', apiError);
    throw new Error(`Owner not changed: ${apiError(e)}`
      + (back ? `. Status is still ${now.tempStatus} (could not set ${from} back: ${back})` : `. Status is ${from} again`));
  }
  const restoreError = await patchCase(session, caseId, { Status: from }).then(() => '', apiError);
  return {
    ...(await sfCaseOwnerState(session, caseId)),
    taken: true,
    viaStatus: { from, temp: now.tempStatus, restored: !restoreError, error: restoreError },
  };
}

// ---------------- Partner rating: пункт контекстного меню ----------------
// Меню переживает перезапуск браузера, поэтому создаётся при установке/обновлении расширения.
// Что именно кликнули (ссылка, её текст), знает только страница — отправляем туда XT_RATE.
const RATE_MENU = [
  { id: 'red', title: '🔴 Red' },
  { id: 'yellow', title: '🟡 Yellow' },
  { id: 'green', title: '🟢 Green' },
  { id: 'remove', title: 'Remove rating' },
];
const RATE_PREFIX = 'xt-rate:';

// Кеши прежних форматов: их уже никто не читает, а значит и не чистит по сроку — удаляем при обновлении
const LEGACY_CACHE_PREFIXES = ['erpcustomer1:'];

// ---------------- Доступ Salesforce API ----------------
// granted — выдан ли; needed — названия включённых скриптов, которые без него не работают (permissionsRequired)
async function sfAccessState() {
  const granted = await chrome.permissions.contains(SF_API_ACCESS);
  const items = await chrome.storage.sync.get(['xt:enabled', 'xt:prefs']);
  const prefs = items['xt:prefs'] || {};
  const on = prefs.paused ? [] : enabledScripts(items['xt:enabled'] || {}, prefs);   // usage-stats.js
  const needed = XT.registry.scripts.filter((s) => s.permissionsRequired && on.includes(s.id)).map((s) => s.name);
  return { granted, needed };
}

// Доступ выдали (окно grant.html или popup) — сказать открытым вкладкам: Take case продолжит, плашка скроется
chrome.permissions.onAdded.addListener(async () => {
  if (!(await chrome.permissions.contains(SF_API_ACCESS).catch(() => false))) return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  tabs.forEach((t) => chrome.tabs.sendMessage(t.id, { type: 'XT_SF_ACCESS_GRANTED' }).catch(() => {}));
});

// ---------------- Гайд и What's new ----------------
// Первая установка — открыть гайд; обновление — NEW на иконке и баннер в popup (src/popup/popup.js), пока его
// не откроют или не закроют. xt:whatsNewFrom — версия, с которой обновились (несколько обновлений подряд: самая старая)
const WHATS_NEW_KEY = 'xt:whatsNewFrom';
const NEW_BADGE = () => chrome.action.setBadgeText({ text: 'NEW' })
  .then(() => chrome.action.setBadgeBackgroundColor({ color: '#2e844a' })).catch(() => {});

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    if (details.reason === 'install') {
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/guide/guide.html#getting-started') });
    } else if (details.reason === 'update' && details.previousVersion
      && details.previousVersion !== chrome.runtime.getManifest().version) {
      const { [WHATS_NEW_KEY]: from } = await chrome.storage.local.get(WHATS_NEW_KEY);
      if (!from) await chrome.storage.local.set({ [WHATS_NEW_KEY]: details.previousVersion });
      await NEW_BADGE();
    }
  } catch (e) {
    console.warn('[XT] guide / what\'s new', e);
  }
});

// Значок на иконке не переживает перезапуск браузера — вернуть, если What's new ещё не смотрели
chrome.runtime.onStartup.addListener(() => {
  chrome.storage.local.get(WHATS_NEW_KEY).then((items) => { if (items[WHATS_NEW_KEY]) NEW_BADGE(); }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null).then((items) => {
    const stale = Object.keys(items).filter((k) => LEGACY_CACHE_PREFIXES.some((p) => k.startsWith(p)));
    if (stale.length) return chrome.storage.local.remove(stale);
  }).catch(() => {});

  chrome.contextMenus.removeAll(() => {
    const common = { contexts: ['link', 'selection'], documentUrlPatterns: ['https://*.lightning.force.com/*'] };
    chrome.contextMenus.create({ ...common, id: 'xt-rate', title: 'Partner rating' });
    RATE_MENU.forEach((item, i) => {
      if (item.id === 'remove') {
        chrome.contextMenus.create({ ...common, id: `xt-rate-sep${i}`, parentId: 'xt-rate', type: 'separator' });
      }
      chrome.contextMenus.create({ ...common, id: RATE_PREFIX + item.id, parentId: 'xt-rate', title: item.title });
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !String(info.menuItemId).startsWith(RATE_PREFIX)) return;
  chrome.tabs.sendMessage(tab.id, {
    type: 'XT_RATE',
    rating: String(info.menuItemId).slice(RATE_PREFIX.length),
    linkUrl: info.linkUrl || '',
    selectionText: info.selectionText || '',
  }, { frameId: info.frameId || 0 }).catch(() => {
    // На вкладке нет content script (открыта до установки расширения) — тихо, страницу надо перезагрузить
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Хост берём из вкладки-отправителя, а не из сообщения
  if (msg && msg.type === 'SF_CASE_HISTORY' && sender.url) {
    sfCaseHistory(sender.url, msg.caseIds).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (msg && msg.type === 'SF_PENDING_WAIT' && sender.url) {
    sfPendingWait(sender.url, msg.caseIds).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  // VQC Status кейсов Material Verification — только из QCC (xometry.com)
  if (msg && msg.type === 'SF_MV_STATUS' && /^https:\/\/[^/]*xometry\.com\//.test(sender.url || '')) {
    sfMvStatus(msg.caseNumbers).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (msg && msg.type === 'SF_STAFF_EMAILS' && sender.url) {
    sfStaffEmails(sender.url, msg.userNames, msg.sinceMs, msg.untilMs).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  // Выдан ли доступ Salesforce API и каким включённым скриптам он нужен (плашка salesforce-access-hint.js)
  if (msg && msg.type === 'SF_ACCESS_STATE') {
    sfAccessState().then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  // Гайд на нужном разделе (страницы расширения из content script не открыть)
  if (msg && msg.type === 'OPEN_GUIDE') {
    const anchor = /^[a-z0-9-]{1,40}$/.test(String(msg.anchor || '')) ? `#${msg.anchor}` : '';
    const props = { url: chrome.runtime.getURL(`src/guide/guide.html${anchor}`), active: true };
    if (sender.tab) { props.index = sender.tab.index + 1; props.openerTabId = sender.tab.id; }
    chrome.tabs.create(props).then(() => sendResponse({ ok: true }), (err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Окно выдачи доступа к Salesforce API (форма Child case, Take case, плашка): запросить разрешение можно только
  // по клику на странице расширения, из content script нельзя
  if (msg && msg.type === 'OPEN_SF_GRANT') {
    chrome.windows.create({ url: chrome.runtime.getURL('src/popup/grant.html'), type: 'popup', width: 440, height: 260 })
      .then(() => sendResponse({ ok: true }), (err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg && /^SF_TAKE_CASE(_STATE)?$/.test(msg.type) && sender.url) {
    const run = msg.type === 'SF_TAKE_CASE_STATE' ? sfTakeCaseState(sender.url, msg.caseId)
      : sfTakeCase(sender.url, msg.caseId, msg.expectedOwnerId, !!msg.viaStatus);
    run.then(
      (data) => {
        if (msg.type === 'SF_TAKE_CASE' && data && data.taken) usageCount(TAKE_CASE_SCRIPT, 'take').catch(() => {});
        sendResponse({ ok: true, data });
      },
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (msg && /^SF_(CHILD_CASE_META|CHILD_CASE_INFO|CREATE_CHILD_CASE)$/.test(msg.type) && sender.url) {
    const run = msg.type === 'SF_CHILD_CASE_META' ? sfChildCaseMeta(sender.url)
      : msg.type === 'SF_CHILD_CASE_INFO' ? sfChildCaseInfo(sender.url, msg.parentId, msg.names, msg.owner)
      : sfCreateChildCase(sender.url, msg.input);
    run.then(
      (data) => {
        if (msg.type === 'SF_CREATE_CHILD_CASE') usageCount('sf-child-case', 'create').catch(() => {});
        sendResponse({ ok: true, data });
      },
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (msg && msg.type === 'ERP_GRAPHQL') {
    erpGraphql(msg.operation, msg.id, !!msg.fresh, msg.value).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  // AI-проверка документов (Document check в QCC, админский раздел Documents): см. ai-doc-check.js
  if (msg && (msg.type === 'AI_DOC_CHECK' || msg.type === 'AI_DOC_CACHED')
    && /^https:\/\/[^/]*xometry\.com\//.test(sender.url || '')) {
    aiDocMessage(msg).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  // ВРЕМЕННО (тест ИИ-проверки документов): кнопка «Save for test» в Document check (QCC) сохраняет джобу
  // и документы партнёра в Загрузки\xometry-testing\<папка>\. Разрешение downloads — необязательное, по кнопке.
  if (msg && msg.type === 'SAVE_FOR_TEST' && sender.url && /^https:\/\/[^/]*xometry\.com\//.test(sender.url)) {
    saveForTest(msg).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (!msg || typeof msg.url !== 'string') return false;

  if (msg.type === 'ERP_GET') {
    if (!ERP_API_ORIGINS.some((o) => msg.url.startsWith(o))) {
      sendResponse({ ok: false, error: 'URL is not allowed' });
      return false;
    }
    erpGet(msg.url, !!msg.fresh).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;   // ответ асинхронный
  }

  // Файл из ERP (PDF для CofC check в QCC): с cookies пользователя, ответ — base64
  if (msg.type === 'ERP_FILE') {
    if (![...ERP_API_ORIGINS, 'https://us-files.xometry.com/'].some((o) => msg.url.startsWith(o))) {
      sendResponse({ ok: false, error: 'URL is not allowed' });
      return false;
    }
    memoized(`FILE ${msg.url}`, !!msg.fresh, () => erpFile(msg.url)).then(
      (data) => sendResponse({ ok: true, data }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  if (msg.type === 'OPEN_TAB') {
    if (!OPEN_TAB_ORIGINS.some((o) => msg.url.startsWith(o))) {
      sendResponse({ ok: false, error: 'URL is not allowed' });
      return false;
    }
    const props = { url: msg.url, active: true };
    if (sender.tab) { props.index = sender.tab.index + 1; props.openerTabId = sender.tab.id; }
    chrome.tabs.create(props).then(
      () => sendResponse({ ok: true }),
      (err) => sendResponse({ ok: false, error: err.message }),
    );
    return true;
  }

  return false;
});
