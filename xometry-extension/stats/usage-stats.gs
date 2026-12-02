// Приёмник статистики Xometry Tools (src/background/usage-stats.js) — Google Apps Script при Google-таблице.
// Не входит в zip расширения (pack.ps1 берёт только manifest.json, icons/ и src/).
//
// Установка:
//   1. Создать Google-таблицу → Extensions → Apps Script → вставить этот файл целиком → Save.
//   2. Deploy → New deployment → тип Web app; Execute as: Me; Who has access: Anyone → Deploy.
//   3. Скопировать Web app URL (…/exec) в STATS_URL в src/background/usage-stats.js и выпустить версию.
//   После правки этого файла: Deploy → Manage deployments → ✎ → Version: New version (URL не меняется).
//
// Листы (создаются сами; столбцы ищутся по заголовку, порядок можно менять):
//   Users   — строка на браузер: имя, ID, первый и последний раз, версия, Pause all, админ и столбец на скрипт:
//             пусто — выключен; число — действий за ACTIVE_DAYS дней (0 — включён, но не пользуется);
//             on — включён (скрипт без кнопок, считать нечего).
//   Daily   — действия по дням: дата, ID, имя, скрипт, действие, сколько раз.
//   Summary — по скрипту: у скольких активных включён, сколько пользовались, сколько действий; версии.

const ACTIVE_DAYS = 14;
const FIXED = ['name', 'id', 'first seen', 'last seen', 'version', 'paused', 'admin', 'sf api'];
const DAILY = ['date', 'id', 'name', 'script', 'action', 'count'];
const KEY_RE = /^[a-z0-9-]{1,40}$/;

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const data = JSON.parse(e.postData.contents);
    if (!data || typeof data.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(data.id)) return out('bad id');
    const list = (v) => (Array.isArray(v) ? v : []).map(String).filter((s) => KEY_RE.test(s)).slice(0, 100);
    const clean = {
      id: data.id,
      name: String(data.name || '').slice(0, 80),
      version: String(data.version || '').slice(0, 20),
      paused: !!data.paused,
      admin: !!data.admin,
      sfApi: data.sfApi === undefined ? null : !!data.sfApi,   // до 1.2.1 не присылалось
      enabled: list(data.enabled),
      tracked: list(data.tracked),
      counts: cleanCounts(data.counts),
    };
    saveDaily(clean);
    const recent = recentUses();
    saveUser(clean, recent);
    rebuildSummary(recent);
    return out('ok');
  } finally {
    lock.releaseLock();
  }
}

function out(text) {
  return ContentService.createTextOutput(text);
}

function cleanCounts(counts) {
  const res = [];
  if (!counts || typeof counts !== 'object') return res;
  Object.keys(counts).slice(0, 50).forEach((script) => {
    const actions = counts[script];
    if (!KEY_RE.test(script) || !actions || typeof actions !== 'object') return;
    Object.keys(actions).slice(0, 20).forEach((action) => {
      const n = Math.floor(Number(actions[action]));
      if (KEY_RE.test(action) && n > 0 && n < 100000) res.push([script, action, n]);
    });
  });
  return res;
}

function sheet(name, header) {
  const book = SpreadsheetApp.getActiveSpreadsheet();
  let sh = book.getSheetByName(name);
  if (!sh) {
    sh = book.insertSheet(name);
    if (header) {
      sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  }
  return sh;
}

const dayOf = (d) => Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');

// Действия за сегодня: прибавить к строке (дата, ID, скрипт, действие) или добавить новую
function saveDaily(data) {
  if (!data.counts.length) return;
  const sh = sheet('Daily', DAILY);
  const today = dayOf(new Date());
  // Сегодняшние строки — в конце листа: смотрим только последние
  const last = sh.getLastRow();
  const from = Math.max(2, last - 2000);
  const rows = last >= from ? sh.getRange(from, 1, last - from + 1, DAILY.length).getValues() : [];
  const fresh = [];
  data.counts.forEach(([script, action, n]) => {
    const i = rows.findIndex((r) => dayKey(r[0]) === today && r[1] === data.id && r[3] === script && r[4] === action);
    if (i >= 0) {
      rows[i][5] = Number(rows[i][5] || 0) + n;
      sh.getRange(from + i, 3, 1, 4).setValues([[data.name || rows[i][2], script, action, rows[i][5]]]);
    } else {
      fresh.push([today, data.id, data.name, script, action, n]);
    }
  });
  if (fresh.length) sh.getRange(last + 1, 1, fresh.length, DAILY.length).setValues(fresh);
}

const dayKey = (v) => (v instanceof Date ? dayOf(v) : String(v));

// { id: { script: n } } и { script: { users: Set, actions: n } } за ACTIVE_DAYS дней
function recentUses() {
  const sh = sheet('Daily', DAILY);
  const since = dayOf(new Date(Date.now() - (ACTIVE_DAYS - 1) * 24 * 3600 * 1000));
  const byUser = {};
  const byScript = {};
  if (sh.getLastRow() < 2) return { byUser, byScript };
  sh.getRange(2, 1, sh.getLastRow() - 1, DAILY.length).getValues().forEach((r) => {
    if (dayKey(r[0]) < since) return;
    const id = r[1];
    const script = r[3];
    const n = Number(r[5] || 0);
    byUser[id] = byUser[id] || {};
    byUser[id][script] = (byUser[id][script] || 0) + n;
    byScript[script] = byScript[script] || { users: {}, actions: 0 };
    byScript[script].users[id] = true;
    byScript[script].actions += n;
  });
  return { byUser, byScript };
}

function saveUser(data, recent) {
  const sh = sheet('Users');
  let header = sh.getLastColumn() ? sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String) : [];
  FIXED.forEach((f) => { if (header.indexOf(f) < 0) header.push(f); });
  data.enabled.concat(data.tracked).forEach((s) => { if (header.indexOf(s) < 0) header.push(s); });
  // В новом листе 26 столбцов, скриптов со служебными столбцами больше
  if (sh.getMaxColumns() < header.length) sh.insertColumnsAfter(sh.getMaxColumns(), header.length - sh.getMaxColumns());
  sh.getRange(1, 1, 1, header.length).setValues([header]).setFontWeight('bold');
  sh.setFrozenRows(1);

  const idCol = header.indexOf('id');
  const last = sh.getLastRow();
  const rows = last > 1 ? sh.getRange(2, 1, last - 1, header.length).getValues() : [];
  const i = rows.findIndex((r) => r[idCol] === data.id);
  const old = i >= 0 ? rows[i] : null;
  const rowNo = i >= 0 ? i + 2 : last + 1;
  const now = new Date();
  const uses = recent.byUser[data.id] || {};

  const row = header.map((col, c) => {
    switch (col) {
      case 'name': return data.name || (old ? old[c] : '');
      case 'id': return data.id;
      case 'first seen': return (old && old[c]) || now;
      case 'last seen': return now;
      // «'» — текстом: иначе таблица примет 1.2.1 за дату (1 февраля 2001)
      case 'version': return `'${data.version}`;
      case 'paused': return data.paused ? 1 : '';
      case 'admin': return data.admin ? 1 : '';
      case 'sf api': return data.sfApi === null ? '?' : (data.sfApi ? 1 : 0);
      default:
        if (data.enabled.indexOf(col) < 0) return '';
        return data.tracked.indexOf(col) >= 0 ? (uses[col] || 0) : 'on';
    }
  });
  sh.getRange(rowNo, 1, 1, row.length).setValues([row]);
  // Дата и время: видно, что строка обновляется каждый час
  ['first seen', 'last seen'].forEach((name) => {
    sh.getRange(rowNo, header.indexOf(name) + 1).setNumberFormat('dd.MM.yyyy HH:mm');
  });
}

function rebuildSummary(recent) {
  const users = sheet('Users');
  if (users.getLastRow() < 2) return;
  const values = users.getDataRange().getValues();
  const header = values[0].map(String);
  const col = (name) => header.indexOf(name);
  const since = Date.now() - ACTIVE_DAYS * 24 * 3600 * 1000;
  const active = values.slice(1).filter((r) => new Date(r[col('last seen')]).getTime() >= since);

  const scripts = header.filter((h) => h && FIXED.indexOf(h) < 0).map((name) => {
    const c = col(name);
    const on = active.filter((r) => r[c] !== '' && r[c] !== null).length;
    const s = recent.byScript[name];
    const tracked = active.some((r) => typeof r[c] === 'number');
    return [name, on, tracked ? (s ? Object.keys(s.users).length : 0) : '—', tracked ? (s ? s.actions : 0) : '—'];
  }).sort((a, b) => b[1] - a[1]);

  const versions = {};
  // Старые строки: версия, которую таблица превратила в дату (1.2.1 → 01.02.2001) — обратно в 1.2.1
  const versionText = (v) => (v instanceof Date ? `${v.getDate()}.${v.getMonth() + 1}.${v.getFullYear() % 100}` : String(v));
  active.forEach((r) => { const v = versionText(r[col('version')]); versions[v] = (versions[v] || 0) + 1; });

  const sh = sheet('Summary');
  sh.clear();
  const top = [
    [`Active users (last ${ACTIVE_DAYS} days)`, active.length, '', ''],
    ['Paused all', active.filter((r) => r[col('paused')] === 1).length, '', ''],
    ['Salesforce API access: granted / not', active.filter((r) => r[col('sf api')] === 1).length,
      active.filter((r) => r[col('sf api')] === 0).length, ''],
    ['Updated', new Date(), '', ''],
    ['Script', 'On', `Used (${ACTIVE_DAYS} days)`, `Actions (${ACTIVE_DAYS} days)`],
  ];
  sh.getRange(1, 1, top.length, 4).setValues(top);
  sh.getRange(5, 1, 1, 4).setFontWeight('bold');
  if (scripts.length) sh.getRange(6, 1, scripts.length, 4).setValues(scripts);
  const vRows = Object.keys(versions).sort().reverse().map((v) => [v, versions[v]]);
  sh.getRange(1, 6, 1, 2).setValues([['Version', 'Users']]).setFontWeight('bold');
  if (vRows.length) sh.getRange(2, 6, vRows.length, 2).setValues(vRows);
  sh.autoResizeColumns(1, 7);
}
