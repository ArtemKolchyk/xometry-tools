// Настройки скрипта «Take case»: что делать, если статус кейса (Pending) не даёт сменить владельца.
'use strict';

function renderTakeCaseEditor(scriptId) {
  const MODES = [
    ['ask', 'Ask each time'],
    ['auto', 'Do it at once'],
    ['off', "Don't change the status"],
  ];

  const mode = el('select', { className: 'ar-select' },
    MODES.map(([v, label]) => el('option', { value: v, textContent: label })));
  const temp = el('input', { type: 'text', className: 'hl-text tc-status', maxLength: 40, spellcheck: false });
  const closed = el('input', { type: 'checkbox' });
  const reload = el('input', { type: 'checkbox' });

  const box = el('div', { className: 'ar-editor' }, [
    el('label', { className: 'ar-row' }, [reload, ' Reload the page after taking (not while an email is open)']),
    el('div', { className: 'muted' }, ['Case in Pending status: set a temporary status, take the case, '
      + 'then set Pending back.']),
    el('label', { className: 'ar-row' }, ['Pending case: ', mode]),
    el('label', { className: 'ar-row ar-sub' }, ['Temporary status ', temp]),
    el('label', { className: 'ar-row ar-sub' }, [closed, ' Also for Solved and Closed cases (reopens them for a moment)']),
  ]);

  let opts = null;
  let saveTimer = 0;

  // У chrome.storage.sync лимит записей в минуту — изменения склеиваются
  function save(delay = 300) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, delay);
  }

  function flush() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    XT.options.set(scriptId, opts)
      .then(() => showMessage('Take case settings saved'))
      .catch((e) => showMessage(e.message, true));
  }

  function syncSub() {
    const off = mode.value === 'off';
    temp.disabled = off;
    closed.disabled = off;
    box.querySelectorAll('.ar-sub').forEach((n) => n.classList.toggle('off', off));
  }

  mode.addEventListener('change', () => { opts.lockedMode = mode.value; syncSub(); save(); });
  temp.addEventListener('input', () => {
    const v = temp.value.trim();
    if (!v) return;   // пустое не сохраняем
    opts.tempStatus = v;
    save(600);
  });
  temp.addEventListener('change', () => { temp.value = opts.tempStatus; });
  closed.addEventListener('change', () => { opts.closedToo = closed.checked; save(); });
  reload.addEventListener('change', () => { opts.reloadAfter = reload.checked; save(); });
  window.addEventListener('pagehide', flush);

  XT.options.get(scriptId).then((o) => {
    opts = o;
    mode.value = o.lockedMode;
    temp.value = o.tempStatus;
    closed.checked = !!o.closedToo;
    reload.checked = !!o.reloadAfter;
    syncSub();
  });

  return box;
}
