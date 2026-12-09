// Настройки SF cases sidebar: уголок на карточке кейса в Pending без ответа (оранжевый / красный) и через сколько часов.
'use strict';

function renderErpSidebarEditor(scriptId) {
  const on = el('input', { type: 'checkbox' });
  const num = () => el('input', { type: 'number', className: 'ar-num', min: 0.5, max: 72, step: 0.5, style: 'width:64px' });
  const warn = num();
  const alert = num();
  const dot = (color) => el('span', {
    style: `display:inline-block;width:10px;height:10px;border-radius:2px;background:${color}`,
  });

  const box = el('div', { className: 'ar-editor' }, [
    el('label', { className: 'ar-row' }, [on, ' Mark Pending cases without reply (corner of the card)']),
    el('label', { className: 'ar-row ar-sub' }, [dot('#7f3fd9'), ' Purple after ', warn, ' hours']),
    el('label', { className: 'ar-row ar-sub' }, [dot('#ea001e'), ' Red after ', alert, ' hours']),
    el('div', { className: 'muted ar-sub' }, ['Counted from our last email in the case or its last change to Pending, '
      + 'whichever is later. Calendar hours, nights and weekends included. Needs Salesforce API access.']),
  ]);

  let opts = null;
  let saveTimer = 0;

  function save(delay = 400) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, delay);
  }

  function flush() {
    if (!saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = 0;
    XT.options.set(scriptId, opts)
      .then(() => showMessage('SF cases sidebar settings saved'))
      .catch((e) => showMessage(e.message, true));
  }

  function syncSub() {
    warn.disabled = !on.checked;
    alert.disabled = !on.checked;
    box.querySelectorAll('.ar-sub').forEach((n) => n.classList.toggle('off', !on.checked));
  }

  function onHours() {
    const w = Number(warn.value);
    const a = Number(alert.value);
    if (!(w > 0) || !(a > 0)) return;   // пустое / ноль не сохраняем
    opts.warnHours = w;
    opts.alertHours = Math.max(w, a);
    save(600);
  }

  on.addEventListener('change', () => { opts.pendingWait = on.checked; syncSub(); save(); });
  warn.addEventListener('input', onHours);
  alert.addEventListener('input', onHours);
  [warn, alert].forEach((n) => n.addEventListener('change', () => {
    warn.value = opts.warnHours;
    alert.value = opts.alertHours;
  }));
  window.addEventListener('pagehide', flush);

  XT.options.get(scriptId).then((o) => {
    opts = o;
    on.checked = o.pendingWait !== false;
    warn.value = o.warnHours;
    alert.value = o.alertHours;
    syncSub();
  });

  return box;
}
