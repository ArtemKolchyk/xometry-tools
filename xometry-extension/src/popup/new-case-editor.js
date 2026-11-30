// Настройки скрипта «New case alert»: каналы уведомления, фильтры, проверка (Test) и подсказка про Auto refresh.
'use strict';

function renderNewCaseEditor(scriptId) {
  const CHANNELS = [
    ['notify', 'Windows notification (click — opens the case)'],
    ['sound', 'Sound'],
    ['title', 'Tab title: (2) New cases'],
  ];
  const FILTERS = [
    ['onlyNew', 'Only cases in New status'],
    ['skipItar', 'Skip ITAR cases (unless you are an ITAR user in Settings)'],
  ];

  let opts = null;
  const boxes = {};
  const row = ([key, label]) => {
    const input = el('input', { type: 'checkbox' });
    input.addEventListener('change', () => {
      opts[key] = input.checked;
      XT.options.set(scriptId, opts)
        .then(() => showMessage('New case alert settings saved'))
        .catch((e) => showMessage(e.message, true));
    });
    boxes[key] = input;
    return el('label', { className: 'ar-row' }, [input, ` ${label}`]);
  };

  const refreshHint = el('div', { className: 'muted nc-hint' });
  const test = el('button', { type: 'button', className: 'btn', textContent: 'Test' });
  test.title = 'Show a test notification and play the sound';
  test.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'XT_NEW_CASES_TEST' })
    .then((r) => {
      if (!r || !r.ok) throw new Error((r && r.error) || 'No answer');
      const d = r.data;
      if (d.needsPermission) showMessage('Grant Windows notifications below to see the notification', true);
      else showMessage(d.notification || d.sound ? 'Test sent' : 'Turn on a notification or the sound first');
    })
    .catch((e) => showMessage(e.message, true)));

  // Интервал проверки через API
  const interval = el('select', { className: 'ar-select' },
    [1, 2, 3, 5].map((m) => el('option', { value: String(m), textContent: `every ${m} min` })));
  interval.addEventListener('change', () => {
    opts.intervalMin = Number(interval.value);
    XT.options.set(scriptId, opts).then(() => showMessage('New case alert settings saved'))
      .catch((e) => showMessage(e.message, true));
  });
  const apiRow = el('label', { className: 'ar-row' }, ['Check through the Salesforce API ', interval]);

  const box = el('div', { className: 'ar-editor' }, [
    el('div', { className: 'muted' }, ['Tell me:']),
    ...CHANNELS.map(row),
    el('div', { className: 'muted' }, ['Which cases:']),
    ...FILTERS.map(row),
    apiRow,
    refreshHint,
    el('div', { className: 'script-actions' }, [test]),
  ]);

  XT.options.get(scriptId).then((o) => {
    opts = o;
    Object.entries(boxes).forEach(([key, input]) => { input.checked = !!o[key]; });
    interval.value = String([1, 2, 3, 5].includes(Number(o.intervalMin)) ? o.intervalMin : 2);
  });

  // Как сейчас проверяется: через API (какой список, когда, ошибка) или по странице (нужен Auto refresh)
  const SF_API = { permissions: ['cookies'], origins: ['https://*.my.salesforce.com/*'] };
  Promise.all([
    chrome.permissions.contains(SF_API),
    chrome.storage.local.get(['xt:ncaWatch', 'xt:ncaStatus']),
    XT.settings.getAll(),
    XT.options.get('auto-refresh'),
  ]).then(([api, local, enabled, ar]) => {
    const watch = local['xt:ncaWatch'];
    const st = local['xt:ncaStatus'];
    let text;
    let warn = false;
    if (api) {
      apiRow.hidden = false;
      if (!watch) {
        text = 'Open your Case list view (the queue) once: that list will be checked.';
      } else if (st && st.mode === 'api' && st.error) {
        text = `⚠ Watching ${watch.label || 'your list'}: ${st.error}`;
        warn = true;
      } else {
        const when = st && st.mode === 'api' ? ` · last check ${new Date(st.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
        const size = st && st.size != null ? ` · ${st.size}${st.more ? '+' : ''} cases` : '';
        text = `Watching: ${watch.label || 'your list'}${size}${when}. To watch another list, open it.`;
      }
    } else {
      apiRow.hidden = true;
      warn = !enabled['auto-refresh'];
      text = 'Without Salesforce API access only the open list is checked, after each reload'
        + (enabled['auto-refresh'] ? ` (Auto refresh: every ${ar.intervalMin} min).`
          : '. ⚠ Auto refresh is off — turn it on in General → Auto refresh.')
        + ' With Salesforce API access the whole list view is checked, even with the tab closed. ';
    }
    refreshHint.textContent = text;
    refreshHint.classList.toggle('warn', warn);
    if (!api) {
      const grant = el('a', { textContent: 'Grant Salesforce API access' });
      grant.addEventListener('click', () => chrome.permissions.request(SF_API)
        .then((ok) => { showMessage(ok ? 'Salesforce API access granted' : 'Not granted', !ok); if (ok) renderScripts(); })
        .catch((e) => showMessage(e.message, true)));
      refreshHint.append(grant);
    }
  }).catch(() => {});

  return box;
}
